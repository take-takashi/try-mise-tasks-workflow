#!/usr/bin/env node
//MISE description="マージ済みの worktree を片付ける"
//USAGE arg "<target>" help="対象の worktree のパス"
//USAGE flag "--clean-ignored <paths>" help="削除を許可する無視対象パス（カンマ区切り。省略時は MDW_WORKTREE_CLEANUP_IGNORED を参照）"
//USAGE flag "--clean-reviews" help=".reviews ディレクトリを削除許可リストに追加する"
//USAGE flag "--dry-run" help="削除を実行せず確認結果と掃除予定パスだけを表示する"
import {
	assertSupportedNodeVersion,
	isMainModule,
} from "../_lib/node-version.mts";
import {
	assertMerged,
	cleanAllowedIgnoredPaths,
	getCleanHead,
	origin,
	removeWorktree,
	repository,
	resolveCleanIgnoredPaths,
	resolveCleanupTarget,
	updateMain,
} from "../_lib/worktree.mts";

export function cleanupWorktree({
	target,
	cwd = origin(),
	cleanIgnored,
	cleanReviews = false,
	dryRun = false,
	env = process.env,
}: {
	target?: string;
	cwd?: string;
	cleanIgnored?: string;
	cleanReviews?: boolean;
	dryRun?: boolean;
	env?: NodeJS.ProcessEnv;
} = {}) {
	if (!target) throw new Error("削除する worktree を指定してください。");
	// 削除を許可する無視対象パスの指定を検証し、正規化する。
	const allowedIgnored = resolveCleanIgnoredPaths({
		cleanIgnored,
		cleanReviews,
		env,
	});
	// 親のチェックアウトの場所と、登録済みの worktree を調べる。
	const { root, items } = repository(cwd, { env });
	// 指定されたパスが .worktree/ 内の作業場所であることを確認する。
	const worktree = resolveCleanupTarget({ target, cwd, root, items });
	// 未コミットの変更や未許可の未追跡・無視対象ファイルがないことを確かめ、先端のコミットを取得する。
	const { head, cleanableIgnored } = getCleanHead(
		worktree.path,
		allowedIgnored,
		{ env },
	);
	// main を fast-forward できる場合は更新し、マージの判定に使うコミットを決める。
	const main = updateMain(root, items, { env });
	// 対象のコミットが Git の履歴またはマージ済みの PR から確認できるかを調べる。
	assertMerged(root, worktree, head, main, { env });
	// --dry-run の場合は生成物も worktree も削除せず、確認結果と掃除予定パスだけを返す。
	if (dryRun) {
		return {
			branch: worktree.branch,
			path: worktree.path,
			head_commit: head,
			cleaned_ignored: cleanableIgnored,
			removed: false,
			dry_run: true,
		};
	}
	// マージ済み確認後に、明示許可された無視対象パスだけを安全に掃除する。
	const cleanedIgnored = cleanAllowedIgnoredPaths(
		worktree.path,
		head,
		allowedIgnored,
		{ env },
	);
	// 確認後に対象が変わっていなければ、worktree とローカルブランチを削除する。
	return removeWorktree(root, worktree, head, cleanedIgnored, { env });
}

// タスクファイルを実行したときに処理を始める。import では作業場所を変更しない。
if (isMainModule(import.meta)) {
	try {
		assertSupportedNodeVersion();
		// mise が渡したパスとオプションを使って、対象の worktree を片付ける。
		const result = cleanupWorktree({
			target: process.env.usage_target,
			cleanIgnored: process.env.usage_clean_ignored,
			cleanReviews: process.env.usage_clean_reviews === "true",
			dryRun: process.env.usage_dry_run === "true",
		});
		// 呼び出し元が使えるように、結果を JSON で返す。
		console.log(JSON.stringify(result));
	} catch (error) {
		// 失敗の理由を標準エラーに出し、終了コードで失敗を伝える。
		console.error(`エラー: ${error.message}`);
		process.exitCode = 1;
	}
}
