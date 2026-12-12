#!/usr/bin/env node
//MISE description="作業用ブランチと worktree を作成する"
//USAGE arg "[task]" help="作業内容"
//USAGE flag "--branch <branch>" help="AI が決めたブランチ名"
//USAGE flag "--no-setup" help="MDW_WORKTREE_SETUP_CMD による作成直後のセットアップをスキップする"
import { timeoutSeconds } from "../_lib/agent-client.mts";
import {
	assertSupportedNodeVersion,
	isMainModule,
} from "../_lib/node-version.mts";
import {
	addWorktree,
	origin,
	repository,
	resolveBranchName,
	resolveWorktreeSetupCommand,
	runWorktreeSetup,
	uniqueBranch,
	updateMain,
	validateBranchInput,
} from "../_lib/worktree.mts";

export async function createWorktree({
	branch,
	task,
	noSetup = false,
	cwd = origin(),
	env = process.env,
}: {
	branch?: string;
	task?: string;
	noSetup?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	// ブランチ名と作業内容のどちらか一方が指定されたことを確認する。
	validateBranchInput({ branch, task });
	// セットアップコマンドとタイムアウト設定を worktree 作成前に検証する。
	const setupCommand = resolveWorktreeSetupCommand(env);
	if (setupCommand && !noSetup) {
		timeoutSeconds("worktree", env);
	}
	// 親のチェックアウトの場所と、登録済みの worktree を調べる。
	const { root, items } = repository(cwd, { env });
	// 指定されたブランチ名を確認するか、作業内容から AI に名前を生成させる。
	const requested = await resolveBranchName({ branch, task }, root);
	// main を fast-forward できる場合は更新し、作業の基点を決める。
	const { base, remote } = updateMain(root, items, { env });
	// 既存のブランチや作業場所と重複しない名前とパスを選ぶ。
	const destination = uniqueBranch(root, requested, remote);
	// 選んだブランチと worktree を基点のコミットから作成する。
	const created = addWorktree(root, destination, base);
	// MDW_WORKTREE_SETUP_CMD が設定されていれば、作成した worktree 内で依存セットアップを実行する。
	const setup = await runWorktreeSetup(created.path, setupCommand, {
		skip: noSetup,
		env,
	});
	return { ...created, setup };
}

// タスクファイルを実行したときに処理を始める。import では作業場所を変更しない。
if (isMainModule(import.meta)) {
	try {
		assertSupportedNodeVersion();
		// mise が渡した作業内容またはブランチ名で worktree を作成する。
		const result = await createWorktree({
			task: process.env.usage_task,
			branch: process.env.usage_branch,
			noSetup: process.env.usage_no_setup === "true",
		});
		// 呼び出し元が使えるように、結果を JSON で返す。
		console.log(JSON.stringify(result));
	} catch (error) {
		// 失敗の理由を標準エラーに出し、終了コードで失敗を伝える。
		console.error(`エラー: ${error.message}`);
		process.exitCode = 1;
	}
}
