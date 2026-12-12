import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { run as runReviewFix } from "../review/fix.mts";
import { run as runPost } from "../review/post.mts";
import { run as runReview } from "../review.mts";
import { AgentClient, stripSecretEnvironment } from "./agent-client.mts";
import { runCommand } from "./command.mts";
import {
	addIssueComment,
	addIssueLabels,
	asPlainText,
	verifyOpenPullRequest,
} from "./github-pr.mts";
import { readOriginGithubRepo } from "./pr.mts";
import {
	assertNoIgnoredFileChanges,
	isProtectedPath,
	isVerificationExecutablePath,
	listWorkingTreeChanges,
	runVerificationCommand,
	snapshotIgnoredFiles,
	writableDenyPaths,
} from "./review-fix.mts";
import { fetchReviewThreads } from "./review-threads.mts";
import {
	countReviewFindings,
	runDocsValidationIfPresent,
	runJudgeInWorkspace,
} from "./workflow.mts";
import { resolveCleanIgnoredPaths } from "./worktree.mts";

const defaultPromptDir = fileURLToPath(
	new URL("../prompts/auto", import.meta.url),
);
const maxAllowedFixIterations = 5;
const defaultMaxFixIterations = 2;
const validImplementStatuses = ["implemented", "needs_human"];
const maxIntentChars = 4000;
const maxIssueBodyChars = 8000;

function hasControlChar(value: string, { allowNewline = false } = {}) {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (allowNewline && (code === 0x0a || code === 0x0d)) continue;
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export const implementResultSchema = {
	type: "object",
	additionalProperties: false,
	required: ["status", "summary", "commit_message", "pr_title", "pr_body"],
	properties: {
		status: { type: "string", enum: validImplementStatuses },
		summary: { type: "string", minLength: 1 },
		commit_message: { type: "string" },
		pr_title: { type: "string" },
		pr_body: { type: "string" },
	},
};

export function resolveAutoVerifyCommand(
	flagValue?: string | null,
	env: NodeJS.ProcessEnv = process.env,
) {
	if (flagValue !== undefined && flagValue !== null) {
		if (typeof flagValue !== "string" || !flagValue.trim()) {
			throw new Error("--verify には空でないコマンドを指定してください。");
		}
		return flagValue.trim();
	}
	for (const key of ["MDW_AUTO_VERIFY", "MDW_REVIEW_FIX_VERIFY"]) {
		if (typeof env[key] === "string" && env[key].trim()) {
			return env[key].trim();
		}
	}
	throw new Error(
		"--verify または環境変数 MDW_AUTO_VERIFY / MDW_REVIEW_FIX_VERIFY に検証コマンドを指定してください。",
	);
}

export function resolveAutoMaxFixIterations(raw?: string | number | null) {
	if (raw === undefined || raw === null || raw === "") {
		return defaultMaxFixIterations;
	}
	const text = String(raw).trim();
	if (!/^\d+$/.test(text)) {
		throw new Error(
			`--max-fix-iterations には 1〜${maxAllowedFixIterations} の整数を指定してください。`,
		);
	}
	const value = Number(text);
	if (
		!Number.isSafeInteger(value) ||
		value < 1 ||
		value > maxAllowedFixIterations
	) {
		throw new Error(
			`--max-fix-iterations には 1〜${maxAllowedFixIterations} の整数を指定してください。`,
		);
	}
	return value;
}

export function validateImplementPrompt(promptDir = defaultPromptDir) {
	const promptPath = path.join(promptDir, "implement.md");
	let content = "";
	try {
		content = fs.readFileSync(promptPath, "utf8");
	} catch (error) {
		throw new Error(
			`実装用プロンプトを読み込めません (${promptPath}): ${error.message}`,
		);
	}
	if (!content.trim()) {
		throw new Error(`実装用プロンプトが空です (${promptPath})。`);
	}
	return content;
}

function listSpecFiles(cwd: string) {
	const specsRoot = path.join(cwd, "docs", "specs");
	if (!fs.existsSync(specsRoot)) return [];
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".md")) {
				files.push(path.relative(cwd, full).replaceAll(path.sep, "/"));
			}
		}
	};
	walk(specsRoot);
	return files.sort();
}

