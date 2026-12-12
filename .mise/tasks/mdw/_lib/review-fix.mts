import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { stripSecretEnvironment, timeoutSeconds } from "./agent-client.mts";
import { runCommand } from "./command.mts";
import {
	addIssueLabels,
	asPlainText,
	parseGithubRepoFromRemote,
} from "./github-pr.mts";
import { replyToReviewThread } from "./review-threads.mts";
import { matchesCleanIgnoredPattern } from "./worktree.mts";

export { parseGithubRepoFromRemote };

const defaultPromptDir = fileURLToPath(
	new URL("../prompts/review", import.meta.url),
);
const maxAllowedIterations = 5;
const validStatuses = ["fixed", "needs_human"];
const trustedAuthorAssociations = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const protectedTopLevelDirs = new Set([
	".git",
	".github",
	".mdw",
	".claude",
	".agents",
]);
export const writableDenyPaths = [
	...protectedTopLevelDirs,
	".mise/conf.d",
	".mise/config.toml",
	".mise/config.local.toml",
	"mise/conf.d",
	"mise/config.toml",
	"mise/config.local.toml",
	"mise.toml",
	"mise.local.toml",
	".mise.toml",
	".mise.local.toml",
	".env",
	".env.local",
];
const protectedScanSkippedDirs = new Set([".worktree", "node_modules"]);
const maxDynamicIgnoredDenyPaths = 256;
const verificationTopLevelDirs = new Set(["tests", "test", ".mise", "scripts"]);
const verificationConfigFiles = new Set([
	"package.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"biome.json",
	"biome.jsonc",
	"tsconfig.json",
]);

function hasControlChar(value) {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export const fixPlanSchema = {
	type: "object",
	additionalProperties: false,
	required: ["commit_message", "results"],
	properties: {
		commit_message: { type: "string" },
		results: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["thread_id", "status", "summary"],
				properties: {
					thread_id: { type: "string", minLength: 1 },
					status: { type: "string", enum: validStatuses },
					summary: { type: "string", minLength: 1 },
				},
			},
		},
	},
};

export function resolveMaxIterations(raw) {
	if (raw === undefined || raw === null || raw === "") return 1;
	const text = String(raw).trim();
	if (!/^\d+$/.test(text))
		throw new Error(
			`--max-iterations には 1〜${maxAllowedIterations} の整数を指定してください。`,
		);
	const value = Number(text);
	if (!Number.isSafeInteger(value) || value < 1 || value > maxAllowedIterations)
		throw new Error(
			`--max-iterations には 1〜${maxAllowedIterations} の整数を指定してください。`,
		);
	return value;
}

export function resolveVerifyCommand(flagValue, env = process.env) {
	if (flagValue !== undefined && flagValue !== null) {
		if (typeof flagValue !== "string" || !flagValue.trim())
			throw new Error("--verify には空でないコマンドを指定してください。");
		return flagValue.trim();
	}
	if (
		typeof env.MDW_REVIEW_FIX_VERIFY === "string" &&
		env.MDW_REVIEW_FIX_VERIFY.trim()
	) {
		return env.MDW_REVIEW_FIX_VERIFY.trim();
	}
	return null;
}

function parseSafePositiveInt(raw) {
	const text = String(raw).trim();
	if (!/^[1-9]\d*$/.test(text)) return null;
	const value = Number(text);
	return Number.isSafeInteger(value) ? value : null;
}

export function resolveLinkedIssueNumber({
	explicitIssue,
	prBody = "",
	branchName = "",
} = {}) {
	if (
		explicitIssue !== undefined &&
		explicitIssue !== null &&
		explicitIssue !== ""
	) {
		const parsed = parseSafePositiveInt(explicitIssue);
		if (parsed === null)
			throw new Error("--issue には正の整数を指定してください。");
		return parsed;
	}
	const bodyMatch =
		typeof prBody === "string"
			? /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#([1-9]\d*)\b/i.exec(
					prBody,
				)
			: null;
	const bodyIssue = bodyMatch ? parseSafePositiveInt(bodyMatch[1]) : null;
	if (bodyIssue !== null) return bodyIssue;
	const branchMatch =
		typeof branchName === "string"
			? /^[^/]+\/([1-9]\d*)(?:-|$)/.exec(branchName)
			: null;
	const branchIssue = branchMatch ? parseSafePositiveInt(branchMatch[1]) : null;
	if (branchIssue !== null) return branchIssue;
	return null;
}

