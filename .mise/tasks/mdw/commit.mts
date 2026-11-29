#!/usr/bin/env node
//MISE description="明示パス指定と日本語 Conventional Commits 形式でコミットする"
//USAGE flag "--message <text>" help="Conventional Commits 形式のコミットメッセージ（--message-file と排他、省略時は差分から AI 生成）"
//USAGE flag "--message-file <path>" help="コミットメッセージを読み込むファイルパス（--message と排他）"
//USAGE flag "--dry-run" help="ステージやコミットを行わず計画だけを表示する"
//USAGE arg "[files]..." var=#true help="ステージ・コミット対象のファイルパス（省略時は既にステージ済みの変更のみ対象）"

import { cli, isMainModule } from "./_lib/cli.mts";
import {
	executeCommit,
	parseCommitCliArgs,
	planCommitPaths,
	resolveCommitContext,
	resolveCommitMessage,
	resolveTargetPaths,
	stageTargetPaths,
} from "./_lib/commit.mts";

export async function run({
	message,
	messageFile,
	files = [],
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	message?: string;
	messageFile?: string;
	files?: string[];
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	// Git worktree のルートと作業ブランチを確認する（main・detached HEAD は拒否）。
	const { root, branch } = await resolveCommitContext({ cwd, env });
	// 明示指定されたパスを解決し、作業ツリー外・シンボリックリンク脱出・禁止パスを拒否する。
	const targetPaths = await resolveTargetPaths(files, { root, cwd, env });
	// 変更対象ファイルを確認し、指定外の事前ステージ混入や秘密ファイルの混入をステージ前に拒否する。
	const plannedPaths = await planCommitPaths(root, targetPaths, { env });
	// コミットメッセージを検証または AI 生成する（ステージ前に完了させて失敗時のインデックス汚染を防ぐ）。
	const resolved = await resolveCommitMessage({
		message,
		messageFile,
		root,
		cwd,
		paths: plannedPaths,
		stagedOnly: targetPaths.length === 0,
		env,
	});
	// --dry-run の場合はステージもコミットも行わず計画を返す。
	if (dryRun) {
		return {
			dry_run: true,
			branch,
			commit_sha: null,
			message: resolved.message,
			generated_message: resolved.generated,
			paths: plannedPaths,
		};
	}
	// 検証済みの明示パスのみをステージし、最終的なステージ内容を再確認する。
	const stagedPaths = await stageTargetPaths(root, targetPaths, { env });
	// 確定したメッセージでコミットを実行し、コミット SHA を取得する。
	const commitSha = await executeCommit(root, resolved.message, { env });
	return {
		dry_run: false,
		branch,
		commit_sha: commitSha,
		message: resolved.message,
		generated_message: resolved.generated,
		paths: stagedPaths,
	};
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
