#!/usr/bin/env node
//MISE description="PR の本番化・マージ・main 最新化・worktree 掃除を一括で実行する"
//USAGE arg "<target>" help="片付ける worktree のパス"
//USAGE flag "--pr <url>" help="対象の GitHub Pull Request の URL"
//USAGE flag "--method <method>" help="マージ方式（squash / merge / rebase。省略時は MDW_PR_MERGE_METHOD を参照）"
//USAGE flag "--clean-ignored <paths>" help="追加で削除を許可する無視対象パス（カンマ区切り）"
//USAGE flag "--no-clean-reviews" help=".reviews の自動掃除を無効にする"
//USAGE flag "--dry-run" help="外部書き込みや削除を行わず計画だけを表示する"

import { cli, isMainModule } from "./_lib/cli.mts";
import { resolveMergeMethod } from "./_lib/pr.mts";
import { fastForwardMain } from "./_lib/workflow.mts";
import {
	getCleanHead,
	repository,
	resolveCleanIgnoredPaths,
	resolveCleanupTarget,
} from "./_lib/worktree.mts";
import { run as runPrMerge } from "./pr/merge.mts";
import { run as runPrReady } from "./pr/ready.mts";
import { cleanupWorktree } from "./worktree/cleanup.mts";

export async function run({
	target,
	pr,
	method,
	cleanIgnored,
	noCleanReviews = false,
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	target?: string;
	pr?: string;
	method?: string;
	cleanIgnored?: string;
	noCleanReviews?: boolean;
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	if (!target) throw new Error("削除する worktree を指定してください。");
	// マージ方式と掃除対象パスを事前に検証する。
	const resolvedMethod = resolveMergeMethod(method, env);
	const cleanReviews = !noCleanReviews;
	const allowedIgnored = resolveCleanIgnoredPaths({
		cleanIgnored,
		cleanReviews,
		env,
	});

	// 1. Draft PR であれば本番 PR（Ready for review）へ切り替える。
	const ready = await runPrReady({ pr, dryRun, cwd, env });

	// --dry-run の場合は、PR が本番化予定であることを前提にマージ計画と cleanup 事前確認結果を返す。
	if (dryRun) {
		const { root, items } = repository(cwd);
		const worktree = resolveCleanupTarget({ target, cwd, root, items });
		const { cleanableIgnored } = getCleanHead(worktree.path, allowedIgnored);
		return {
			dry_run: true,
			ready,
			merge: {
				pr: ready.pr,
				number: ready.number,
				method: resolvedMethod,
				merged: false,
				dry_run: true,
			},
			main_updated: false,
			cleanup: {
				branch: worktree.branch,
				path: worktree.path,
				cleaned_ignored: cleanableIgnored,
				removed: false,
			},
		};
	}

	// 2. GitHub REST API 経由で PR をマージする。
	const merge = await runPrMerge({
		pr,
		method: resolvedMethod,
		dryRun: false,
		cwd,
		env,
	});

	// 3. 親チェックアウトの main を最新化する。
	const mainUpdated = await fastForwardMain(cwd, { env });

	// 4. マージ済み確認後、許可された生成物を掃除して worktree とローカルブランチを削除する。
	const cleanup = cleanupWorktree({
		target,
		cwd,
		cleanIgnored,
		cleanReviews,
		dryRun: false,
		env,
	});

	return {
		dry_run: false,
		ready,
		merge,
		main_updated: mainUpdated,
		cleanup,
	};
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"PR の本番化・マージ・main 最新化・worktree 掃除を一括で実行します。",
		async () => {
			const result = await run({
				target: process.env.usage_target,
				pr: process.env.usage_pr,
				method: process.env.usage_method,
				cleanIgnored: process.env.usage_clean_ignored,
				noCleanReviews: process.env.usage_no_clean_reviews === "true",
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{
			usage: [
				"usage_target",
				"usage_pr",
				"usage_method",
				"usage_clean_ignored",
				"usage_no_clean_reviews",
				"usage_dry_run",
			],
		},
	);
}