export function isProtectedPath(filePath) {
	if (
		typeof filePath !== "string" ||
		!filePath ||
		filePath.startsWith("/") ||
		filePath.includes("\\") ||
		hasControlChar(filePath)
	) {
		return true;
	}
	const segments = filePath.split("/");
	if (segments.some((part) => !part || part === "." || part === "..")) {
		return true;
	}
	const lowerSegments = segments.map((part) => part.toLowerCase());
	if (protectedTopLevelDirs.has(lowerSegments[0])) return true;
	for (let index = 0; index < lowerSegments.length - 1; index++) {
		if (lowerSegments[index] !== ".mise" && lowerSegments[index] !== "mise") {
			continue;
		}
		const next = lowerSegments[index + 1];
		if (
			next === "conf.d" ||
			(index + 1 === lowerSegments.length - 1 &&
				/^config(?:\..+)?\.toml$/.test(next))
		) {
			return true;
		}
	}
	if (lowerSegments.includes(".git")) return true;
	const base = segments[segments.length - 1].toLowerCase();
	if (
		base === "mise.toml" ||
		base === ".mise.toml" ||
		/^\.?mise\..+\.toml$/.test(base) ||
		/^\.env(?:\..+)?$/.test(base)
	) {
		return true;
	}
	return false;
}

function normalizeIgnoredPath(filePath: string) {
	return filePath.replace(/\/+$/, "");
}

function collectExistingProtectedPaths(cwd: string) {
	const found: string[] = [];
	const walk = (absDir: string, relPrefix: string) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(absDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (isProtectedPath(relPath)) {
				found.push(relPath);
				continue;
			}
			if (entry.isDirectory()) {
				if (protectedScanSkippedDirs.has(entry.name.toLowerCase())) continue;
				walk(path.join(absDir, entry.name), relPath);
			}
		}
	};
	walk(cwd, "");
	return found.sort();
}

export function buildWritableDenyPaths(
	cwd: string,
	{
		ignoredBefore = null,
		allowedIgnoredPatterns = [],
	}: {
		ignoredBefore?: Map<string, string> | null;
		allowedIgnoredPatterns?: string[];
	} = {},
) {
	const denied = new Set<string>(writableDenyPaths);
	for (const protectedPath of collectExistingProtectedPaths(cwd)) {
		denied.add(protectedPath);
	}
	if (ignoredBefore) {
		const extraIgnored: string[] = [];
		for (const rawPath of ignoredBefore.keys()) {
			const normalized = normalizeIgnoredPath(rawPath);
			if (
				!normalized ||
				normalized.startsWith("/") ||
				normalized.includes("\\") ||
				hasControlChar(normalized)
			) {
				continue;
			}
			const segments = normalized.split("/");
			if (segments.some((part) => !part || part === "." || part === "..")) {
				continue;
			}
			const isProtected = isProtectedPath(normalized);
			if (
				!isProtected &&
				allowedIgnoredPatterns.some((pattern) =>
					matchesCleanIgnoredPattern(normalized, pattern),
				)
			) {
				continue;
			}
			if (isProtected) {
				denied.add(normalized);
			} else {
				extraIgnored.push(normalized);
			}
		}
		extraIgnored.sort((left, right) => {
			const depthDiff = left.split("/").length - right.split("/").length;
			return depthDiff !== 0 ? depthDiff : left.localeCompare(right);
		});
		for (const entry of extraIgnored.slice(0, maxDynamicIgnoredDenyPaths)) {
			denied.add(entry);
		}
	}
	return [...denied];
}

export function isVerificationExecutablePath(filePath) {
	if (typeof filePath !== "string" || !filePath) return true;
	const segments = filePath.split("/");
	if (verificationTopLevelDirs.has(segments[0])) return true;
	const base = segments[segments.length - 1].toLowerCase();
	if (verificationConfigFiles.has(base)) return true;
	return false;
}