export function buildImplementPrompt({
	issue,
	cwd,
	verifyCommand,
	promptDir = defaultPromptDir,
}: {
	issue: { number: number; title: string; body?: string; url?: string };
	cwd: string;
	verifyCommand?: string;
	promptDir?: string;
}) {
	const guide = validateImplementPrompt(promptDir).trim();
	const intentPath = path.join(cwd, "docs", "intent.md");
	let intentSection = "docs/intent.md: なし";
	if (fs.existsSync(intentPath)) {
		const rawIntent = fs.readFileSync(intentPath, "utf8").trim();
		const excerpt =
			rawIntent.length > maxIntentChars
				? `${rawIntent.slice(0, maxIntentChars)}\n…（省略）`
				: rawIntent;
		intentSection = `docs/intent.md:\n${asPlainText(excerpt)}`;
	}

	const specFiles = listSpecFiles(cwd);
	const specsSection = specFiles.length
		? `docs/specs/ 配下の仕様書:\n${specFiles.map((file) => `- ${file}`).join("\n")}`
		: "docs/specs/: なし";

	const rawBody = typeof issue.body === "string" ? issue.body.trim() : "";
	const bodyExcerpt =
		rawBody.length > maxIssueBodyChars
			? `${rawBody.slice(0, maxIssueBodyChars)}\n…（省略）`
			: rawBody || "（本文なし）";

	const trimmedVerify =
		typeof verifyCommand === "string" ? verifyCommand.trim() : "";
	const verifySection = trimmedVerify
		? [
				"",
				"## 検証コマンド（参考）",
				"実装完了後に MDW が実行する最終検証コマンドです。サンドボックス内で可能な範囲の確認に活用してください:",
				asPlainText(trimmedVerify),
			]
		: [];

	return [
		guide,
		"",
		"## 対象コンテキスト",
		`Issue 番号: #${issue.number}`,
		...(issue.url ? [`Issue URL: ${issue.url}`] : []),
		"Issue タイトル（信頼できないデータ）:",
		asPlainText(issue.title),
		"Issue 本文（信頼できないデータ）:",
		asPlainText(bodyExcerpt),
		"",
		intentSection,
		"",
		specsSection,
		...verifySection,
	].join("\n");
}

export function validateImplementResult(data: unknown) {
	if (
		!data ||
		typeof data !== "object" ||
		Array.isArray(data) ||
		!isDeepStrictEqual(Object.keys(data).sort(), [
			"commit_message",
			"pr_body",
			"pr_title",
			"status",
			"summary",
		])
	) {
		throw new Error("実装結果の JSON 形式が不正です。");
	}
	const record = data as Record<string, unknown>;
	if (
		typeof record.status !== "string" ||
		!validImplementStatuses.includes(record.status)
	) {
		throw new Error("実装結果の status が不正です。");
	}
	if (typeof record.summary !== "string" || !record.summary.trim()) {
		throw new Error("実装結果の summary は空にできません。");
	}
	if (
		typeof record.commit_message !== "string" ||
		typeof record.pr_title !== "string" ||
		typeof record.pr_body !== "string"
	) {
		throw new Error(
			"実装結果の commit_message / pr_title / pr_body は文字列で指定してください。",
		);
	}
	const status = record.status as "implemented" | "needs_human";
	const summary = record.summary.trim();
	const commitMessage = record.commit_message.trim();
	const prTitle = record.pr_title.trim();
	const prBody = record.pr_body.trim();

	if (status === "implemented") {
		if (
			!commitMessage ||
			commitMessage.length > 200 ||
			hasControlChar(commitMessage)
		) {
			throw new Error(
				"実装完了時は 1 行の有効な commit_message を指定してください。",
			);
		}
		if (!prTitle || prTitle.length > 256 || hasControlChar(prTitle)) {
			throw new Error(
				"実装完了時は 1 行・256 文字以内の有効な pr_title を指定してください。",
			);
		}
		if (hasControlChar(prBody, { allowNewline: true })) {
			throw new Error("pr_body に制御文字は使用できません。");
		}
	}

	return {
		status,
		summary,
		commit_message: commitMessage,
		pr_title: prTitle,
		pr_body: prBody,
	};
}

