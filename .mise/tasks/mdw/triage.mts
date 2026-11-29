#!/usr/bin/env node
//MISE description="Issue や作業内容から難易度ティア（low / medium / high）を判定する"
//USAGE flag "--issue <number>" help="判定対象の GitHub Issue 番号（--text と排他）"
//USAGE flag "--text <text>" help="判定対象の作業内容テキスト（--issue と排他）"
//USAGE flag "--dry-run" help="AI CLI を呼ばず取得・検証済みの入力概要だけを表示する"

import { cli, isMainModule } from "./_lib/cli.mts";
import { triageTask } from "./_lib/triage.mts";

export async function run(
	options: {
		issue?: string | number;
		text?: string;
		dryRun?: boolean;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	// Issue またはテキストから難易度ティア（low / medium / high）を判定する。
	return triageTask(options);
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"Issue や作業内容から難易度ティア（low / medium / high）を判定します。",
		async () => {
			const result = await run({
				issue: process.env.usage_issue,
				text: process.env.usage_text,
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{ usage: ["usage_issue", "usage_text", "usage_dry_run"] },
	);
}