export function partitionThreadsForAutoFix(threads) {
	const fixableThreads = [];
	const skippedThreads = [];
	for (const thread of threads) {
		const comments = Array.isArray(thread.comments) ? thread.comments : [];
		const allTrusted =
			!thread.comments_truncated &&
			comments.length > 0 &&
			comments.every((comment) =>
				trustedAuthorAssociations.has(comment.author_association),
			);
		if (!allTrusted) {
			skippedThreads.push({
				id: thread.id,
				path: thread.path ?? null,
				line: thread.line ?? null,
				reason: "untrusted_author",
			});
			continue;
		}
		if (
			typeof thread.path !== "string" ||
			!thread.path.trim() ||
			isProtectedPath(thread.path)
		) {
			skippedThreads.push({
				id: thread.id,
				path: thread.path ?? null,
				line: thread.line ?? null,
				reason: "protected_path",
			});
			continue;
		}
		fixableThreads.push(thread);
	}
	return { fixableThreads, skippedThreads };
}

export function validateFixPrompt({ promptDir = defaultPromptDir } = {}) {
	const file = path.join(promptDir, "fix.md");
	let content: string;
	try {
		content = fs.readFileSync(file, "utf8").trim();
	} catch {
		throw new Error("修正用プロンプトを読み取れません: fix.md");
	}
	if (!content) throw new Error("修正用プロンプトが空です: fix.md");
	return content;
}

// プレフィックスキャッシュを活かすため、静的な修正ルールを先頭、PR とスレッド一覧（動的）を末尾に配置する。
export function buildFixPrompt(
	target,
	threads,
	{ promptDir = defaultPromptDir } = {},
) {
	const staticGuide = validateFixPrompt({ promptDir });
	const dynamicContext = [
		"## 修正対象",
		`Pull Request: ${target.url}`,
		`ブランチ: ${target.headRef}`,
		`現在のヘッドコミット: ${target.headSha}`,
		`未解決レビュースレッド一覧: ${JSON.stringify(threads)}`,
	].join("\n");
	return `${staticGuide}\n\n${dynamicContext}`;
}

async function runGit(
	args,
	{
		cwd,
		input = "",
		timeout = 30,
		env = process.env,
		stripSecrets = false,
	}: {
		cwd?: string;
		input?: string;
		timeout?: number;
		env?: NodeJS.ProcessEnv;
		stripSecrets?: boolean;
	},
) {
	const baseEnv = stripSecrets ? stripSecretEnvironment(env) : env;
	const { stdout, stderr, code, signal } = await runCommand(
		[
			"git",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			cwd,
			env: { ...baseEnv, GIT_TERMINAL_PROMPT: "0" },
			input,
			timeout,
			allowNonZero: true,
		},
	);
	if (code !== 0) {
		const detail = summarizeCommandOutput(stdout, stderr, 300);
		throw new Error(
			`git ${args[0]} が終了コード ${code ?? signal} で失敗しました${detail ? `: ${detail}` : ""}。`,
		);
	}
	return stdout;
}

export async function verifyLocalWorktreeMatchesPr(
	target,
	{
		cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
		env = process.env,
	}: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
	const root = (await runGit(["rev-parse", "--show-toplevel"], { cwd, env }))
		.toString("utf8")
		.trim();
	const remoteUrl = (
		await runGit(["config", "--get", "remote.origin.url"], { cwd: root, env })
	)
		.toString("utf8")
		.trim();
	const remoteRepo = parseGithubRepoFromRemote(remoteUrl);
	if (
		!remoteRepo ||
		remoteRepo.owner.toLowerCase() !== target.owner.toLowerCase() ||
		remoteRepo.repo.toLowerCase() !== target.repo.toLowerCase()
	) {
		throw new Error(
			"現在のリポジトリの origin が指定された Pull Request のリポジトリと一致しません。",
		);
	}
	const status = (await runGit(["status", "--porcelain"], { cwd: root, env }))
		.toString("utf8")
		.trim();
	if (status) {
		throw new Error(
			"作業ツリーに未コミットの変更があります。クリーンな状態で実行してください。",
		);
	}
	const branch = (
		await runGit(["symbolic-ref", "--short", "HEAD"], { cwd: root, env })
	)
		.toString("utf8")
		.trim();
	if (!target.headRef || branch !== target.headRef) {
		throw new Error(
			`現在のブランチ（${branch}）が Pull Request のヘッドブランチ（${target.headRef}）と一致しません。`,
		);
	}
	const headCommit = (await runGit(["rev-parse", "HEAD"], { cwd: root, env }))
		.toString("utf8")
		.trim();
	if (headCommit !== target.headSha) {
		throw new Error(
			"ローカルの HEAD が Pull Request の最新コミットと一致しません。最新を取得してから実行してください。",
		);
	}
	return { root, branch, headCommit };
}

