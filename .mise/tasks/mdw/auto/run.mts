#!/usr/bin/env node
//MISE description="Issue の着手から実装・検証・Draft PR・レビュー・修正・マージ・cleanup まで一気通貫で自走する"
//USAGE flag "--issue <number>" help="対象の GitHub Issue 番号（必須）"
//USAGE flag "--verify <cmd>" help="実装および修正後に実行する検証コマンド（省略時は MDW_AUTO_VERIFY → MDW_REVIEW_FIX_VERIFY）"
//USAGE flag "--method <method>" help="PR のマージ方式（squash / merge / rebase。省略時は MDW_PR_MERGE_METHOD）"
//USAGE flag "--max-fix-iterations <n>" help="レビュー修正ループの最大反復回数（1〜5、既定 2）"
//USAGE flag "--base <branch>" help="PR のマージ先ベースブランチ" default="main"
//USAGE flag "--no-ship" help="レビュー修正まで完了したあとマージ・cleanup を行わず Draft PR のまま停止する"
//USAGE flag "--no-docs-validate" help="実装後および提出前の docs:validate をスキップする"
//USAGE flag "--allow-untrusted-issue" help="OWNER / MEMBER / COLLABORATOR 以外の投稿者による Issue でも実行を許可する"
//USAGE flag "--dry-run" help="外部書き込みや実装を行わず実行計画だけを表示する"

import { AgentClient, timeoutSeconds } from "../_lib/agent-client.mts";
import {
	escalateAutoRunToWait,
	resolveAutoMaxFixIterations,
	resolveAutoVerifyCommand,
	runFixLoopStage,
	runImplementStage,
	validateImplementPrompt,
} from "../_lib/auto-run.mts";
import { cli, isMainModule } from "../_lib/cli.mts";
import { resolveMergeMethod, validateBaseBranch } from "../_lib/pr.mts";
import { fetchGithubIssue } from "../_lib/triage.mts";
import { run as runShip } from "../ship.mts";
import { run as runStart } from "../start.mts";
import { run as runSubmit } from "../submit.mts";

const trustedIssueAuthorAssociations = new Set([
	"OWNER",
	"MEMBER",
	"COLLABORATOR",
]);

function parseIssueNumber(raw?: string | number | null) {
	if (raw === undefined || raw === null || raw === "") {
		throw new Error("--issue に正の整数を指定してください。");
	}
	const text = String(raw).trim();
	if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
		throw new Error("--issue には正の整数を指定してください。");
	}
	return Number(text);
}