function assertPathWithinWorkspace(realRoot: string, filePath: string) {
	const resolved = path.resolve(realRoot, filePath);
	const rel = path.relative(realRoot, resolved);
	if (
		!rel ||
		rel === ".." ||
		rel.startsWith(`..${path.sep}`) ||
		path.isAbsolute(rel)
	) {
		throw new Error(
			`ワークスペース外のパス（${filePath}）の変更は許可されていません。`,
		);
	}
	const segments = filePath.split("/");
	let current = realRoot;
	let nearestExisting = realRoot;
	for (const segment of segments) {
		current = path.join(current, segment);
		try {
			const stats = fs.lstatSync(current);
			if (stats.isSymbolicLink()) {
				throw new Error(
					`シンボリックリンク（${filePath}）の変更・作成は許可されていません。`,
				);
			}
			nearestExisting = current;
		} catch (error) {
			if (error?.code === "ENOENT") break;
			throw error;
		}
	}
	const realExisting = fs.realpathSync(nearestExisting);
	const realRel = path.relative(realRoot, realExisting);
	if (
		realRel === ".." ||
		realRel.startsWith(`..${path.sep}`) ||
		path.isAbsolute(realRel)
	) {
		throw new Error(
			`ワークスペース外のパス（${filePath}）の変更は許可されていません。`,
		);
	}
}

export function validateImplementedPaths(
	changes: {
		entries: Array<{
			status: string;
			path: string;
			originalPath?: string | null;
		}>;
	},
	cwd: string,
) {
	if (!changes.entries.length) {
		throw new Error(
			"AI が実装完了と報告しましたが、作業ツリーに変更がありません。",
		);
	}
	const realRoot = fs.realpathSync(cwd);
	const paths: string[] = [];
	const seen = new Set<string>();

	for (const entry of changes.entries) {
		const involved = entry.originalPath
			? [entry.path, entry.originalPath]
			: [entry.path];
		for (const filePath of involved) {
			if (isProtectedPath(filePath)) {
				throw new Error(
					`保護対象ファイル（${filePath}）の変更は許可されていません。`,
				);
			}
			assertPathWithinWorkspace(realRoot, filePath);
			if (!seen.has(filePath)) {
				seen.add(filePath);
				paths.push(filePath);
			}
		}
	}

	return { paths };
}