export function validateFixPlan(data, threads) {
	if (
		!data ||
		typeof data !== "object" ||
		Array.isArray(data) ||
		!isDeepStrictEqual(Object.keys(data).sort(), ["commit_message", "results"])
	) {
		throw new Error("修正結果の JSON 形式が不正です。");
	}
	if (typeof data.commit_message !== "string") {
		throw new Error("commit_message は文字列で指定してください。");
	}
	if (!Array.isArray(data.results) || data.results.length !== threads.length) {
		throw new Error(
			"未解決スレッドごとに 1 件ずつ修正結果を返す必要があります。",
		);
	}
	const expectedIds = new Set(threads.map((thread) => thread.id));
	const byId = new Map();
	for (const item of data.results) {
		if (
			!item ||
			typeof item !== "object" ||
			Array.isArray(item) ||
			!isDeepStrictEqual(Object.keys(item).sort(), [
				"status",
				"summary",
				"thread_id",
			]) ||
			typeof item.thread_id !== "string" ||
			!expectedIds.delete(item.thread_id) ||
			!validStatuses.includes(item.status) ||
			typeof item.summary !== "string" ||
			!item.summary.trim()
		) {
			throw new Error(
				"修正結果に未知のスレッド ID、重複、または不正な値があります。",
			);
		}
		byId.set(item.thread_id, {
			thread_id: item.thread_id,
			status: item.status,
			summary: item.summary.trim(),
		});
	}
	const ordered = threads.map((thread) => byId.get(thread.id));
	const fixedCount = ordered.filter((item) => item.status === "fixed").length;
	const commitMessage = data.commit_message.trim();
	if (fixedCount > 0) {
		if (
			!commitMessage ||
			commitMessage.length > 200 ||
			hasControlChar(commitMessage)
		) {
			throw new Error(
				"修正がある場合は 1 行の有効な commit_message を指定してください。",
			);
		}
	}
	return { commitMessage, results: ordered };
}

export async function listWorkingTreeChanges(
	cwd: string,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const raw = (
		await runGit(["status", "--porcelain", "-z", "-uall"], {
			cwd,
			env,
			stripSecrets: true,
		})
	).toString("utf8");
	if (!raw) return { entries: [], paths: [] };
	const tokens = raw.split("\0");
	if (tokens[tokens.length - 1] === "") tokens.pop();
	const entries = [];
	const seen = new Set();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.length < 4 || token[2] !== " ") {
			throw new Error("git status の出力を解析できません。");
		}
		const status = token.slice(0, 2);
		const filePath = token.slice(3);
		let originalPath = null;
		if (
			status[0] === "R" ||
			status[1] === "R" ||
			status[0] === "C" ||
			status[1] === "C"
		) {
			originalPath = tokens[++index] ?? null;
		}
		entries.push({ status, path: filePath, originalPath });
		seen.add(filePath);
		if (originalPath) seen.add(originalPath);
	}
	return { entries, paths: [...seen] };
}

const maxIgnoredSnapshotEntries = 10000;

