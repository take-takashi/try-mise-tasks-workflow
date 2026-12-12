#!/usr/bin/env node
//MISE description="Issue の難易度トリアージと作業用 worktree 作成を一括で行う"
//USAGE flag "--issue <number>" help="対象の GitHub Issue 番号（--text と排他）"
//USAGE flag "--text <text>" help="作業内容テキスト（--issue と排他）"
//USAGE flag "--branch <branch>" help="作成するブランチ名（省略時は Issue または --text から AI 生成）"
//USAGE flag "--skip-triage" help="難易度トリアージをスキップして worktree 作成のみ行う"
//USAGE flag "--no-setup" help="MDW_WORKTREE_SETUP_CMD による worktree 作成直後のセットアップをスキップする"
//USAGE flag "--dry-run" help="AI 呼び出しや worktree 作成を行わず計画だけを表示する"

import { cli, isMainModule } from "./_lib/cli.mts";
import { fetchGithubIssue, triageTask } from "./_lib/triage.mts";
import { resolveWorktreeSetupCommand } from "./_lib/worktree.mts";
import { createWorktree } from "./worktree/new.mts";

export async function run({
	issue,
	text,
	branch,
	skipTriage = false,
	noSetup = false,
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	issue?: string | number;
	text?: string;
	branch?: string;
	skipTriage?: boolean;
	noSetup?: boolean;
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	const hasIssue = issue !== undefined && issue !== null;
	const hasText = text !== undefined && text !== null;
	if (hasIssue && hasText) {
		throw new Error("--issue と --text は同時に指定できません。");
	}
	if (!hasIssue && !hasText && !(skipTriage && branch)) {
		throw new Error(
			"--issue または --text（--skip-triage 時は --branch のみも可）を指定してください。",
		);
	}

	// 難易度トリアージを実行する（--skip-triage 指定時はスキップする）。
	const triage = skipTriage
		? null
		: await triageTask({ issue, text, dryRun, cwd, env });

	// ブランチ名が未指定の場合に AI へ渡す作業内容を解決する。
	let taskText: string | undefined;
	if (!branch) {
		if (hasIssue) {
			const fetched = await fetchGithubIssue(issue, { cwd, env });
			taskText = `#${fetched.number} ${fetched.title}`;
		} else if (typeof text === "string" && text.trim()) {
			taskText = text.trim();
		}
	}

	// --dry-run の場合は worktree を作成せず計画だけを返す。
	if (dryRun) {
		return {
			dry_run: true,
			triage,
			worktree: {
				branch: branch ?? null,
				task: branch ? null : (taskText ?? null),
				setup_command: resolveWorktreeSetupCommand(env),
				no_setup: noSetup,
			},
		};
	}

	// 作業用 worktree を作成する。
	const worktree = await createWorktree({
		branch,
		task: branch ? undefined : taskText,
		noSetup,
		cwd,
		env,
	});
	return {
		dry_run: false,
		triage,
		worktree,
	};
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"Issue の難易度トリアージと作業用 worktree 作成を一括で行います。",
		async () => {
			const result = await run({
				issue: process.env.usage_issue,
				text: process.env.usage_text,
				branch: process.env.usage_branch,
				skipTriage: process.env.usage_skip_triage === "true",
				noSetup: process.env.usage_no_setup === "true",
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{
			usage: [
				"usage_issue",
				"usage_text",
				"usage_branch",
				"usage_skip_triage",
				"usage_no_setup",
				"usage_dry_run",
			],
		},
	);
}