export async function run({
	issue,
	verify,
	method,
	maxFixIterations: rawMaxFixIterations,
	base = "main",
	noShip = false,
	noDocsValidate = false,
	allowUntrustedIssue = false,
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	issue?: string | number;
	verify?: string;
	method?: string;
	maxFixIterations?: string | number;
	base?: string;
	noShip?: boolean;
	noDocsValidate?: boolean;
	allowUntrustedIssue?: boolean;
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	// 必須引数・検証コマンド・マージ方式・プロンプト・タイムアウト・書き込み対応プロバイダーを起動前に検証する。
	const issueNumber = parseIssueNumber(issue);
	const baseBranch = validateBaseBranch(base);
	const verifyCommand = resolveAutoVerifyCommand(verify, env);
	const resolvedMethod = noShip ? null : resolveMergeMethod(method, env);
	const maxFixIterations = resolveAutoMaxFixIterations(rawMaxFixIterations);
	validateImplementPrompt();
	timeoutSeconds("implement", env);
	timeoutSeconds("verify", env);
	const preflightAgent = new AgentClient({
		cwd,
		environment: env,
		workflow: "auto",
	});
	preflightAgent.assertWritableProvider(
		preflightAgent.config("implement"),
		"implement",
		{ allowSandboxCommands: true },
	);

	// 対象 Issue の投稿者権限（OWNER / MEMBER / COLLABORATOR）を起動前に検証する。
	const fetchedIssue = await fetchGithubIssue(issueNumber, { cwd, env });
	if (
		!allowUntrustedIssue &&
		!trustedIssueAuthorAssociations.has(fetchedIssue.author_association)
	) {
		throw new Error(
			`Issue #${issueNumber} の投稿者権限（${fetchedIssue.author_association}）は信頼済みではないため自走を拒否しました。信頼できる Issue の場合は --allow-untrusted-issue を指定してください。`,
		);
	}

	// 1. 着手工程: Issue の難易度トリアージと作業用 worktree の作成を行う（--dry-run 時は計画のみ取得）。
	const start = await runStart({
		issue: issueNumber,
		dryRun,
		cwd,
		env,
	});
	const tier = start.triage?.tier ?? null;

	// --dry-run の場合は、実装・外部書き込みを行わずに実行計画を返す。
	if (dryRun) {
		return {
			status: "dry_run",
			dry_run: true,
			stage: "dry_run",
			issue: fetchedIssue,
			tier,
			base: baseBranch,
			verify_command: verifyCommand,
			method: resolvedMethod,
			max_fix_iterations: maxFixIterations,
			no_ship: noShip,
			no_docs_validate: noDocsValidate,
			start,
		};
	}

	const worktree = start.worktree;
	let currentStage = "implement";
	let submittedPr: { url?: string; number?: number } | null = null;

	const handoffToHuman = async (reason: string, errorMessage: string) => {
		const wait = await escalateAutoRunToWait({
			cwd,
			env,
			issueNumber,
			stage: currentStage,
			reason,
			error: errorMessage,
			worktree,
			pr: submittedPr,
		});
		return {
			status: "waiting_human",
			stage: currentStage,
			reason,
			error: errorMessage,
			issue: fetchedIssue,
			tier,
			worktree,
			pr: submittedPr,
			...wait,
		};
	};

	try {
		// 2. 実装工程: worktree 内で Issue と docs/ を読んで実装・テスト・検証コマンド・docs:validate を実行する。
		const implement = await runImplementStage({
			issue: fetchedIssue,
			tier,
			worktreePath: worktree.path,
			verifyCommand,
			noDocsValidate,
			env,
		});
		if (!implement.ok) {
			return await handoffToHuman(
				implement.reason ?? "implement_failed",
				implement.error ?? "実装工程が停止しました。",
			);
		}

		// 3. 提出工程: docs 検証・コミット・Draft PR 作成・レビュー・評価・PR 投稿を一括実行する。
		currentStage = "submit";
		const submit = await runSubmit({
			title: implement.pr_title,
			body: implement.pr_body,
			issue: issueNumber,
			base: baseBranch,
			message: implement.commit_message,
			files: implement.paths,
			tier,
			noDocsValidate,
			dryRun: false,
			cwd: worktree.path,
			env,
		});
		submittedPr = submit.pr;

		// 4. 修正ループ工程: 未解決レビュースレッドがあれば mdw:review:fix と増分レビューを繰り返す。
		currentStage = "fix_loop";
		const fixLoop = await runFixLoopStage({
			prUrl: submit.pr.url,
			issueNumber,
			base: baseBranch,
			tier,
			verifyCommand,
			maxFixIterations,
			worktreePath: worktree.path,
			env,
		});
		if (!fixLoop.ok) {
			return await handoffToHuman(
				fixLoop.reason ?? "fix_loop_failed",
				fixLoop.error ?? "レビュー修正ループが停止しました。",
			);
		}

		// --no-ship 指定時は、マージ・worktree 掃除を行わず Draft PR 状態で正常終了する。
		if (noShip) {
			return {
				status: "ready_for_ship",
				dry_run: false,
				stage: "fix_loop",
				issue: fetchedIssue,
				tier,
				worktree,
				pr: submit.pr,
				implement,
				submit,
				fix_loop: fixLoop,
			};
		}

		// 5. 仕上げ工程: PR の本番化・マージ・main 更新・worktree 掃除を一括実行する。
		currentStage = "ship";
		const ship = await runShip({
			target: worktree.path,
			pr: submit.pr.url,
			method: resolvedMethod ?? undefined,
			dryRun: false,
			cwd,
			env,
		});

		return {
			status: "completed",
			dry_run: false,
			stage: "ship",
			issue: fetchedIssue,
			tier,
			worktree,
			pr: submit.pr,
			implement,
			submit,
			fix_loop: fixLoop,
			ship,
		};
	} catch (error) {
		return await handoffToHuman("unexpected_error", error.message);
	}
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"Issue の着手から実装・検証・Draft PR・レビュー・修正・マージ・cleanup まで一括で自走します。",
		async () => {
			const result = await run({
				issue: process.env.usage_issue,
				verify: process.env.usage_verify,
				method: process.env.usage_method,
				maxFixIterations: process.env.usage_max_fix_iterations,
				base: process.env.usage_base,
				noShip: process.env.usage_no_ship === "true",
				noDocsValidate: process.env.usage_no_docs_validate === "true",
				allowUntrustedIssue: process.env.usage_allow_untrusted_issue === "true",
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
			if (result.status === "waiting_human") {
				console.error(`エラー: ${result.error}`);
				process.exitCode = 1;
			}
		},
		{
			usage: [
				"usage_issue",
				"usage_verify",
				"usage_method",
				"usage_max_fix_iterations",
				"usage_base",
				"usage_no_ship",
				"usage_no_docs_validate",
				"usage_allow_untrusted_issue",
				"usage_dry_run",
			],
		},
	);
}