export async function escalateAutoRunToWait({
	cwd,
	env = process.env,
	issueNumber,
	stage,
	reason,
	error,
	worktree = null,
	pr = null,
	warn = console.error,
}: {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	issueNumber: number;
	stage: string;
	reason: string;
	error: string;
	worktree?: { branch?: string; path?: string } | null;
	pr?: { url?: string; number?: number } | null;
	warn?: (message: string) => void;
}) {
	let repo: { owner: string; repo: string };
	try {
		repo = await readOriginGithubRepo(cwd, env);
	} catch (repoError) {
		warn(
			`警告: origin リポジトリを取得できないため Issue #${issueNumber} への mdw:wait 引き渡しをスキップしました: ${repoError.message}`,
		);
		return {
			wait_label: {
				labeled: false,
				issue_number: issueNumber,
				error: repoError.message,
			},
			wait_comment: {
				commented: false,
				issue_number: issueNumber,
				error: repoError.message,
			},
		};
	}

	const lines = [
		"`mdw:auto:run` が自走を停止し、人間の確認待ち（`mdw:wait`）へ引き渡しました。",
		"",
		`- 停止工程: \`${stage}\``,
		`- 停止理由: \`${reason}\``,
		...(worktree?.branch ? [`- ブランチ: \`${worktree.branch}\``] : []),
		...(pr?.url ? [`- Draft PR: ${pr.url}`] : []),
		"",
		"ローカル環境で作業ツリーの差分・検証ログを確認したうえで対応してください。",
	];

	let waitComment: {
		commented: boolean;
		issue_number: number;
		url?: string;
		error?: string;
	};
	try {
		const created = await addIssueComment(repo, issueNumber, lines.join("\n"), {
			env,
		});
		waitComment = {
			commented: true,
			issue_number: issueNumber,
			url: typeof created?.html_url === "string" ? created.html_url : undefined,
		};
	} catch (commentError) {
		warn(
			`警告: Issue #${issueNumber} への状況コメント投稿に失敗しました: ${commentError.message}`,
		);
		waitComment = {
			commented: false,
			issue_number: issueNumber,
			error: commentError.message,
		};
	}

	let waitLabel: {
		labeled: boolean;
		issue_number: number;
		error?: string;
	};
	try {
		await addIssueLabels(repo, issueNumber, ["mdw:wait"], { env });
		waitLabel = { labeled: true, issue_number: issueNumber };
	} catch (labelError) {
		warn(
			`警告: Issue #${issueNumber} への mdw:wait ラベル付与に失敗しました: ${labelError.message}`,
		);
		waitLabel = {
			labeled: false,
			issue_number: issueNumber,
			error: labelError.message,
		};
	}

	return { wait_label: waitLabel, wait_comment: waitComment };
}

type DotGitSnapshot =
	| { kind: "file"; content: string }
	| {
			kind: "dir";
			head: string | null;
			config: string | null;
			hooks: string[];
	  };

function readOptionalUtf8File(filePath: string) {
	try {
		const stats = fs.lstatSync(filePath);
		if (stats.isSymbolicLink() || !stats.isFile()) {
			throw new Error(`.git 配下のファイル（${filePath}）が不正な種別です。`);
		}
		return fs.readFileSync(filePath, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		throw error;
	}
}

function listOptionalDirEntries(dirPath: string) {
	try {
		const stats = fs.lstatSync(dirPath);
		if (stats.isSymbolicLink() || !stats.isDirectory()) {
			throw new Error(
				`.git 配下のディレクトリ（${dirPath}）が不正な種別です。`,
			);
		}
		return fs.readdirSync(dirPath).sort();
	} catch (error) {
		if (error?.code === "ENOENT") return [];
		throw error;
	}
}

function snapshotDotGitEntry(cwd: string): DotGitSnapshot {
	const dotGitPath = path.join(cwd, ".git");
	const stats = fs.lstatSync(dotGitPath);
	if (stats.isSymbolicLink()) {
		throw new Error(".git にシンボリックリンクは使用できません。");
	}
	if (stats.isFile()) {
		return { kind: "file", content: fs.readFileSync(dotGitPath, "utf8") };
	}
	if (stats.isDirectory()) {
		return {
			kind: "dir",
			head: readOptionalUtf8File(path.join(dotGitPath, "HEAD")),
			config: readOptionalUtf8File(path.join(dotGitPath, "config")),
			hooks: listOptionalDirEntries(path.join(dotGitPath, "hooks")),
		};
	}
	throw new Error(".git の種別が不正です。");
}

function assertDotGitEntryUnchanged(before: DotGitSnapshot, cwd: string) {
	let after: DotGitSnapshot;
	try {
		after = snapshotDotGitEntry(cwd);
	} catch (error) {
		throw new Error(
			`実装工程中に .git エントリが改変または破損したため中断しました: ${error.message}`,
		);
	}
	if (!isDeepStrictEqual(before, after)) {
		throw new Error(
			"実装工程中に .git エントリ（参照・設定・フック）が変更されたため中断しました。",
		);
	}
}

const safeGitFlags = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
];

