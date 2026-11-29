#!/usr/bin/env node
//MISE description="docs 検証・コミット・Draft PR 作成・レビュー・評価投稿を一括で実行する"
//USAGE flag "--title <text>" help="Pull Request のタイトル"
//USAGE flag "--body <text>" help="Pull Request の本文（--body-file と排他）"
//USAGE flag "--body-file <path>" help="Pull Request の本文ファイル（--body と排他）"
//USAGE flag "--issue <number>" help="Closes #<n> で紐付ける Issue 番号"
//USAGE flag "--base <branch>" help="PR のマージ先ベースブランチ" default="main"
//USAGE flag "--review-base <ref>" help="レビュー比較元の Git 参照（省略時は --base）"
//USAGE flag "--message <text>" help="コミットメッセージ（--message-file と排他）"
//USAGE flag "--message-file <path>" help="コミットメッセージファイル（--message と排他）"
//USAGE flag "--tier <tier>" help="レビュー難易度ティア（low / medium / high）"
//USAGE flag "--incremental" help="前回レビュー済みコミットからの増分レビューを実行する"
//USAGE flag "--roles <csv>" help="実行するレビュー観点（カンマ区切り）"
//USAGE flag "--no-draft" help="Draft ではなく通常 PR として作成する"
//USAGE flag "--no-docs-validate" help="事前の docs:validate をスキップする"
//USAGE flag "--dry-run" help="外部書き込みを行わず計画だけを表示する"
//USAGE arg "[files]..." var=#true help="コミット対象のファイルパス（省略時はステージ済み変更があればコミット）"

import fs from "node:fs";
import { normalizeTier } from "./_lib/agent-client.mts";
import { cli, isMainModule } from "./_lib/cli.mts";
import { runCommand } from "./_lib/command.mts";
import { resolvePrContent, validateBaseBranch } from "./_lib/pr.mts";
import { parseReviewRoles } from "./_lib/review-data.mts";
import {
	countReviewFindings,
	hasPendingCommitChanges,
	parseSubmitCliArgs,
	runDocsValidationIfPresent,
	runJudgeInWorkspace,
} from "./_lib/workflow.mts";
import { run as runCommit } from "./commit.mts";
import { run as runPrCreate } from "./pr/create.mts";
import { run as runPost } from "./review/post.mts";
import { run as runReview } from "./review.mts";

export async function run({
	title,
	body,
	bodyFile,
	issue,
	base = "main",
	reviewBase,
	message,
	messageFile,
	files = [],
	tier,
	incremental = false,
	roles,
	noDraft = false,
	noDocsValidate = false,
	dryRun = false,
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
}: {
	title?: string;
	body?: string;
	bodyFile?: string;
	issue?: string | number;
	base?: string;
	reviewBase?: string;
	message?: string;
	messageFile?: string;
	files?: string[];
	tier?: string | null;
	incremental?: boolean;
	roles?: string | string[] | null;
	noDraft?: boolean;
	noDocsValidate?: boolean;
	dryRun?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
} = {}) {
	// レビュー用の観点と難易度ティア、および PR 引数を事前に検証する。
	const selectedRoles = parseReviewRoles(roles);
	const requestedTier = normalizeTier(tier);
	validateBaseBranch(base);
	const root = fs.realpathSync(
		(
			await runCommand(["git", "rev-parse", "--show-toplevel"], { cwd, env })
		).stdout
			.toString("utf8")
			.trim(),
	);
	resolvePrContent({ title, body, bodyFile, issue, root, cwd });

	// 1. docs/ 配下と docs:validate がある場合は事前に仕様・testent の整合を検証する。
	const docs = await runDocsValidationIfPresent(cwd, {
		env,
		skipDocsValidate: noDocsValidate,
	});

	// 2. コミット対象パスまたはステージ済み変更がある場合は mdw:commit を実行する。
	const shouldCommit = await hasPendingCommitChanges(cwd, files, { env });
	const commit = shouldCommit
		? await runCommit({ message, messageFile, files, dryRun, cwd, env })
		: { skipped: true };

	// --dry-run の場合は外部書き込みを行わず計画だけを返す。
	if (dryRun) {
		const prPlan = shouldCommit
			? {
					dry_run: true,
					planned_after_commit: true,
					title: title ?? null,
					base,
					draft: !noDraft,
				}
			: await runPrCreate({
					title,
					body,
					bodyFile,
					base,
					issue,
					draft: !noDraft,
					dryRun: true,
					cwd,
					env,
				});
		return {
			dry_run: true,
			docs,
			commit,
			pr: prPlan,
			review: null,
			judge: null,
			post: null,
		};
	}

	// 3. 作業ブランチをプッシュし Pull Request（既定は Draft PR）を作成する。
	const pr = await runPrCreate({
		title,
		body,
		bodyFile,
		base,
		issue,
		draft: !noDraft,
		dryRun: false,
		cwd,
		env,
	});

	// 4. コミット済み差分に対して並列レビューを実行する。
	const reviewResult = await runReview({
		baseRef: reviewBase ?? base,
		headRef: "HEAD",
		roles: selectedRoles,
		incremental,
		tier: requestedTier,
		cwd,
		env,
	});

	// 5. 指摘が 1 件以上ある場合のみ Judge と PR 投稿を実行する。
	const findingsCount = countReviewFindings(reviewResult);
	let judge: { total: number; accepted: number } | null = null;
	let post: unknown = null;
	if (findingsCount > 0) {
		const judged = await runJudgeInWorkspace(cwd, { env });
		judge = { total: judged.total, accepted: judged.accepted };
		if (judged.accepted > 0) {
			post = await runPost({ pr: pr.url, dryRun: false, cwd, env });
		}
	}

	return {
		dry_run: false,
		docs,
		commit,
		pr,
		review: {
			findings: findingsCount,
			duration_seconds: reviewResult.duration_seconds,
			review_mode: reviewResult.target.review_mode,
			roles: reviewResult.target.roles,
			tier: reviewResult.target.tier ?? null,
		},
		judge,
		post,
	};
}

// タスクファイルを直接実行したときに、mise が渡した引数で run() を呼び出す。
if (isMainModule(import.meta)) {
	await cli(
		"docs 検証・コミット・Draft PR 作成・レビュー・評価投稿を一括で実行します。",
		async () => {
			const files = parseSubmitCliArgs(process.argv.slice(2));
			const result = await run({
				title: process.env.usage_title,
				body: process.env.usage_body,
				bodyFile: process.env.usage_body_file,
				issue: process.env.usage_issue,
				base: process.env.usage_base ?? "main",
				reviewBase: process.env.usage_review_base,
				message: process.env.usage_message,
				messageFile: process.env.usage_message_file,
				tier: process.env.usage_tier,
				incremental: process.env.usage_incremental === "true",
				roles: process.env.usage_roles,
				noDraft: process.env.usage_no_draft === "true",
				noDocsValidate: process.env.usage_no_docs_validate === "true",
				dryRun: process.env.usage_dry_run === "true",
				files,
			});
			console.log(JSON.stringify(result, null, 2));
		},
		{
			usage: [
				"usage_title",
				"usage_body",
				"usage_body_file",
				"usage_issue",
				"usage_base",
				"usage_review_base",
				"usage_message",
				"usage_message_file",
				"usage_tier",
				"usage_incremental",
				"usage_roles",
				"usage_no_draft",
				"usage_no_docs_validate",
				"usage_dry_run",
				"usage_files",
			],
		},
	);
}
