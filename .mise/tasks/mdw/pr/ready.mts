#!/usr/bin/env node
//MISE description="Draft Pull Request を本番 PR（Ready for review）へ切り替える"
//USAGE flag "--pr <url>" help="対象の GitHub Pull Request の URL"
//USAGE flag "--dry-run" help="外部書き込みを行わず対象状態だけを表示する"

import { cli, isMainModule } from "../_lib/cli.mts";
import { verifyOpenPullRequest } from "../_lib/github-pr.mts";
import { markPullRequestReady } from "../_lib/pr.mts";

export async function run({ pr, dryRun = false } = {}) {
	// 対象のオープンな Pull Request と現在の Draft 状態を確認する。
	const target = await verifyOpenPullRequest(pr);
	// Draft PR を本番 PR へ切り替える（既に Ready ならべき等に成功を返す）。
	return markPullRequestReady(target, { dryRun });
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"Draft Pull Request を本番 PR（Ready for review）へ切り替えます。",
		async () => {
			const result = await run({
				pr: process.env.usage_pr,
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{ usage: ["usage_pr", "usage_dry_run"] },
	);
}