function snapshotIgnoredEntry(
	snapshot: Map<string, string>,
	cwd: string,
	filePath: string,
	budget: { remaining: number; limit: number },
) {
	if (budget.remaining <= 0) {
		throw new Error(
			`Git 除外対象ファイルのスナップショット上限（${budget.limit}件）を超えました。`,
		);
	}
	budget.remaining--;
	const absolute = path.join(cwd, filePath);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(absolute);
	} catch {
		snapshot.set(filePath, "missing");
		return;
	}
	if (stat.isSymbolicLink()) {
		let linkTarget = "";
		try {
			linkTarget = fs.readlinkSync(absolute);
		} catch {}
		snapshot.set(filePath, `L:${stat.size}:${stat.mtimeMs}:${linkTarget}`);
		return;
	}
	if (stat.isDirectory()) {
		snapshot.set(filePath, `D:${stat.ino}`);
		let children: string[] = [];
		try {
			children = fs.readdirSync(absolute).sort();
		} catch {
			return;
		}
		const normalizedDir = filePath.replace(/\/+$/, "");
		for (const child of children) {
			snapshotIgnoredEntry(snapshot, cwd, `${normalizedDir}/${child}`, budget);
		}
		return;
	}
	if (stat.isFile()) {
		let digest = "";
		if (stat.size <= 1024 * 1024) {
			try {
				digest = `:${crypto.createHash("sha256").update(fs.readFileSync(absolute)).digest("hex")}`;
			} catch {}
		}
		snapshot.set(
			filePath,
			`F:${stat.size}:${stat.mtimeMs}:${stat.ino}${digest}`,
		);
		return;
	}
	snapshot.set(filePath, `O:${stat.size}:${stat.mtimeMs}`);
}

export async function snapshotIgnoredFiles(
	cwd: string,
	{
		env = process.env,
		maxEntries = maxIgnoredSnapshotEntries,
	}: { env?: NodeJS.ProcessEnv; maxEntries?: number } = {},
) {
	const raw = (
		await runGit(["status", "--porcelain", "-z", "-uall", "--ignored"], {
			cwd,
			env,
			stripSecrets: true,
		})
	).toString("utf8");
	const snapshot = new Map<string, string>();
	if (!raw) return snapshot;
	const tokens = raw.split("\0");
	if (tokens[tokens.length - 1] === "") tokens.pop();
	const budget = { remaining: maxEntries, limit: maxEntries };
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.length < 4 || token[2] !== " ") continue;
		const status = token.slice(0, 2);
		const filePath = token.slice(3);
		if (
			status[0] === "R" ||
			status[1] === "R" ||
			status[0] === "C" ||
			status[1] === "C"
		) {
			index++;
			continue;
		}
		if (status !== "!!") continue;
		snapshotIgnoredEntry(snapshot, cwd, filePath, budget);
	}
	return snapshot;
}

function diffIgnoredSnapshots(
	beforeSnapshot: Map<string, string>,
	afterSnapshot: Map<string, string>,
	{ allowedIgnoredPatterns = [] }: { allowedIgnoredPatterns?: string[] } = {},
) {
	const changed: string[] = [];
	const isAllowedIgnored = (filePath: string) => {
		const normalized = normalizeIgnoredPath(filePath);
		return (
			Boolean(normalized) &&
			!isProtectedPath(normalized) &&
			allowedIgnoredPatterns.some((pattern) =>
				matchesCleanIgnoredPattern(normalized, pattern),
			)
		);
	};
	for (const [filePath, sig] of afterSnapshot.entries()) {
		if (beforeSnapshot.get(filePath) !== sig && !isAllowedIgnored(filePath)) {
			changed.push(filePath);
		}
	}
	for (const filePath of beforeSnapshot.keys()) {
		if (!afterSnapshot.has(filePath) && !isAllowedIgnored(filePath)) {
			changed.push(filePath);
		}
	}
	return changed;
}

export async function assertNoIgnoredFileChanges(
	beforeSnapshot,
	cwd: string,
	{
		env = process.env,
		allowedIgnoredPatterns = [],
	}: { env?: NodeJS.ProcessEnv; allowedIgnoredPatterns?: string[] } = {},
) {
	const afterSnapshot = await snapshotIgnoredFiles(cwd, { env });
	const changed = diffIgnoredSnapshots(beforeSnapshot, afterSnapshot, {
		allowedIgnoredPatterns,
	});
	if (changed.length > 0) {
		throw new Error(
			`Git 除外対象（.gitignore）のファイルが変更されたため中断しました: ${changed.slice(0, 5).join(", ")}`,
		);
	}
}

