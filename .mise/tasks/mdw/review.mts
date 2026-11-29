#!/usr/bin/env node
//MISE description="MDWのレビュー ワークフローを実行する"
//USAGE flag "--base <ref>" help="比較元のブランチまたはコミット" default="main"
//USAGE flag "--head <ref>" help="レビュー対象のブランチまたはコミット" default="HEAD"
//USAGE flag "--roles <csv>" help="実行するレビュー観点（カンマ区切り: security,architecture,quality）"
//USAGE flag "--incremental" help="前回のレビュー済みコミットからの増分差分のみを対象にする"
//USAGE flag "--since <ref>" help="指定したコミットからの増分差分を対象にする（--incremental と排他）"

import { AgentClient } from "./_lib/agent-client.mts";
import { cli, isMainModule } from "./_lib/cli.mts";
import {
	parseReviewRoles,
	validateReviewPrompts,
} from "./_lib/review-data.mts";
import {
	prepare,
	requireReviewResult,
	saveReviewSummary,
	summarizeReviews,
} from "./_lib/review-steps.mts";
import { ReviewWorkspace } from "./_lib/review-workspace.mts";
import { review } from "./_lib/reviewer.mts";

export async function run(
	options: {
		baseRef?: string;
		headRef?: string;
		cwd?: string;
		roles?: string | string[] | null;
		incremental?: boolean;
		since?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	// 実行対象のレビュー観点を検証し、正規化する。
	const selectedRoles = parseReviewRoles(options.roles);
	// 実行する worktree と AI CLI の実行環境を用意する。
	const workspace = await ReviewWorkspace.discover(options.cwd);
	const agent = new AgentClient({
		cwd: workspace.root,
		environment: options.env ?? process.env,
	});
	// 選択された観点のプロンプトが揃っているか先に確認する。
	validateReviewPrompts(selectedRoles);
	// すべてのレビューが同じ差分を見るように、対象のコミット・変更ファイル・共有差分を固定する。
	const manifest = await prepare(
		{ ...options, roles: selectedRoles },
		workspace,
	);
	// 選択された観点に使う AI CLI の設定と認証を確認する。
	await agent.check(selectedRoles);

	// 選択されたレビュー観点を並列に実行し、すべての成否が確定するまで待つ。
	const outcomes = await Promise.allSettled(
		[
			// OWASP の視点から認証や入力処理などの安全性を確認する。
			selectedRoles.includes("security")
				? review("security", manifest, workspace, agent)
				: null,
			// 設計方針との整合や運用・障害耐性の問題を確認する。
			selectedRoles.includes("architecture")
				? review("architecture", manifest, workspace, agent)
				: null,
			// 変更の正しさやテスト観点の妥当性を確認する。
			selectedRoles.includes("quality")
				? review("quality", manifest, workspace, agent)
				: null,
		].filter(Boolean),
	);

	// 失敗したレビューがあれば、エラーにして集約を中断する。
	const reviews = outcomes.map(requireReviewResult);
	// 対象が一致することを確かめ、観点ごとの結果をまとめる。
	const result = summarizeReviews(manifest, reviews, workspace);
	// 集約結果を .reviews/merged.json に保存する。
	const file = saveReviewSummary(result, workspace);
	// 保存先とレビュー全体の所要時間を表示する。
	console.log(
		`集約結果を保存しました: ${file}（全体: ${result.duration_seconds.toFixed(3)}秒）`,
	);
	return result;
}

// mise などからタスクファイルを直接実行したときは、run() を呼び出す。
// 別のワークフローから run() を import しただけでは、レビューは始まらない。
if (isMainModule(import.meta)) {
	// ヘルプの表示と、失敗時の終了コードの設定を cli() に任せる。
	await cli(
		"セキュリティ、アーキテクチャ・運用、品質の観点で並列レビューします。",
		// mise が渡したフラグを使ってレビューを開始する。
		() =>
			run({
				baseRef: process.env.usage_base,
				headRef: process.env.usage_head,
				roles: process.env.usage_roles,
				incremental: process.env.usage_incremental === "true",
				since: process.env.usage_since,
			}),
		{
			usage: [
				"usage_base",
				"usage_head",
				"usage_roles",
				"usage_incremental",
				"usage_since",
			],
		},
	);
}