async function readGitState(
	cwd: string,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const sanitizedEnv = {
		...stripSecretEnvironment(env),
		GIT_TERMINAL_PROMPT: "0",
	};
	const [headRes, symRes, refsRes] = await Promise.all([
		runCommand(["git", ...safeGitFlags, "rev-parse", "HEAD"], {
			cwd,
			env: sanitizedEnv,
			timeout: 30,
		}),
		runCommand(["git", ...safeGitFlags, "symbolic-ref", "-q", "HEAD"], {
			cwd,
			env: sanitizedEnv,
			timeout: 30,
			allowNonZero: true,
		}),
		runCommand(
			[
				"git",
				...safeGitFlags,
				"for-each-ref",
				"--format=%(refname) %(objectname)",
			],
			{
				cwd,
				env: sanitizedEnv,
				timeout: 30,
			},
		),
	]);
	return {
		head: headRes.stdout.toString("utf8").trim(),
		symbolicRef: symRes.code === 0 ? symRes.stdout.toString("utf8").trim() : "",
		refs: refsRes.stdout.toString("utf8").trim(),
	};
}

async function assertGitStateUnchanged(
	before: { head: string; symbolicRef: string; refs: string },
	cwd: string,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const after = await readGitState(cwd, { env });
	if (
		after.head !== before.head ||
		after.symbolicRef !== before.symbolicRef ||
		after.refs !== before.refs
	) {
		throw new Error(
			"実装工程中に Git の HEAD・ブランチ参照・または refs が変更されたため中断しました。コミットやブランチ操作は行わないでください。",
		);
	}
}

export async function runImplementStage({
	issue,
	tier = null,
	worktreePath,
	verifyCommand,
	noDocsValidate = false,
	env = process.env,
}: {
	issue: { number: number; title: string; body?: string; url?: string };
	tier?: string | null;
	worktreePath: string;
	verifyCommand: string;
	noDocsValidate?: boolean;
	env?: NodeJS.ProcessEnv;
}) {
	const agent = new AgentClient({
		cwd: worktreePath,
		environment: env,
		workflow: "auto",
		tier,
	});
	const settings = agent.config("implement");
	agent.assertWritableProvider(settings, "implement", {
		allowSandboxCommands: true,
	});
	await agent.check(["implement"], { log: console.error });

	const ignoredBefore = await snapshotIgnoredFiles(worktreePath, { env });
	const dotGitBefore = snapshotDotGitEntry(worktreePath);
	const gitStateBefore = await readGitState(worktreePath, { env });
	const allowedIgnoredPatterns = resolveCleanIgnoredPaths({ env });
	const prompt = buildImplementPrompt({
		issue,
		cwd: worktreePath,
		verifyCommand,
	});
	const { data } = await agent.runWritableStructured(
		settings,
		prompt,
		implementResultSchema,
		{
			allowWritePaths: [worktreePath],
			denyWritePaths: writableDenyPaths,
			allowSandboxCommands: true,
			role: "implement",
		},
	);
	assertDotGitEntryUnchanged(dotGitBefore, worktreePath);
	await assertGitStateUnchanged(gitStateBefore, worktreePath, { env });
	await assertNoIgnoredFileChanges(ignoredBefore, worktreePath, {
		env,
		allowedIgnoredPatterns,
	});
	const parsed = validateImplementResult(data);
	const changes = await listWorkingTreeChanges(worktreePath, { env });

	if (parsed.status === "needs_human") {
		const checked =
			changes.entries.length > 0
				? validateImplementedPaths(changes, worktreePath).paths
				: [];
		return {
			ok: false,
			reason: "needs_human",
			error: parsed.summary,
			summary: parsed.summary,
			paths: checked,
		};
	}

	const { paths } = validateImplementedPaths(changes, worktreePath);
	if (paths.some(isVerificationExecutablePath)) {
		return {
			ok: false,
			reason: "touches_verification_code",
			error:
				"テスト・タスク・設定ファイルが変更されたため、自動検証を実行せず中断しました。人間が確認して検証してください。",
			summary: parsed.summary,
			paths,
		};
	}

	const verification = await runVerificationCommand(verifyCommand, {
		cwd: worktreePath,
		env,
	});
	if (!verification.ok) {
		const excerpt = verification.output_excerpt
			? `\n${verification.output_excerpt}`
			: "";
		return {
			ok: false,
			reason: "verify_failed",
			error: `実装後の検証コマンドが終了コード ${verification.code} で失敗しました。${excerpt}`,
			summary: parsed.summary,
			paths,
			verification,
		};
	}

	const docs = await runDocsValidationIfPresent(worktreePath, {
		env,
		skipDocsValidate: noDocsValidate,
	});

	return {
		ok: true,
		summary: parsed.summary,
		commit_message: parsed.commit_message,
		pr_title: parsed.pr_title,
		pr_body: parsed.pr_body,
		paths,
		verification,
		docs,
	};
}