export function assertPathWithinWorkspace(realRoot: string, filePath: string) {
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

function isSafeIgnoredCleanupPath(realRoot: string, filePath: string) {
	if (
		typeof filePath !== "string" ||
		!filePath ||
		filePath.startsWith("/") ||
		filePath.includes("\\") ||
		hasControlChar(filePath)
	) {
		return false;
	}
	const segments = filePath.split("/");
	if (
		segments.some(
			(part) =>
				!part || part === "." || part === ".." || part.toLowerCase() === ".git",
		)
	) {
		return false;
	}
	let current = realRoot;
	for (const segment of segments.slice(0, -1)) {
		current = path.join(current, segment);
		try {
			const stats = fs.lstatSync(current);
			if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
		} catch {
			return false;
		}
	}
	try {
		const realParent = fs.realpathSync(current);
		const parentRel = path.relative(realRoot, realParent);
		if (
			parentRel === ".." ||
			parentRel.startsWith(`..${path.sep}`) ||
			path.isAbsolute(parentRel)
		) {
			return false;
		}
	} catch {
		return false;
	}
	return true;
}

function pruneEmptyParentDirs(
	realRoot: string,
	startDir: string,
	preservedDirs: Set<string> = new Set(),
) {
	let current = startDir;
	while (current !== realRoot) {
		const rel = path.relative(realRoot, current);
		if (
			!rel ||
			rel === ".." ||
			rel.startsWith(`..${path.sep}`) ||
			path.isAbsolute(rel)
		) {
			break;
		}
		const posixRel = rel.replaceAll(path.sep, "/");
		if (preservedDirs.has(posixRel)) {
			break;
		}
		try {
			const stats = fs.lstatSync(current);
			if (stats.isSymbolicLink() || !stats.isDirectory()) break;
			fs.rmdirSync(current);
		} catch {
			break;
		}
		current = path.dirname(current);
	}
}

function assertSubpathWithinRoot(realRoot: string, targetPath: string) {
	const rel = path.relative(realRoot, targetPath);
	if (
		!rel ||
		rel === ".." ||
		rel.startsWith(`..${path.sep}`) ||
		path.isAbsolute(rel)
	) {
		throw new Error(
			`ワークスペース外のパス（${targetPath}）は削除できません。`,
		);
	}
}

function assertSafeRemovableDirectoryTree(realRoot: string, dirPath: string) {
	const stats = fs.lstatSync(dirPath);
	if (stats.isSymbolicLink() || !stats.isDirectory()) {
		throw new Error(`安全に削除できないディレクトリです: ${dirPath}`);
	}
	const realDir = fs.realpathSync(dirPath);
	assertSubpathWithinRoot(realRoot, realDir);
	for (const entry of fs.readdirSync(dirPath)) {
		if (entry.toLowerCase() === ".git") {
			throw new Error(`.git を含むディレクトリは削除できません: ${dirPath}`);
		}
		const child = path.join(dirPath, entry);
		const childStats = fs.lstatSync(child);
		if (childStats.isSymbolicLink()) {
			throw new Error(
				`シンボリックリンクを含むディレクトリは削除できません: ${child}`,
			);
		}
		if (childStats.isDirectory()) {
			assertSafeRemovableDirectoryTree(realRoot, child);
		} else if (!childStats.isFile()) {
			throw new Error(
				`通常ファイル以外を含むディレクトリは削除できません: ${child}`,
			);
		}
	}
}

function removeDirectorySafely(realRoot: string, dirPath: string) {
	// 削除開始前にツリー全体を検証し、シンボリックリンクや .git を含む場合は一切削除せず中断する。
	assertSafeRemovableDirectoryTree(realRoot, dirPath);
	const removeVerified = (current: string) => {
		for (const entry of fs.readdirSync(current)) {
			const child = path.join(current, entry);
			const childStats = fs.lstatSync(child);
			if (childStats.isDirectory()) {
				removeVerified(child);
			} else if (childStats.isFile()) {
				fs.unlinkSync(child);
			} else {
				throw new Error(`安全に削除できないエントリです: ${child}`);
			}
		}
		fs.rmdirSync(current);
	};
	removeVerified(dirPath);
}

function hasIgnoredBeforeEntry(
	ignoredBefore: Map<string, string>,
	normalizedPath: string,
) {
	if (
		ignoredBefore.has(normalizedPath) ||
		ignoredBefore.has(`${normalizedPath}/`)
	) {
		return true;
	}
	const prefix = `${normalizedPath}/`;
	for (const existing of ignoredBefore.keys()) {
		if (existing.startsWith(prefix)) return true;
	}
	return false;
}

export async function rollbackWorkingTree(
	cwd: string,
	{
		ignoredBefore = null,
		env = process.env,
	}: {
		ignoredBefore?: Map<string, string> | null;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	await runGit(["clean", "-fd"], {
		cwd,
		env,
		stripSecrets: true,
	});
	await runGit(["reset", "--hard", "HEAD"], {
		cwd,
		env,
		stripSecrets: true,
	});
	await runGit(["clean", "-fd"], {
		cwd,
		env,
		stripSecrets: true,
	});
	if (ignoredBefore) {
		const ignoredAfter = await snapshotIgnoredFiles(cwd, { env });
		const realRoot = fs.realpathSync(cwd);
		const preservedDirs = new Set<string>();
		for (const existing of ignoredBefore.keys()) {
			const normalizedExisting = normalizeIgnoredPath(existing);
			if (normalizedExisting) preservedDirs.add(normalizedExisting);
		}
		for (const rawPath of ignoredAfter.keys()) {
			if (ignoredBefore.has(rawPath)) continue;
			const filePath = normalizeIgnoredPath(rawPath);
			if (!filePath || hasIgnoredBeforeEntry(ignoredBefore, filePath)) continue;
			if (!isSafeIgnoredCleanupPath(realRoot, filePath)) continue;
			const absolute = path.join(realRoot, filePath);
			try {
				const stats = fs.lstatSync(absolute);
				if (stats.isFile() || stats.isSymbolicLink()) {
					fs.unlinkSync(absolute);
					pruneEmptyParentDirs(realRoot, path.dirname(absolute), preservedDirs);
				} else if (stats.isDirectory()) {
					removeDirectorySafely(realRoot, absolute);
					pruneEmptyParentDirs(realRoot, path.dirname(absolute), preservedDirs);
				}
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		}
		const afterRollback = await snapshotIgnoredFiles(cwd, { env });
		const remainingIgnoredChanges = diffIgnoredSnapshots(
			ignoredBefore,
			afterRollback,
		);
		if (remainingIgnoredChanges.length > 0) {
			throw new Error(
				`Git 除外対象（.gitignore）ファイルの改ざん・削除または残留を復元できませんでした: ${remainingIgnoredChanges.slice(0, 5).join(", ")}`,
			);
		}
	}
}

export function validateChangedPaths(
	changes: {
		entries: Array<{
			status: string;
			path: string;
			originalPath?: string | null;
		}>;
	},
	cwd: string,
) {
	const realRoot = fs.realpathSync(cwd);
	const validated: string[] = [];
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
				validated.push(filePath);
			}
		}
	}
	return {
		paths: validated,
		touchesVerificationCode: validated.some(isVerificationExecutablePath),
	};
}

