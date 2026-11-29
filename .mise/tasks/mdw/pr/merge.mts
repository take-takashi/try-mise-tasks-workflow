#!/usr/bin/env node
//MISE description="GitHub Pull Request を指定方式でマージする（worktree を変更しない）"
//USAGE flag "--pr <url>" help="対象の GitHub Pull Request の URL"
//USAGE flag "--method <method>" help="マージ方式（squash / merge / rebase。省略時は MDW_PR_MERGE_METHOD を参照）"
//USAGE flag "--dry-run" help="マージを実行せず計画だけを表示する"

import { cli, isMainModule } from "../_lib/cli.mts";
import {
	parsePullRequestUrl,
	verifyOpenPullRequest,
} from "../_lib/github-pr.mts";
import {
	mergePullRequest,
	resolveMergeMethod,
	verifyPullRequestMatchesOrigin,
} from "../_lib/pr.mts";

export async function run({
	pr,
	method,
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	pr?: string;
	method?: string;
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	// --method または MDW_PR_MERGE_METHOD からマージ方式を解決・検証する。
	const resolvedMethod = resolveMergeMethod(method, env);
	// --pr の URL 形式と、現在の作業リポジトリの origin との一致を検証する。
	const parsed = parsePullRequestUrl(pr);
	await verifyPullRequestMatchesOrigin(parsed, { cwd, env });
	// 対象のオープンな Pull Request とヘッドコミット SHA を確認する。
	const target = await verifyOpenPullRequest(pr, { env });
	// GitHub REST API でマージを実行する（ローカルブランチや worktree は変更しない）。
	return mergePullRequest(target, resolvedMethod, { dryRun, env });
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"GitHub Pull Request を指定方式でマージします。",
		async () => {
			const result = await run({
				pr: process.env.usage_pr,
				method: process.env.usage_method,
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{ usage: ["usage_pr", "usage_method", "usage_dry_run"] },
	);
}