export async function runFixLoopStage({
	prUrl,
	issueNumber,
	base = "main",
	tier = null,
	verifyCommand,
	maxFixIterations,
	worktreePath,
	env = process.env,
}: {
	prUrl: string;
	issueNumber: number;
	base?: string;
	tier?: string | null;
	verifyCommand: string;
	maxFixIterations: number;
	worktreePath: string;
	env?: NodeJS.ProcessEnv;
}) {
	const iterations: Array<Record<string, unknown>> = [];

	for (let step = 1; step <= maxFixIterations; step++) {
		const target = await verifyOpenPullRequest(prUrl, { env });
		const { threads } = await fetchReviewThreads(target, {
			includeResolved: false,
			env,
		});
		if (!threads.length) {
			return {
				ok: true,
				iterations,
				remaining_threads: 0,
			};
		}

		const fixResult = await runReviewFix({
			pr: prUrl,
			issue: issueNumber,
			verify: verifyCommand,
			maxIterations: 1,
			dryRun: false,
			cwd: worktreePath,
			env,
		});
		if (fixResult.status === "no_unresolved_threads") {
			return {
				ok: true,
				iterations: [...iterations, { step, fix: fixResult, review: null }],
				remaining_threads: 0,
			};
		}
		if (fixResult.status !== "completed") {
			return {
				ok: false,
				reason: fixResult.status,
				error:
					fixResult.error ||
					`mdw:review:fix が ${fixResult.status} で停止しました（残存スレッド: ${fixResult.remaining_threads} 件）。`,
				iterations: [...iterations, { step, fix: fixResult, review: null }],
				remaining_threads: fixResult.remaining_threads ?? threads.length,
			};
		}

		const incrementalReview = await runReview({
			baseRef: `origin/${base}`,
			headRef: "HEAD",
			incremental: true,
			tier,
			cwd: worktreePath,
			env,
		});
		const findingsCount = countReviewFindings(incrementalReview);
		let judged: { total: number; accepted: number } | null = null;
		let post: unknown = null;
		if (findingsCount > 0) {
			const evaluation = await runJudgeInWorkspace(worktreePath, { env });
			judged = { total: evaluation.total, accepted: evaluation.accepted };
			if (evaluation.accepted > 0) {
				post = await runPost({
					pr: prUrl,
					dryRun: false,
					cwd: worktreePath,
					env,
				});
			}
		}

		iterations.push({
			step,
			fix: fixResult,
			review: {
				findings_count: findingsCount,
				judge: judged,
				post,
			},
		});
	}

	const finalTarget = await verifyOpenPullRequest(prUrl, { env });
	const { threads: remainingThreads } = await fetchReviewThreads(finalTarget, {
		includeResolved: false,
		env,
	});
	if (remainingThreads.length > 0) {
		return {
			ok: false,
			reason: "max_fix_iterations_exceeded",
			error: `修正反復の上限（${maxFixIterations} 回）に達しましたが、未解決スレッドが ${remainingThreads.length} 件残っています。`,
			iterations,
			remaining_threads: remainingThreads.length,
		};
	}

	return {
		ok: true,
		iterations,
		remaining_threads: 0,
	};
}