export function verificationEnvironment(environment = process.env) {
	return stripSecretEnvironment(environment);
}

function summarizeCommandOutput(stdout, stderr, maxChars = 500) {
	const combined = [stderr.toString("utf8"), stdout.toString("utf8")]
		.map((part) => part.trim())
		.filter(Boolean)
		.join("\n");
	if (!combined) return "";
	return combined.length > maxChars
		? `…${combined.slice(combined.length - maxChars)}`
		: combined;
}

export async function runVerificationCommand(
	verifyCommand,
	{ cwd, env = process.env } = {},
) {
	if (!verifyCommand)
		return { skipped: true, ok: true, code: 0, output_excerpt: "" };
	const timeout = timeoutSeconds("verify", env);
	const { stdout, stderr, code, signal } = await runCommand(
		["sh", "-c", verifyCommand],
		{
			cwd,
			env: verificationEnvironment(env),
			timeout,
			allowNonZero: true,
		},
	);
	return {
		skipped: false,
		ok: code === 0,
		code: code ?? signal,
		output_excerpt: code === 0 ? "" : summarizeCommandOutput(stdout, stderr),
	};
}

export async function commitAndPushFixes({
	cwd,
	headRef,
	commitMessage,
	paths,
	env = process.env,
}: {
	cwd: string;
	headRef: string;
	commitMessage: string;
	paths: string[];
	env?: NodeJS.ProcessEnv;
}) {
	if (!Array.isArray(paths) || paths.length === 0) {
		throw new Error("ステージ対象のファイルパスがありません。");
	}
	const allowed = new Set(paths);
	await runGit(["add", "--", ...paths], { cwd, env });
	const stagedRaw = (
		await runGit(["diff", "--cached", "--name-only", "-z"], { cwd, env })
	).toString("utf8");
	const staged = stagedRaw.split("\0").filter(Boolean);
	if (!staged.length) {
		throw new Error("コミット対象の差分がありません。");
	}
	const unexpected = staged.filter((filePath) => !allowed.has(filePath));
	if (unexpected.length) {
		throw new Error(
			`許可範囲外のファイルがステージされました: ${unexpected.join(", ")}`,
		);
	}
	await runGit(["commit", "--file=-"], {
		cwd,
		input: `${commitMessage}\n`,
		env,
	});
	const commitSha = (await runGit(["rev-parse", "HEAD"], { cwd, env }))
		.toString("utf8")
		.trim();
	try {
		await runGit(["push", "origin", `HEAD:refs/heads/${headRef}`], {
			cwd,
			timeout: 60,
			env,
		});
	} catch (error) {
		const wrapped = new Error(
			`コミット（${commitSha.slice(0, 7)}）は作成されましたが、プッシュに失敗したため resolve を中断しました: ${error.message}`,
		) as Error & { unpushedCommitSha?: string };
		wrapped.unpushedCommitSha = commitSha;
		throw wrapped;
	}
	return commitSha;
}

