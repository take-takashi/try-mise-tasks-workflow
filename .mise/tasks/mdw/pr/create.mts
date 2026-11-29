#!/usr/bin/env node
//MISE description="作業ブランチをプッシュし GitHub Pull Request を作成する"
//USAGE flag "--title <text>" help="Pull Request のタイトル"
//USAGE flag "--body <text>" help="Pull Request の本文（--body-file と排他）"
//USAGE flag "--body-file <path>" help="Pull Request の本文を読み込むファイルパス（--body と排他）"
//USAGE flag "--base <branch>" help="マージ先ベースブランチ" default="main"
//USAGE flag "--issue <number>" help="Closes #<n> で紐付ける Issue 番号"
//USAGE flag "--draft" help="Draft Pull Request として作成する"
//USAGE flag "--dry-run" help="プッシュや PR 作成を行わず計画だけを表示する"

import { cli, isMainModule } from "../_lib/cli.mts";
import {
	createPullRequest,
	findExistingOpenPullRequest,
	pushCurrentBranch,
	resolvePrContent,
	resolvePrCreateContext,
} from "../_lib/pr.mts";

export async function run({
	title,
	body,
	bodyFile,
	base = "main",
	issue,
	draft = false,
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	title?: string;
	body?: string;
	bodyFile?: string;
	base?: string;
	issue?: string | number;
	draft?: boolean;
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	// 作業ブランチ・未コミット変更の有無・origin リモートを検証する。
	const context = await resolvePrCreateContext({ base, cwd, env });
	// タイトル・本文（または --body-file）・Issue 紐付けを検証・整形する。
	const content = resolvePrContent({
		title,
		body,
		bodyFile,
		issue,
		root: context.root,
		cwd,
	});
	// 同じヘッド・ベースに対するオープンな PR が既にあるか確認する。
	const existing = await findExistingOpenPullRequest(context, { env });
	// --dry-run の場合はプッシュや PR 作成を行わず計画を返す。
	if (dryRun) {
		return {
			dry_run: true,
			already_exists: Boolean(existing),
			url: existing?.url ?? null,
			number: existing?.number ?? null,
			draft: existing ? existing.draft : Boolean(draft),
			branch: context.branch,
			base: context.base,
			title: content.title,
			body: content.body,
		};
	}
	// 作業ブランチを origin へプッシュする。
	await pushCurrentBranch(context, { env });
	// 既存のオープンな PR があれば二重作成せず既存情報を返す。
	if (existing) {
		return {
			dry_run: false,
			already_exists: true,
			url: existing.url,
			number: existing.number,
			draft: existing.draft,
			branch: context.branch,
			base: context.base,
		};
	}
	// GitHub 上へ新しい Pull Request（--draft 指定時は Draft PR）を作成する。
	const created = await createPullRequest(context, content, { draft, env });
	return {
		dry_run: false,
		already_exists: false,
		url: created.url,
		number: created.number,
		draft: created.draft,
		branch: context.branch,
		base: context.base,
	};
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"作業ブランチをプッシュし GitHub Pull Request を作成します。",
		async () => {
			const result = await run({
				title: process.env.usage_title,
				body: process.env.usage_body,
				bodyFile: process.env.usage_body_file,
				base: process.env.usage_base ?? "main",
				issue: process.env.usage_issue,
				draft: process.env.usage_draft === "true",
				dryRun: process.env.usage_dry_run === "true",
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{
			usage: [
				"usage_title",
				"usage_body",
				"usage_body_file",
				"usage_base",
				"usage_issue",
				"usage_draft",
				"usage_dry_run",
			],
		},
	);
}
