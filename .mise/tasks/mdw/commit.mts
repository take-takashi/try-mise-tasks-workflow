#!/usr/bin/env node
//MISE description="明示パス指定と日本語 Conventional Commits 形式でコミットする"
//USAGE flag "--message <text>" help="Conventional Commits 形式のコミットメッセージ（--message-file と排他、省略時は差分から AI 生成）"
//USAGE flag "--message-file <path>" help="コミットメッセージを読み込むファイルパス（--message と排他）"
//USAGE flag "--dry-run" help="ステージやコミットを行わず計画だけを表示する"
//USAGE arg "[files]..." var=#true help="ステージ・コミット対象のファイルパス（省略時は既にステージ済みの変更のみ対象）"

import { cli, isMainModule } from "./_lib/cli.mts";
import { commitChanges, parseCommitCliArgs } from "./_lib/commit.mts";

export async function run(options = {}) {
	// 対象ブランチ・明示パス・メッセージを検証し、ステージおよびコミット（または計画出力）を行う。
	return commitChanges(options);
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"明示パス指定と日本語 Conventional Commits 形式でコミットします。",
		async () => {
			const files = parseCommitCliArgs(process.argv.slice(2));
			const result = await run({
				message: process.env.usage_message,
				messageFile: process.env.usage_message_file,
				dryRun: process.env.usage_dry_run === "true",
				files,
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{
			usage: [
				"usage_message",
				"usage_message_file",
				"usage_dry_run",
				"usage_files",
			],
		},
	);
}