export async function reportThreadResults(
	target,
	plan,
	{ commitSha, env = process.env },
) {
	const replies = [];
	const failed = [];
	const shortSha = commitSha ? commitSha.slice(0, 7) : null;
	for (const item of plan.results) {
		const isFixed = item.status === "fixed";
		if (isFixed && !shortSha) {
			throw new Error("修正コミット SHA が未確定のため resolve できません。");
		}
		const body = isFixed
			? [
					`コミット \`${shortSha}\` で修正しました。`,
					"",
					asPlainText(item.summary),
				].join("\n")
			: [
					"自動修正を保留しました（人間の確認待ち）。",
					"",
					asPlainText(item.summary),
				].join("\n");
		try {
			const result = await replyToReviewThread(target, {
				threadId: item.thread_id,
				body,
				resolve: isFixed,
				env,
			});
			replies.push({ ...result, status: item.status, ok: true });
		} catch (error) {
			const replied = Boolean(error?.replied);
			failed.push({
				thread_id: item.thread_id,
				status: item.status,
				ok: false,
				replied,
				error: error.message,
				recovery_command: isFixed
					? replied
						? `mise run mdw:review:reply --pr ${target.url} --thread ${item.thread_id} --resolve`
						: `mise run mdw:review:reply --pr ${target.url} --thread ${item.thread_id} --resolve --body "コミット ${shortSha} で修正しました。"`
					: `mise run mdw:review:reply --pr ${target.url} --thread ${item.thread_id} --body "自動修正を保留しました。"`,
			});
		}
	}
	return { replies, failed };
}

export async function escalateToWait(
	target,
	issueNumber,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	if (!issueNumber) return { labeled: false, issue_number: null };
	await addIssueLabels(target, issueNumber, ["mdw:wait"], { env });
	return { labeled: true, issue_number: issueNumber };
}

export async function tryEscalateToWait(
	target,
	issueNumber,
	{
		warn = console.error,
		env = process.env,
	}: { warn?: (message: string) => void; env?: NodeJS.ProcessEnv } = {},
) {
	if (!issueNumber) return { labeled: false, issue_number: null };
	try {
		return await escalateToWait(target, issueNumber, { env });
	} catch (error) {
		warn(
			`警告: Issue #${issueNumber} への mdw:wait ラベル付与に失敗しました: ${error.message}`,
		);
		return {
			labeled: false,
			issue_number: issueNumber,
			error: error.message,
		};
	}
}
