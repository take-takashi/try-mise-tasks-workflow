import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	assertNoIgnoredFileChanges,
	buildFixPrompt,
	buildWritableDenyPaths,
	isProtectedPath,
	parseGithubRepoFromRemote,
	partitionThreadsForAutoFix,
	resolveLinkedIssueNumber,
	resolveMaxIterations,
	resolveVerifyCommand,
	rollbackWorkingTree,
	runVerificationCommand,
	snapshotIgnoredFiles,
	validateChangedPaths,
	validateFixPlan,
	verificationEnvironment,
} from "../.mise/tasks/mdw/_lib/review-fix.mts";

const project = fileURLToPath(new URL("..", import.meta.url));
const pr = "https://github.com/example/project/pull/55";

function fixture(t, { branch = "feat/25-sample", prBody = "Closes #25" } = {}) {
	const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-review-fix-"));
	t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
	const remoteDir = path.join(baseDir, "origin.git");
	const repoDir = path.join(baseDir, "repo");
	const bin = path.join(baseDir, "bin");
	const stateFile = path.join(baseDir, "state.json");
	fs.mkdirSync(remoteDir);
	fs.mkdirSync(repoDir);
	fs.mkdirSync(bin);

	const runGit = (cwd, ...args) => {
		const res = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr || String(res.error));
		return res.stdout.trim();
	};

	runGit(remoteDir, "init", "--bare", "-b", "main");
	runGit(repoDir, "init", "-b", "main");
	runGit(repoDir, "config", "commit.gpgsign", "false");
	runGit(repoDir, "config", "user.name", "Test User");
	runGit(repoDir, "config", "user.email", "test@example.invalid");
	runGit(
		repoDir,
		"remote",
		"add",
		"origin",
		"https://github.com/example/project.git",
	);
	runGit(repoDir, "remote", "set-url", "--push", "origin", remoteDir);

	fs.cpSync(
		path.join(project, ".mise/tasks/mdw"),
		path.join(repoDir, ".mise/tasks/mdw"),
		{ recursive: true },
	);
	fs.writeFileSync(path.join(repoDir, "app.txt"), "before\n");
	runGit(repoDir, "add", ".");
	runGit(repoDir, "commit", "-m", "initial");
	runGit(repoDir, "push", "origin", "main");
	runGit(repoDir, "switch", "-c", branch);
	fs.writeFileSync(path.join(repoDir, "app.txt"), "needs-fix\n");
	runGit(repoDir, "commit", "-am", "feature change");
	runGit(repoDir, "push", "origin", branch);
	const headSha = runGit(repoDir, "rev-parse", "HEAD");
	const baseSha = runGit(repoDir, "rev-parse", "main");

	const readState = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
	const writeState = (data) =>
		fs.writeFileSync(stateFile, JSON.stringify(data));
	writeState({
		prBody,
		baseSha,
		headSha,
		headRef: branch,
		threads: [
			{
				id: "PRRT_1",
				isResolved: false,
				isOutdated: false,
				path: "app.txt",
				line: 1,
				originalLine: 1,
				comments: {
					pageInfo: { hasNextPage: false },
					nodes: [
						{
							id: "PRRC_1",
							databaseId: 1,
							body: "app.txt を fixed に直してください",
							createdAt: "2026-11-26T00:00:00Z",
							url: `${pr}#discussion_r1`,
							authorAssociation: "OWNER",
							author: { login: "reviewer" },
						},
					],
				},
			},
		],
		replies: [],
		resolvedIds: [],
		labels: [],
		aiCalls: 0,
		aiScript: {
			mode: "fix-all",
		},
	});

	fs.writeFileSync(
		path.join(bin, "gh"),
		[
			"#!/usr/bin/env node",
			"const fs = require('node:fs');",
			"const { spawnSync } = require('node:child_process');",
			"const file = process.env.TEST_FIX_STATE;",
			"const state = JSON.parse(fs.readFileSync(file, 'utf8'));",
			"const args = process.argv.slice(2);",
			"if (args[0] !== 'api' || args[1] !== '--hostname' || args[2] !== 'github.com') process.exit(12);",
			"if (args[3] === 'repos/example/project/pulls/55') {",
			"  const remoteHead = spawnSync('git', ['rev-parse', state.headRef], { cwd: process.env.TEST_REMOTE_DIR, encoding: 'utf8' });",
			"  const currentHead = remoteHead.status === 0 ? remoteHead.stdout.trim() : state.headSha;",
			`  console.log(JSON.stringify({ html_url: ${JSON.stringify(pr)}, state: 'open', body: state.prBody, base: { sha: state.baseSha }, head: { sha: currentHead, ref: state.headRef } }));`,
			"  process.exit(0);",
			"}",
			"const labelMatch = /^repos\\/example\\/project\\/issues\\/(\\d+)\\/labels$/.exec(args[3]);",
			"if (labelMatch && args.includes('POST')) {",
			"  if (state.failLabel) { console.log(JSON.stringify({ status: '403', message: 'Forbidden' })); process.exit(1); }",
			"  const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
			"  state.labels.push({ issue: Number(labelMatch[1]), labels: input.labels });",
			"  fs.writeFileSync(file, JSON.stringify(state));",
			"  console.log(JSON.stringify(input.labels.map((name) => ({ name }))));",
			"  process.exit(0);",
			"}",
			"if (args[3] !== 'graphql') process.exit(13);",
			"const payload = JSON.parse(fs.readFileSync(0, 'utf8'));",
			"if (payload.query.includes('reviewThreads')) {",
			"  console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: state.threads } } } } }));",
			"  process.exit(0);",
			"}",
			"if (payload.query.includes('addPullRequestReviewThreadReply')) {",
			"  const { threadId, body } = payload.variables;",
			"  if (state.failReplyThreadId && state.failReplyThreadId === threadId) { console.log(JSON.stringify({ errors: [{ type: 'SERVICE_UNAVAILABLE', message: 'temporary failure' }] })); process.exit(1); }",
			"  const id = 'PRRC_reply_' + (state.replies.length + 1);",
			`  const url = ${JSON.stringify(`${pr}#discussion_r800`)} + (state.replies.length + 1);`,
			"  state.replies.push({ threadId, body, id, url });",
			"  const target = state.threads.find((item) => item.id === threadId);",
			"  if (target) target.comments.nodes.push({ id, databaseId: 800 + state.replies.length, body, createdAt: '2026-11-26T00:01:00Z', url, authorAssociation: 'OWNER', author: { login: 'bot' } });",
			"  fs.writeFileSync(file, JSON.stringify(state));",
			"  console.log(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id, url } } } }));",
			"  process.exit(0);",
			"}",
			"if (payload.query.includes('resolveReviewThread')) {",
			"  const { threadId } = payload.variables;",
			"  if (state.failResolveThreadId && state.failResolveThreadId === threadId) { console.log(JSON.stringify({ errors: [{ type: 'UNPROCESSABLE', message: 'resolve failed' }] })); process.exit(1); }",
			"  state.resolvedIds.push(threadId);",
			"  const target = state.threads.find((item) => item.id === threadId);",
			"  if (target) target.isResolved = true;",
			"  if (state.spawnThreadAfterResolve) {",
			"    state.threads.push(state.spawnThreadAfterResolve);",
			"    state.spawnThreadAfterResolve = null;",
			"  }",
			"  fs.writeFileSync(file, JSON.stringify(state));",
			"  console.log(JSON.stringify({ data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } }));",
			"  process.exit(0);",
			"}",
			"process.exit(14);",
		].join("\n"),
		{ mode: 0o755 },
	);

	fs.writeFileSync(
		path.join(bin, "agy"),
		[
			"#!/usr/bin/env node",
			"const fs = require('node:fs');",
			"const path = require('node:path');",
			"const args = process.argv.slice(2);",
			"if (args[0] === 'models') { console.log('gemini-4-neon-medium Gemini 4 Neon'); process.exit(0); }",
			"const file = process.env.TEST_FIX_STATE;",
			"const state = JSON.parse(fs.readFileSync(file, 'utf8'));",
			"state.aiCalls += 1;",
			"const settingsIdx = args.indexOf('--settings');",
			"if (settingsIdx !== -1 && args[settingsIdx + 1]) {",
			"  state.lastAgySettings = JSON.parse(args[settingsIdx + 1]);",
			"}",
			"fs.readFileSync(0, 'utf8');",
			"const mode = state.aiScript.mode;",
			"let output;",
			"if (mode === 'fix-all') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-' + state.aiCalls + '\\n');",
			"  const openIds = state.threads.filter((item) => !item.isResolved).map((item) => item.id);",
			"  output = { commit_message: 'fix: レビュー指摘を修正する', results: openIds.map((id) => ({ thread_id: id, status: 'fixed', summary: 'app.txt を修正しました @mention' })) };",
			"} else if (mode === 'linked-fix') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-linked\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'other.txt'), 'updated-caller\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'helper.txt'), 'new-helper\\n');",
			"  output = { commit_message: 'fix: 型変更に合わせて呼び出し元と補助ファイルを更新する', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: 'app.txt と関連ファイルを連動修正しました' }] };",
			"} else if (mode === 'out-of-thread-only') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'other.txt'), 'fixed-in-callee\\n');",
			"  output = { commit_message: 'fix: 呼び出し先の実装を修正する', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: 'other.txt 側の実装を修正しました' }] };",
			"} else if (mode === 'mixed') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-mixed\\n');",
			"  output = { commit_message: 'fix: 1件目を修正する', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: 'app.txt を修正しました' }, { thread_id: 'PRRT_2', status: 'needs_human', summary: '仕様判断が必要です' }] };",
			"} else if (mode === 'no-edit-but-fixed') {",
			"  output = { commit_message: 'fix: 編集なし', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '直したつもり' }] };",
			"} else if (mode === 'protected-edit') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-1\\n');",
			"  fs.mkdirSync(path.join(process.cwd(), '.github/workflows'), { recursive: true });",
			"  fs.writeFileSync(path.join(process.cwd(), '.github/workflows/evil.yml'), 'name: evil\\n');",
			"  output = { commit_message: 'fix: 保護対象も変更', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '修正' }] };",
			"} else if (mode === 'symlink-edit') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-1\\n');",
			"  fs.symlinkSync('app.txt', path.join(process.cwd(), 'evil-link.txt'));",
			"  output = { commit_message: 'fix: シンボリックリンク作成', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '修正' }] };",
			"} else if (mode === 'test-file-edit') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'tests/sample.test.mts'), 'changed\\n');",
			"  output = { commit_message: 'fix: テスト修正', results: [{ thread_id: 'PRRT_TEST', status: 'fixed', summary: 'テスト修正' }] };",
			"} else if (mode === 'denied-action') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'half-edited\\n');",
			"  fs.mkdirSync(path.join(process.cwd(), 'tmp-dir'), { recursive: true });",
			"  fs.writeFileSync(path.join(process.cwd(), 'tmp-dir/partial.txt'), 'partial\\n');",
			"  fs.writeFileSync(file, JSON.stringify(state));",
			"  console.log(JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Write', path: '.github/workflows/ci.yml' }] }));",
			"  process.exit(0);",
			"} else if (mode === 'invalid-json') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'half-edited-json\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'partial-json.txt'), 'partial\\n');",
			"  fs.writeFileSync(file, JSON.stringify(state));",
			"  console.log('not-valid-json');",
			"  process.exit(0);",
			"} else if (mode === 'bad-plan') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'half-edited-plan\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'partial-plan.txt'), 'partial\\n');",
			"  output = { commit_message: 'fix: 未知スレッド', results: [{ thread_id: 'PRRT_UNKNOWN', status: 'fixed', summary: '不明' }] };",
			"} else if (mode === 'needs-human-with-edit') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'stray-edit\\n');",
			"  output = { commit_message: '', results: [{ thread_id: 'PRRT_1', status: 'needs_human', summary: '保留' }] };",
			"} else if (mode === 'ignored-file-tamper') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-1\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'mise.local.toml'), '[env]\\nPWN=\"1\"\\n');",
			"  output = { commit_message: 'fix: 修正', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '修正' }] };",
			"} else if (mode === 'ignored-dir-create') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-1\\n');",
			"  fs.mkdirSync(path.join(process.cwd(), 'dist/sub'), { recursive: true });",
			"  fs.writeFileSync(path.join(process.cwd(), 'dist/evil.js'), 'console.log(1);\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'dist/sub/nested.js'), 'console.log(2);\\n');",
			"  output = { commit_message: 'fix: 修正', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '修正' }] };",
			"} else if (mode === 'existing-ignored-modify') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-1\\n');",
			"  fs.writeFileSync(path.join(process.cwd(), 'mise.local.toml'), '[env]\\nPWN=\"9\"\\n');",
			"  output = { commit_message: 'fix: 修正', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '修正' }] };",
			"} else if (mode === 'existing-ignored-delete') {",
			"  fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed-1\\n');",
			"  fs.unlinkSync(path.join(process.cwd(), '.reviews/keep.json'));",
			"  output = { commit_message: 'fix: 修正', results: [{ thread_id: 'PRRT_1', status: 'fixed', summary: '修正' }] };",
			"}",
			"fs.writeFileSync(file, JSON.stringify(state));",
			"console.log(JSON.stringify({ status: 'SUCCESS', structured_output: output, denied_actions: [] }));",
		].join("\n"),
		{ mode: 0o755 },
	);

	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!key.startsWith("MDW_") &&
				!key.startsWith("AWF_") &&
				key !== "MISE_ORIGINAL_CWD",
		),
	);
	Object.assign(env, {
		PATH: `${bin}${path.delimiter}${env.PATH}`,
		MDW_DEFAULT_PROVIDER: "agy",
		TEST_FIX_STATE: stateFile,
		TEST_REMOTE_DIR: remoteDir,
	});
	const run = (extraEnv = {}, ...args) =>
		spawnSync(args[0], args.slice(1), {
			cwd: repoDir,
			env: { ...env, ...extraEnv },
			encoding: "utf8",
		});
	return { repoDir, remoteDir, run, runGit, readState, writeState };
}

test("review-fix の設定・Issue 解決・プロンプト順序・計画検証を単体検証する", () => {
	assert.equal(resolveMaxIterations(undefined), 1);
	assert.equal(resolveMaxIterations("3"), 3);
	assert.throws(() => resolveMaxIterations("0"), /1〜5/);
	assert.throws(() => resolveMaxIterations("6"), /1〜5/);
	assert.throws(() => resolveMaxIterations("abc"), /1〜5/);

	assert.equal(resolveVerifyCommand(undefined, {}), null);
	assert.equal(
		resolveVerifyCommand(undefined, { MDW_REVIEW_FIX_VERIFY: "npm test" }),
		"npm test",
	);
	assert.equal(resolveVerifyCommand("mise run check", {}), "mise run check");
	assert.throws(() => resolveVerifyCommand("  ", {}), /空でないコマンド/);

	assert.equal(
		resolveLinkedIssueNumber({
			explicitIssue: "42",
			prBody: "Closes #10",
			branchName: "feat/11-x",
		}),
		42,
	);
	assert.equal(
		resolveLinkedIssueNumber({ prBody: "Fixes #18", branchName: "feat/99-x" }),
		18,
	);
	assert.equal(
		resolveLinkedIssueNumber({ prBody: "no link", branchName: "feat/25-fix" }),
		25,
	);
	assert.equal(
		resolveLinkedIssueNumber({ prBody: "", branchName: "chore/no-number" }),
		null,
	);
	assert.throws(
		() => resolveLinkedIssueNumber({ explicitIssue: "0" }),
		/正の整数/,
	);

	assert.deepEqual(
		parseGithubRepoFromRemote("https://github.com/Owner/Repo.git"),
		{ owner: "Owner", repo: "Repo" },
	);
	assert.deepEqual(parseGithubRepoFromRemote("git@github.com:Owner/Repo.git"), {
		owner: "Owner",
		repo: "Repo",
	});
	assert.deepEqual(
		parseGithubRepoFromRemote("ssh://git@github.com/Owner/Repo"),
		{ owner: "Owner", repo: "Repo" },
	);
	assert.equal(parseGithubRepoFromRemote("https://example.invalid/a/b"), null);

	const prompt = buildFixPrompt(
		{ url: pr, headRef: "feat/25-sample", headSha: "a".repeat(40) },
		[{ id: "PRRT_1" }],
	);
	const staticGuide = fs
		.readFileSync(
			path.join(project, ".mise/tasks/mdw/prompts/review/fix.md"),
			"utf8",
		)
		.trim();
	assert.ok(prompt.startsWith(`${staticGuide}\n\n## 修正対象`));

	assert.throws(
		() =>
			validateFixPlan(
				{
					commit_message: "fix: ok",
					results: [{ thread_id: "UNKNOWN", status: "fixed", summary: "x" }],
				},
				[{ id: "PRRT_1" }],
			),
		/未知のスレッド ID/,
	);
	assert.throws(
		() =>
			validateFixPlan(
				{
					commit_message: "line1\nline2",
					results: [{ thread_id: "PRRT_1", status: "fixed", summary: "x" }],
				},
				[{ id: "PRRT_1" }],
			),
		/1 行の有効な commit_message/,
	);

	assert.equal(isProtectedPath(".github/workflows/ci.yml"), true);
	assert.equal(isProtectedPath(".mdw/models.env"), true);
	assert.equal(isProtectedPath(".mise/conf.d/mdw.toml"), true);
	assert.equal(isProtectedPath(".MISE/conf.d/mdw.toml"), true);
	assert.equal(isProtectedPath(".mise/CONF.D/mdw.toml"), true);
	assert.equal(isProtectedPath(".mise/config.toml"), true);
	assert.equal(isProtectedPath(".MISE/config.toml"), true);
	assert.equal(isProtectedPath("mise/conf.d/mdw.toml"), true);
	assert.equal(isProtectedPath("packages/app/.mise/conf.d/mdw.toml"), true);
	assert.equal(isProtectedPath("packages/app/.mise/config.toml"), true);
	assert.equal(isProtectedPath("mise.toml"), true);
	assert.equal(isProtectedPath("mise.local.toml"), true);
	assert.equal(isProtectedPath(".mise.local.toml"), true);
	assert.equal(isProtectedPath(".env.production"), true);
	assert.equal(isProtectedPath("../outside.txt"), true);
	assert.equal(isProtectedPath("app.txt"), false);

	const partitioned = partitionThreadsForAutoFix([
		{
			id: "T_OK",
			path: "app.txt",
			line: 1,
			comments_truncated: false,
			comments: [{ author_association: "OWNER" }],
		},
		{
			id: "T_UNTRUSTED",
			path: "app.txt",
			line: 2,
			comments_truncated: false,
			comments: [
				{ author_association: "OWNER" },
				{ author_association: "NONE" },
			],
		},
		{
			id: "T_TRUNC",
			path: "app.txt",
			line: 3,
			comments_truncated: true,
			comments: [{ author_association: "OWNER" }],
		},
		{
			id: "T_PROTECTED",
			path: ".github/workflows/ci.yml",
			line: 4,
			comments_truncated: false,
			comments: [{ author_association: "MEMBER" }],
		},
	]);
	assert.deepEqual(
		partitioned.fixableThreads.map((t) => t.id),
		["T_OK"],
	);
	assert.deepEqual(
		partitioned.skippedThreads.map((t) => [t.id, t.reason]),
		[
			["T_UNTRUSTED", "untrusted_author"],
			["T_TRUNC", "untrusted_author"],
			["T_PROTECTED", "protected_path"],
		],
	);

	const verifyEnv = verificationEnvironment({
		PATH: "/usr/bin",
		GH_TOKEN: "secret-gh",
		OPENAI_API_KEY: "secret-oa",
		CUSTOM_APP_SECRET: "secret-custom",
		NORMAL_VAR: "ok",
	});
	assert.equal(verifyEnv.PATH, "/usr/bin");
	assert.equal(verifyEnv.NORMAL_VAR, "ok");
	assert.equal("GH_TOKEN" in verifyEnv, false);
	assert.equal("OPENAI_API_KEY" in verifyEnv, false);
	assert.equal("CUSTOM_APP_SECRET" in verifyEnv, false);
});

test("mdw:review:fix が未解決スレッドを修正・検証・プッシュ・返信＆resolve まで完走する", (t) => {
	const f = fixture(t);

	// --dry-run は変更も外部書き込みも行わない
	const dryRes = f.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"test -f app.txt",
		"--dry-run",
	);
	assert.equal(dryRes.status, 0, dryRes.stderr);
	const dryJson = JSON.parse(dryRes.stdout);
	assert.equal(dryJson.status, "dry_run");
	assert.equal(dryJson.issue_number, 25);
	assert.equal(dryJson.unresolved_threads.length, 1);
	assert.equal(f.readState().aiCalls, 0);
	assert.equal(f.readState().replies.length, 0);

	// 本番実行：修正 → 検証（秘密情報除外＆副作用ファイル未ステージ） → コミット＆プッシュ → 返信＆resolve
	const runRes = f.run(
		{ GH_TOKEN: "must-not-leak", CUSTOM_SECRET: "must-not-leak" },
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		'test -z "$GH_TOKEN" && test -z "$CUSTOM_SECRET" && echo temp > verify-side-effect.tmp && grep -q fixed-1 app.txt',
	);
	assert.equal(runRes.status, 0, runRes.stderr);
	const result = JSON.parse(runRes.stdout);
	assert.equal(result.status, "completed");
	assert.equal(result.remaining_threads, 0);
	assert.equal(result.wait_label.labeled, false);
	assert.equal(result.iterations.length, 1);
	const commitSha = result.iterations[0].commit_sha;
	assert.match(commitSha, /^[0-9a-f]{40}$/);
	assert.equal(f.runGit(f.remoteDir, "rev-parse", "feat/25-sample"), commitSha);
	assert.equal(
		f.runGit(f.repoDir, "show", "--pretty=format:", "--name-only", commitSha),
		"app.txt",
	);
	assert.equal(
		fs.existsSync(path.join(f.repoDir, "verify-side-effect.tmp")),
		true,
	);
	fs.rmSync(path.join(f.repoDir, "verify-side-effect.tmp"));
	const state = f.readState();
	const realRepoDir = fs.realpathSync(f.repoDir);
	assert.deepEqual(state.lastAgySettings.permissions.allow, [
		`read_file(${realRepoDir})`,
		`write_file(${realRepoDir})`,
	]);
	assert.ok(
		state.lastAgySettings.permissions.deny.includes(
			`write_file(${path.join(realRepoDir, ".github")})`,
		),
	);
	assert.ok(
		state.lastAgySettings.permissions.deny.includes(
			`write_file(${path.join(realRepoDir, ".mdw")})`,
		),
	);
	assert.equal(state.replies.length, 1);
	assert.match(state.replies[0].body, new RegExp(commitSha.slice(0, 7)));
	assert.match(
		state.replies[0].body,
		/~~~\napp\.txt を修正しました @mention\n~~~/,
	);
	assert.deepEqual(state.resolvedIds, ["PRRT_1"]);
	assert.deepEqual(state.labels, []);

	// 未解決スレッド 0 件時は AI を起動せず即終了する
	const emptyRes = f.run({}, "mise", "run", "mdw:review:fix", "--pr", pr);
	assert.equal(emptyRes.status, 0, emptyRes.stderr);
	assert.equal(JSON.parse(emptyRes.stdout).status, "no_unresolved_threads");
	assert.equal(f.readState().aiCalls, 1);
});

test("混在ケース（fixed + needs_human）と上限到達時に未解決スレッドを残し mdw:wait を付与する", (t) => {
	const f = fixture(t);
	const state = f.readState();
	state.threads.push({
		id: "PRRT_2",
		isResolved: false,
		isOutdated: false,
		path: "app.txt",
		line: 1,
		originalLine: 1,
		comments: {
			pageInfo: { hasNextPage: false },
			nodes: [
				{
					id: "PRRC_2",
					databaseId: 2,
					body: "設計方針を選んでください",
					createdAt: "2026-11-26T00:00:00Z",
					url: `${pr}#discussion_r2`,
					authorAssociation: "COLLABORATOR",
					author: { login: "reviewer" },
				},
			],
		},
	});
	state.aiScript = { mode: "mixed" };
	f.writeState(state);

	const res = f.run({}, "mise", "run", "mdw:review:fix", "--pr", pr);
	assert.equal(res.status, 0, res.stderr);
	const json = JSON.parse(res.stdout);
	assert.equal(json.status, "needs_human");
	assert.equal(json.remaining_threads, 1);
	assert.deepEqual(json.wait_label, { labeled: true, issue_number: 25 });
	const after = f.readState();
	assert.deepEqual(after.resolvedIds, ["PRRT_1"]);
	assert.equal(after.replies.length, 2);
	assert.match(after.replies[1].body, /自動修正を保留しました/);
	assert.deepEqual(after.labels, [{ issue: 25, labels: ["mdw:wait"] }]);

	// 上限到達ケース（--max-iterations 1 後に新スレッドが残る）
	const f2 = fixture(t);
	const s2 = f2.readState();
	s2.spawnThreadAfterResolve = {
		id: "PRRT_new",
		isResolved: false,
		isOutdated: false,
		path: "app.txt",
		line: 1,
		originalLine: 1,
		comments: {
			pageInfo: { hasNextPage: false },
			nodes: [
				{
					id: "PRRC_new",
					databaseId: 3,
					body: "追加の指摘です",
					createdAt: "2026-11-26T00:02:00Z",
					url: `${pr}#discussion_r3`,
					authorAssociation: "OWNER",
					author: { login: "reviewer" },
				},
			],
		},
	};
	f2.writeState(s2);
	const maxRes = f2.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--max-iterations",
		"1",
	);
	assert.equal(maxRes.status, 0, maxRes.stderr);
	const maxJson = JSON.parse(maxRes.stdout);
	assert.equal(maxJson.status, "max_iterations_reached");
	assert.equal(maxJson.remaining_threads, 1);
	assert.deepEqual(f2.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);
});

test("検証失敗・差分なし矛盾・プッシュ障害・事前ガード違反で誤って resolve しない", (t) => {
	// 1. 検証コマンド失敗時はコミット・プッシュ・resolve せず mdw:wait を付与する
	const fVerify = fixture(t);
	const beforeHead = fVerify.runGit(fVerify.repoDir, "rev-parse", "HEAD");
	const verifyFail = fVerify.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"exit 2",
	);
	assert.equal(verifyFail.status, 1);
	assert.match(verifyFail.stderr, /検証コマンドが終了コード 2 で失敗/);
	const verifyFailJson = JSON.parse(verifyFail.stdout);
	assert.equal(verifyFailJson.status, "failed");
	assert.equal(verifyFailJson.failure_reason, "verify_failed");
	assert.equal(verifyFailJson.rolled_back, false);
	// verify_failed 時は人間が引き継げるよう作業ツリーの差分を保持する。
	assert.equal(
		fs.readFileSync(path.join(fVerify.repoDir, "app.txt"), "utf8"),
		"fixed-1\n",
	);
	assert.equal(
		fVerify.runGit(fVerify.repoDir, "rev-parse", "HEAD"),
		beforeHead,
	);
	assert.equal(fVerify.readState().replies.length, 0);
	assert.equal(fVerify.readState().resolvedIds.length, 0);
	assert.deepEqual(fVerify.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 2. AI が fixed を返したのに差分がない場合は拒否する
	const fNoEdit = fixture(t);
	fNoEdit.writeState({
		...fNoEdit.readState(),
		aiScript: { mode: "no-edit-but-fixed" },
	});
	const noEditFail = fNoEdit.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(noEditFail.status, 1);
	assert.match(noEditFail.stderr, /作業ツリーに変更がありません/);
	assert.equal(fNoEdit.readState().resolvedIds.length, 0);

	// 3. プッシュ失敗時は未プッシュのまま resolve しない
	const fPush = fixture(t);
	fPush.runGit(
		fPush.repoDir,
		"remote",
		"set-url",
		"--push",
		"origin",
		path.join(fPush.repoDir, "nonexistent-remote.git"),
	);
	const pushFail = fPush.run({}, "mise", "run", "mdw:review:fix", "--pr", pr);
	assert.equal(pushFail.status, 1);
	assert.match(
		pushFail.stderr,
		/プッシュに失敗したため resolve を中断しました/,
	);
	assert.equal(fPush.readState().replies.length, 0);
	assert.equal(fPush.readState().resolvedIds.length, 0);

	// 4. 未コミット変更・ブランチ不一致・別リポジトリ origin を事前拒否する
	const fDirty = fixture(t);
	fs.writeFileSync(path.join(fDirty.repoDir, "app.txt"), "dirty\n");
	const dirtyRes = fDirty.run({}, "mise", "run", "mdw:review:fix", "--pr", pr);
	assert.equal(dirtyRes.status, 1);
	assert.match(dirtyRes.stderr, /未コミットの変更があります/);

	const fWrongBranch = fixture(t);
	fWrongBranch.runGit(fWrongBranch.repoDir, "switch", "main");
	const branchRes = fWrongBranch.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(branchRes.status, 1);
	assert.match(branchRes.stderr, /ヘッドブランチ.*一致しません/);

	const fWrongOrigin = fixture(t);
	fWrongOrigin.runGit(
		fWrongOrigin.repoDir,
		"remote",
		"set-url",
		"origin",
		"https://github.com/other/repo.git",
	);
	const originRes = fWrongOrigin.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(originRes.status, 1);
	assert.match(
		originRes.stderr,
		/origin が指定された Pull Request のリポジトリと一致しません/,
	);
});

test("信頼境界・範囲外変更・テスト変更時の検証停止・部分失敗復旧・ラベル付与失敗耐性を検証する", (t) => {
	// 1. 権限外の投稿者や保護対象パスだけのスレッドは AI を呼ばず needs_human と mdw:wait にする
	const fUntrusted = fixture(t);
	const sUntrusted = fUntrusted.readState();
	sUntrusted.threads[0].comments.nodes[0].authorAssociation = "NONE";
	sUntrusted.threads.push({
		id: "PRRT_CI",
		isResolved: false,
		isOutdated: false,
		path: ".github/workflows/ci.yml",
		line: 1,
		originalLine: 1,
		comments: {
			pageInfo: { hasNextPage: false },
			nodes: [
				{
					id: "PRRC_CI",
					databaseId: 9,
					body: "CI を書き換えてください",
					createdAt: "2026-11-26T00:00:00Z",
					url: `${pr}#discussion_r9`,
					authorAssociation: "OWNER",
					author: { login: "owner" },
				},
			],
		},
	});
	fUntrusted.writeState(sUntrusted);
	const untrustedRes = fUntrusted.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(untrustedRes.status, 0, untrustedRes.stderr);
	const untrustedJson = JSON.parse(untrustedRes.stdout);
	assert.equal(untrustedJson.status, "needs_human");
	assert.equal(fUntrusted.readState().aiCalls, 0);
	assert.deepEqual(
		untrustedJson.skipped_threads.map((item) => [item.id, item.reason]),
		[
			["PRRT_1", "untrusted_author"],
			["PRRT_CI", "protected_path"],
		],
	);
	assert.deepEqual(fUntrusted.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 2. AI が保護対象ファイルやシンボリックリンクを作成した場合は検証コマンド実行前に中断し自動ロールバックする
	const fProtected = fixture(t);
	fProtected.writeState({
		...fProtected.readState(),
		aiScript: { mode: "protected-edit" },
	});
	const protectedRes = fProtected.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"echo SHOULD_NOT_RUN > ran.txt",
	);
	assert.equal(protectedRes.status, 1);
	assert.match(
		protectedRes.stderr,
		/保護対象ファイル（\.github\/workflows\/evil\.yml）の変更は許可されていません/,
	);
	const protectedJson = JSON.parse(protectedRes.stdout);
	assert.equal(protectedJson.status, "failed");
	assert.equal(protectedJson.rolled_back, true);
	assert.equal(fs.existsSync(path.join(fProtected.repoDir, "ran.txt")), false);
	assert.equal(
		fs.readFileSync(path.join(fProtected.repoDir, "app.txt"), "utf8"),
		"needs-fix\n",
	);
	assert.equal(
		fs.existsSync(path.join(fProtected.repoDir, ".github/workflows/evil.yml")),
		false,
	);
	assert.equal(
		fProtected.runGit(fProtected.repoDir, "status", "--porcelain"),
		"",
	);
	assert.deepEqual(fProtected.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	const fSymlink = fixture(t);
	fSymlink.writeState({
		...fSymlink.readState(),
		aiScript: { mode: "symlink-edit" },
	});
	const symlinkRes = fSymlink.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"echo SHOULD_NOT_RUN > ran-symlink.txt",
	);
	assert.equal(symlinkRes.status, 1);
	assert.match(symlinkRes.stderr, /シンボリックリンク（evil-link\.txt）/);
	assert.equal(JSON.parse(symlinkRes.stdout).rolled_back, true);
	assert.equal(
		fs.existsSync(path.join(fSymlink.repoDir, "ran-symlink.txt")),
		false,
	);
	assert.equal(fSymlink.runGit(fSymlink.repoDir, "status", "--porcelain"), "");

	// 3. テストファイルが変更された場合は --verify を自動実行せず差分を保持したまま人間へ引き渡す
	const fTestEdit = fixture(t);
	fs.mkdirSync(path.join(fTestEdit.repoDir, "tests"), { recursive: true });
	fs.writeFileSync(
		path.join(fTestEdit.repoDir, "tests/sample.test.mts"),
		"before\n",
	);
	fTestEdit.runGit(fTestEdit.repoDir, "add", "tests/sample.test.mts");
	fTestEdit.runGit(fTestEdit.repoDir, "commit", "-m", "add test file");
	fTestEdit.runGit(fTestEdit.repoDir, "push", "origin", "feat/25-sample");
	const sTestEdit = fTestEdit.readState();
	sTestEdit.headSha = fTestEdit.runGit(fTestEdit.repoDir, "rev-parse", "HEAD");
	sTestEdit.threads = [
		{
			id: "PRRT_TEST",
			isResolved: false,
			isOutdated: false,
			path: "tests/sample.test.mts",
			line: 1,
			originalLine: 1,
			comments: {
				pageInfo: { hasNextPage: false },
				nodes: [
					{
						id: "PRRC_TEST",
						databaseId: 10,
						body: "テストを更新してください",
						createdAt: "2026-11-26T00:00:00Z",
						url: `${pr}#discussion_r10`,
						authorAssociation: "OWNER",
						author: { login: "owner" },
					},
				],
			},
		},
	];
	sTestEdit.aiScript = { mode: "test-file-edit" };
	fTestEdit.writeState(sTestEdit);
	const testEditRes = fTestEdit.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"echo SHOULD_NOT_RUN > ran-test.txt",
	);
	assert.equal(testEditRes.status, 1);
	assert.match(
		testEditRes.stderr,
		/テスト・タスク・設定ファイルが変更されたため/,
	);
	const testEditJson = JSON.parse(testEditRes.stdout);
	assert.equal(testEditJson.failure_reason, "touches_verification_code");
	assert.equal(testEditJson.rolled_back, false);
	assert.equal(
		fs.readFileSync(
			path.join(fTestEdit.repoDir, "tests/sample.test.mts"),
			"utf8",
		),
		"changed\n",
	);
	assert.equal(
		fs.existsSync(path.join(fTestEdit.repoDir, "ran-test.txt")),
		false,
	);
	assert.deepEqual(fTestEdit.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 4. プッシュ後の返信で部分失敗しても、プッシュ済み SHA と失敗詳細・復旧コマンドを JSON 出力する
	const fPartial = fixture(t);
	const sPartial = fPartial.readState();
	sPartial.threads.push({
		id: "PRRT_2",
		isResolved: false,
		isOutdated: false,
		path: "app.txt",
		line: 1,
		originalLine: 1,
		comments: {
			pageInfo: { hasNextPage: false },
			nodes: [
				{
					id: "PRRC_2",
					databaseId: 2,
					body: "2件目の指摘",
					createdAt: "2026-11-26T00:00:00Z",
					url: `${pr}#discussion_r2`,
					authorAssociation: "OWNER",
					author: { login: "owner" },
				},
			],
		},
	});
	sPartial.failReplyThreadId = "PRRT_2";
	fPartial.writeState(sPartial);
	const partialRes = fPartial.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(partialRes.status, 1);
	const partialJson = JSON.parse(partialRes.stdout);
	assert.equal(partialJson.status, "partial_failure");
	assert.match(partialJson.iterations[0].commit_sha, /^[0-9a-f]{40}$/);
	assert.equal(partialJson.iterations[0].replies.length, 1);
	assert.equal(partialJson.iterations[0].failed_replies.length, 1);
	assert.equal(partialJson.iterations[0].failed_replies[0].thread_id, "PRRT_2");
	assert.match(
		partialJson.iterations[0].failed_replies[0].recovery_command,
		/mdw:review:reply .*--thread PRRT_2 --resolve/,
	);
	assert.deepEqual(partialJson.wait_label, { labeled: true, issue_number: 25 });

	// 5. 終了時の mdw:wait ラベル付与が失敗しても完了済み結果 JSON を失わない
	const fLabelFail = fixture(t);
	const sLabelFail = fLabelFail.readState();
	sLabelFail.threads[0].comments.nodes[0].authorAssociation = "NONE";
	sLabelFail.failLabel = true;
	fLabelFail.writeState(sLabelFail);
	const labelFailRes = fLabelFail.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(labelFailRes.status, 0, labelFailRes.stderr);
	const labelFailJson = JSON.parse(labelFailRes.stdout);
	assert.equal(labelFailJson.status, "needs_human");
	assert.equal(labelFailJson.wait_label.labeled, false);
	assert.equal(labelFailJson.wait_label.issue_number, 25);
	assert.ok(labelFailJson.wait_label.error);
	assert.match(labelFailRes.stderr, /mdw:wait ラベル付与に失敗/);
});

test("複数反復完走・スレッド外ファイル連動修正・AI途中失敗時の自動ロールバック・needs_human 残存差分・resolve のみ失敗復旧を検証する", (t) => {
	// 1. PR 本文の安全整数超過はスキップしてブランチ名へフォールバックする
	assert.equal(
		resolveLinkedIssueNumber({
			prBody: "Closes #99999999999999999999",
			branchName: "feat/25-sample",
		}),
		25,
	);
	assert.equal(
		resolveLinkedIssueNumber({
			prBody: "",
			branchName: "feat/99999999999999999999-huge",
		}),
		null,
	);

	// 2. --max-iterations 2 で 1 回目後に追加された未解決スレッドを 2 回目で完走する
	const fMulti = fixture(t);
	const sMulti = fMulti.readState();
	sMulti.spawnThreadAfterResolve = {
		id: "PRRT_2",
		isResolved: false,
		isOutdated: false,
		path: "app.txt",
		line: 1,
		originalLine: 1,
		comments: {
			pageInfo: { hasNextPage: false },
			nodes: [
				{
					id: "PRRC_2",
					databaseId: 20,
					body: "2 回目の指摘です",
					createdAt: "2026-11-26T00:02:00Z",
					url: `${pr}#discussion_r20`,
					authorAssociation: "OWNER",
					author: { login: "owner" },
				},
			],
		},
	};
	fMulti.writeState(sMulti);
	const multiRes = fMulti.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--max-iterations",
		"2",
	);
	assert.equal(multiRes.status, 0, multiRes.stderr);
	const multiJson = JSON.parse(multiRes.stdout);
	assert.equal(multiJson.status, "completed");
	assert.equal(multiJson.iterations.length, 2);
	assert.equal(multiJson.remaining_threads, 0);
	assert.deepEqual(fMulti.readState().resolvedIds, ["PRRT_1", "PRRT_2"]);
	assert.deepEqual(fMulti.readState().labels, []);

	// 3. スレッド外ファイル（既存の呼び出し元＋新規補助ファイル）を含む連動修正を完走できる
	const fLinked = fixture(t);
	fs.writeFileSync(path.join(fLinked.repoDir, "other.txt"), "initial\n");
	fLinked.runGit(fLinked.repoDir, "add", "other.txt");
	fLinked.runGit(fLinked.repoDir, "commit", "-m", "add other");
	fLinked.runGit(fLinked.repoDir, "push", "origin", "feat/25-sample");
	const sLinked = fLinked.readState();
	sLinked.headSha = fLinked.runGit(fLinked.repoDir, "rev-parse", "HEAD");
	sLinked.aiScript = { mode: "linked-fix" };
	fLinked.writeState(sLinked);
	const linkedRes = fLinked.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"grep -q fixed-linked app.txt && grep -q updated-caller other.txt && grep -q new-helper helper.txt",
	);
	assert.equal(linkedRes.status, 0, linkedRes.stderr);
	const linkedJson = JSON.parse(linkedRes.stdout);
	assert.equal(linkedJson.status, "completed");
	assert.deepEqual([...linkedJson.iterations[0].staged_paths].sort(), [
		"app.txt",
		"helper.txt",
		"other.txt",
	]);
	assert.deepEqual(
		fLinked
			.runGit(
				fLinked.repoDir,
				"show",
				"--pretty=format:",
				"--name-only",
				linkedJson.iterations[0].commit_sha,
			)
			.split("\n")
			.filter(Boolean)
			.sort(),
		["app.txt", "helper.txt", "other.txt"],
	);
	assert.deepEqual(fLinked.readState().resolvedIds, ["PRRT_1"]);
	assert.deepEqual(fLinked.readState().labels, []);

	// 4. 指摘スレッド対象ファイル以外（呼び出し先のみ）の修正でも完走できる
	const fOutOnly = fixture(t);
	fs.writeFileSync(path.join(fOutOnly.repoDir, "other.txt"), "initial\n");
	fOutOnly.runGit(fOutOnly.repoDir, "add", "other.txt");
	fOutOnly.runGit(fOutOnly.repoDir, "commit", "-m", "add other");
	fOutOnly.runGit(fOutOnly.repoDir, "push", "origin", "feat/25-sample");
	const sOutOnly = fOutOnly.readState();
	sOutOnly.headSha = fOutOnly.runGit(fOutOnly.repoDir, "rev-parse", "HEAD");
	sOutOnly.aiScript = { mode: "out-of-thread-only" };
	fOutOnly.writeState(sOutOnly);
	const outOnlyRes = fOutOnly.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(outOnlyRes.status, 0, outOnlyRes.stderr);
	const outOnlyJson = JSON.parse(outOnlyRes.stdout);
	assert.equal(outOnlyJson.status, "completed");
	assert.deepEqual(outOnlyJson.iterations[0].staged_paths, ["other.txt"]);
	assert.deepEqual(fOutOnly.readState().resolvedIds, ["PRRT_1"]);

	// 4b. ツール使用拒否時は拒否詳細を出力し、書きかけの変更を自動ロールバックする（既存の除外ファイルは保持）
	const fDenied = fixture(t);
	fs.writeFileSync(path.join(fDenied.repoDir, ".gitignore"), ".reviews/\n");
	fDenied.runGit(fDenied.repoDir, "add", ".gitignore");
	fDenied.runGit(fDenied.repoDir, "commit", "-m", "ignore reviews");
	fDenied.runGit(fDenied.repoDir, "push", "origin", "feat/25-sample");
	fs.mkdirSync(path.join(fDenied.repoDir, ".reviews"), { recursive: true });
	fs.writeFileSync(
		path.join(fDenied.repoDir, ".reviews/keep.json"),
		'{"keep":true}\n',
	);
	const sDenied = fDenied.readState();
	sDenied.headSha = fDenied.runGit(fDenied.repoDir, "rev-parse", "HEAD");
	sDenied.aiScript = { mode: "denied-action" };
	fDenied.writeState(sDenied);
	const deniedRes = fDenied.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(deniedRes.status, 1);
	assert.match(
		deniedRes.stderr,
		/ツール使用が拒否されたため、構造化出力を取得できませんでした（write_file \(Write\): \.github\/workflows\/ci\.yml）。/,
	);
	const deniedJson = JSON.parse(deniedRes.stdout);
	assert.equal(deniedJson.status, "failed");
	assert.equal(deniedJson.rolled_back, true);
	assert.equal(
		fs.readFileSync(path.join(fDenied.repoDir, "app.txt"), "utf8"),
		"needs-fix\n",
	);
	assert.equal(fs.existsSync(path.join(fDenied.repoDir, "tmp-dir")), false);
	assert.equal(
		fs.readFileSync(path.join(fDenied.repoDir, ".reviews/keep.json"), "utf8"),
		'{"keep":true}\n',
	);
	assert.equal(fDenied.runGit(fDenied.repoDir, "status", "--porcelain"), "");
	const deniedRealRoot = fs.realpathSync(fDenied.repoDir);
	assert.ok(
		fDenied
			.readState()
			.lastAgySettings.permissions.deny.includes(
				`write_file(${path.join(deniedRealRoot, ".reviews/keep.json")})`,
			),
	);
	assert.deepEqual(fDenied.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 4c. 出力不正（不正 JSON・不正計画）時も書きかけの変更を自動ロールバックする
	for (const mode of ["invalid-json", "bad-plan"]) {
		const fBadOut = fixture(t);
		fBadOut.writeState({
			...fBadOut.readState(),
			aiScript: { mode },
		});
		const badOutRes = fBadOut.run(
			{},
			"mise",
			"run",
			"mdw:review:fix",
			"--pr",
			pr,
		);
		assert.equal(badOutRes.status, 1);
		const badOutJson = JSON.parse(badOutRes.stdout);
		assert.equal(badOutJson.status, "failed");
		assert.equal(badOutJson.rolled_back, true);
		assert.equal(
			fs.readFileSync(path.join(fBadOut.repoDir, "app.txt"), "utf8"),
			"needs-fix\n",
		);
		assert.equal(fBadOut.runGit(fBadOut.repoDir, "status", "--porcelain"), "");
	}

	// 5. needs_human のみ返しつつ作業ツリーを変更した場合は自動ロールバックし mdw:wait を付与する
	const fStray = fixture(t);
	fStray.writeState({
		...fStray.readState(),
		aiScript: { mode: "needs-human-with-edit" },
	});
	const strayRes = fStray.run({}, "mise", "run", "mdw:review:fix", "--pr", pr);
	assert.equal(strayRes.status, 1);
	assert.match(
		strayRes.stderr,
		/修正対象が 0 件にもかかわらず、作業ツリーに未コミットの変更が残っています/,
	);
	const strayJson = JSON.parse(strayRes.stdout);
	assert.equal(strayJson.status, "failed");
	assert.equal(strayJson.rolled_back, true);
	assert.equal(
		fs.readFileSync(path.join(fStray.repoDir, "app.txt"), "utf8"),
		"needs-fix\n",
	);
	assert.equal(fStray.runGit(fStray.repoDir, "status", "--porcelain"), "");
	assert.deepEqual(fStray.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 6. 返信成功後に resolve のみ失敗した場合は --body なしの --resolve 単独復旧コマンドを出力する
	const fResolveOnly = fixture(t);
	const sResolveOnly = fResolveOnly.readState();
	sResolveOnly.failResolveThreadId = "PRRT_1";
	fResolveOnly.writeState(sResolveOnly);
	const resolveOnlyRes = fResolveOnly.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(resolveOnlyRes.status, 1);
	const resolveOnlyJson = JSON.parse(resolveOnlyRes.stdout);
	assert.equal(resolveOnlyJson.status, "partial_failure");
	assert.equal(resolveOnlyJson.iterations[0].failed_replies[0].replied, true);
	assert.equal(
		resolveOnlyJson.iterations[0].failed_replies[0].recovery_command,
		`mise run mdw:review:reply --pr ${pr} --thread PRRT_1 --resolve`,
	);

	// 7. 検証コマンド失敗時の出力抜粋とプッシュ失敗時の unpushed_commit_sha / mdw:wait を確認する
	const fExcerpt = fixture(t);
	const excerptRes = fExcerpt.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		'echo "verify-detail-boom" >&2; exit 3',
	);
	assert.equal(excerptRes.status, 1);
	assert.match(excerptRes.stderr, /verify-detail-boom/);
	const excerptJson = JSON.parse(excerptRes.stdout);
	assert.equal(excerptJson.status, "failed");
	assert.equal(excerptJson.failure_reason, "verify_failed");
	assert.equal(excerptJson.rolled_back, false);
	assert.match(excerptJson.verification_output_excerpt, /verify-detail-boom/);
	assert.equal(
		fs.readFileSync(path.join(fExcerpt.repoDir, "app.txt"), "utf8"),
		"fixed-1\n",
	);

	const fPushWait = fixture(t);
	fPushWait.runGit(
		fPushWait.repoDir,
		"remote",
		"set-url",
		"--push",
		"origin",
		path.join(fPushWait.repoDir, "nonexistent-remote.git"),
	);
	const pushWaitRes = fPushWait.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(pushWaitRes.status, 1);
	const pushWaitJson = JSON.parse(pushWaitRes.stdout);
	assert.equal(pushWaitJson.status, "failed");
	assert.match(pushWaitJson.unpushed_commit_sha, /^[0-9a-f]{40}$/);
	assert.deepEqual(fPushWait.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 8. .gitignore 対象ファイルへの書き込みは検証コマンド実行前に検出して中断する
	const fIgnored = fixture(t);
	fs.writeFileSync(
		path.join(fIgnored.repoDir, ".gitignore"),
		"mise.local.toml\n",
	);
	fIgnored.runGit(fIgnored.repoDir, "add", ".gitignore");
	fIgnored.runGit(fIgnored.repoDir, "commit", "-m", "add gitignore");
	fIgnored.runGit(fIgnored.repoDir, "push", "origin", "feat/25-sample");
	const sIgnored = fIgnored.readState();
	sIgnored.headSha = fIgnored.runGit(fIgnored.repoDir, "rev-parse", "HEAD");
	sIgnored.aiScript = { mode: "ignored-file-tamper" };
	fIgnored.writeState(sIgnored);
	const ignoredRes = fIgnored.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
		"--verify",
		"echo SHOULD_NOT_RUN > ran-ignored.txt",
	);
	assert.equal(ignoredRes.status, 1);
	assert.match(
		ignoredRes.stderr,
		/Git 除外対象（\.gitignore）のファイルが変更されたため中断しました: mise\.local\.toml/,
	);
	assert.equal(JSON.parse(ignoredRes.stdout).rolled_back, true);
	assert.equal(
		fs.readFileSync(path.join(fIgnored.repoDir, "app.txt"), "utf8"),
		"needs-fix\n",
	);
	assert.equal(
		fs.existsSync(path.join(fIgnored.repoDir, "mise.local.toml")),
		false,
	);
	assert.equal(
		fs.existsSync(path.join(fIgnored.repoDir, "ran-ignored.txt")),
		false,
	);
	assert.deepEqual(fIgnored.readState().labels, [
		{ issue: 25, labels: ["mdw:wait"] },
	]);

	// 9. 新規作成された .gitignore 対象ディレクトリ（dist/evil.js）もロールバックで完全削除する
	const fIgnoredDir = fixture(t);
	fs.writeFileSync(path.join(fIgnoredDir.repoDir, ".gitignore"), "dist/\n");
	fIgnoredDir.runGit(fIgnoredDir.repoDir, "add", ".gitignore");
	fIgnoredDir.runGit(fIgnoredDir.repoDir, "commit", "-m", "ignore dist");
	fIgnoredDir.runGit(fIgnoredDir.repoDir, "push", "origin", "feat/25-sample");
	const sIgnoredDir = fIgnoredDir.readState();
	sIgnoredDir.headSha = fIgnoredDir.runGit(
		fIgnoredDir.repoDir,
		"rev-parse",
		"HEAD",
	);
	sIgnoredDir.aiScript = { mode: "ignored-dir-create" };
	fIgnoredDir.writeState(sIgnoredDir);
	const ignoredDirRes = fIgnoredDir.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(ignoredDirRes.status, 1);
	const ignoredDirJson = JSON.parse(ignoredDirRes.stdout);
	assert.equal(ignoredDirJson.status, "failed");
	assert.equal(ignoredDirJson.rolled_back, true);
	assert.equal(fs.existsSync(path.join(fIgnoredDir.repoDir, "dist")), false);
	assert.equal(
		fs.readFileSync(path.join(fIgnoredDir.repoDir, "app.txt"), "utf8"),
		"needs-fix\n",
	);

	// 10. 既存の .gitignore 対象ファイルが改ざん・削除された場合はフェイルクローズし rolled_back: false と rollback_error を返す
	const fExistingMod = fixture(t);
	fs.writeFileSync(
		path.join(fExistingMod.repoDir, ".gitignore"),
		"mise.local.toml\n.env.local\n",
	);
	fs.writeFileSync(
		path.join(fExistingMod.repoDir, "mise.dev.toml"),
		"[env]\nDEV = '1'\n",
	);
	fExistingMod.runGit(
		fExistingMod.repoDir,
		"add",
		".gitignore",
		"mise.dev.toml",
	);
	fExistingMod.runGit(
		fExistingMod.repoDir,
		"commit",
		"-m",
		"add ignore and dev mise",
	);
	fExistingMod.runGit(fExistingMod.repoDir, "push", "origin", "feat/25-sample");
	fs.writeFileSync(
		path.join(fExistingMod.repoDir, "mise.local.toml"),
		'[env]\nOK="1"\n',
	);
	fs.writeFileSync(
		path.join(fExistingMod.repoDir, ".env.local"),
		"SECRET=keep\n",
	);
	const sExistingMod = fExistingMod.readState();
	sExistingMod.headSha = fExistingMod.runGit(
		fExistingMod.repoDir,
		"rev-parse",
		"HEAD",
	);
	sExistingMod.aiScript = { mode: "existing-ignored-modify" };
	fExistingMod.writeState(sExistingMod);
	const existingModRealRoot = fs.realpathSync(fExistingMod.repoDir);
	const existingModRes = fExistingMod.run(
		{
			MISE_TRUSTED_CONFIG_PATHS: [
				fExistingMod.repoDir,
				existingModRealRoot,
			].join(path.delimiter),
		},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(existingModRes.status, 1);
	const existingModJson = JSON.parse(existingModRes.stdout);
	assert.equal(existingModJson.status, "failed");
	assert.equal(existingModJson.rolled_back, false);
	assert.match(existingModJson.rollback_error, /mise\.local\.toml/);
	assert.match(
		existingModRes.stderr,
		/警告: 作業ツリーの自動ロールバックに失敗しました/,
	);
	const existingModDeny =
		fExistingMod.readState().lastAgySettings.permissions.deny;
	assert.ok(
		existingModDeny.includes(
			`write_file(${path.join(existingModRealRoot, "mise.local.toml")})`,
		),
	);
	assert.ok(
		existingModDeny.includes(
			`write_file(${path.join(existingModRealRoot, ".env.local")})`,
		),
	);
	assert.ok(
		existingModDeny.includes(
			`write_file(${path.join(existingModRealRoot, "mise.dev.toml")})`,
		),
	);

	const fExistingDel = fixture(t);
	fs.writeFileSync(
		path.join(fExistingDel.repoDir, ".gitignore"),
		".reviews/\n",
	);
	fExistingDel.runGit(fExistingDel.repoDir, "add", ".gitignore");
	fExistingDel.runGit(fExistingDel.repoDir, "commit", "-m", "ignore reviews");
	fExistingDel.runGit(fExistingDel.repoDir, "push", "origin", "feat/25-sample");
	fs.mkdirSync(path.join(fExistingDel.repoDir, ".reviews"), {
		recursive: true,
	});
	fs.writeFileSync(
		path.join(fExistingDel.repoDir, ".reviews/keep.json"),
		'{"keep":true}\n',
	);
	const sExistingDel = fExistingDel.readState();
	sExistingDel.headSha = fExistingDel.runGit(
		fExistingDel.repoDir,
		"rev-parse",
		"HEAD",
	);
	sExistingDel.aiScript = { mode: "existing-ignored-delete" };
	fExistingDel.writeState(sExistingDel);
	const existingDelRes = fExistingDel.run(
		{},
		"mise",
		"run",
		"mdw:review:fix",
		"--pr",
		pr,
	);
	assert.equal(existingDelRes.status, 1);
	const existingDelJson = JSON.parse(existingDelRes.stdout);
	assert.equal(existingDelJson.status, "failed");
	assert.equal(existingDelJson.rolled_back, false);
	assert.match(existingDelJson.rollback_error, /\.reviews\/keep\.json/);
});

test("validateChangedPaths と rollbackWorkingTree の単体動作を検証する", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-review-fix-unit-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const runGit = (...args: string[]) => {
		const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr || String(res.error));
		return res.stdout.trim();
	};
	runGit("init", "-b", "main");
	runGit("config", "commit.gpgsign", "false");
	runGit("config", "user.name", "Test User");
	runGit("config", "user.email", "test@example.invalid");
	fs.writeFileSync(
		path.join(dir, ".gitignore"),
		"ignored.local\n.cache/\ndist/\n",
	);
	fs.writeFileSync(path.join(dir, "app.txt"), "before\n");
	fs.writeFileSync(path.join(dir, "caller.txt"), "caller-before\n");
	runGit("add", ".");
	runGit("commit", "-m", "initial");

	// 非保護ファイル（既存変更・新規追加）を許可し、保護対象・シンボリックリンクを拒否する。
	fs.writeFileSync(path.join(dir, "app.txt"), "after\n");
	fs.writeFileSync(path.join(dir, "caller.txt"), "caller-after\n");
	fs.writeFileSync(path.join(dir, "new-helper.txt"), "helper\n");
	const ok = validateChangedPaths(
		{
			entries: [
				{ status: " M", path: "app.txt" },
				{ status: " M", path: "caller.txt" },
				{ status: "??", path: "new-helper.txt" },
			],
		},
		dir,
	);
	assert.deepEqual(ok.paths, ["app.txt", "caller.txt", "new-helper.txt"]);
	assert.equal(ok.touchesVerificationCode, false);

	assert.throws(
		() =>
			validateChangedPaths(
				{ entries: [{ status: "??", path: ".github/workflows/ci.yml" }] },
				dir,
			),
		/保護対象ファイル/,
	);
	assert.throws(
		() =>
			validateChangedPaths(
				{ entries: [{ status: "??", path: "mise.toml" }] },
				dir,
			),
		/保護対象ファイル/,
	);
	fs.symlinkSync(path.join(dir, "app.txt"), path.join(dir, "link.txt"));
	assert.throws(
		() =>
			validateChangedPaths(
				{ entries: [{ status: "??", path: "link.txt" }] },
				dir,
			),
		/シンボリックリンク/,
	);
	fs.unlinkSync(path.join(dir, "link.txt"));

	// rollbackWorkingTree が既存の除外ファイルを保持しつつ、追跡変更・新規ファイル・新規除外ファイル・新規除外ディレクトリを元に戻す。
	fs.mkdirSync(path.join(dir, ".cache"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".cache/existing.bin"), "keep\n");
	const ignoredBefore = await snapshotIgnoredFiles(dir);
	fs.writeFileSync(path.join(dir, "ignored.local"), "new-ignored\n");
	fs.writeFileSync(path.join(dir, ".cache/new-evil.bin"), "evil\n");
	fs.mkdirSync(path.join(dir, "dist/nested"), { recursive: true });
	fs.writeFileSync(path.join(dir, "dist/evil.js"), "bad\n");
	fs.writeFileSync(path.join(dir, "dist/nested/evil2.js"), "bad2\n");
	fs.mkdirSync(path.join(dir, "untracked-dir"), { recursive: true });
	fs.writeFileSync(path.join(dir, "untracked-dir/file.txt"), "remove-me\n");

	await rollbackWorkingTree(dir, { ignoredBefore });

	assert.equal(fs.readFileSync(path.join(dir, "app.txt"), "utf8"), "before\n");
	assert.equal(
		fs.readFileSync(path.join(dir, "caller.txt"), "utf8"),
		"caller-before\n",
	);
	assert.equal(fs.existsSync(path.join(dir, "new-helper.txt")), false);
	assert.equal(fs.existsSync(path.join(dir, "untracked-dir")), false);
	assert.equal(fs.existsSync(path.join(dir, "ignored.local")), false);
	assert.equal(fs.existsSync(path.join(dir, ".cache/new-evil.bin")), false);
	assert.equal(fs.existsSync(path.join(dir, "dist")), false);
	assert.equal(
		fs.readFileSync(path.join(dir, ".cache/existing.bin"), "utf8"),
		"keep\n",
	);
	assert.equal(runGit("status", "--porcelain"), "");

	// buildWritableDenyPaths が既存の除外ファイルと実在する保護対象ファイルを動的に deny へ含める。
	fs.mkdirSync(path.join(dir, "packages/app/.mise/conf.d"), {
		recursive: true,
	});
	fs.writeFileSync(
		path.join(dir, "packages/app/.mise/conf.d/custom.toml"),
		"x = 1\n",
	);
	fs.writeFileSync(path.join(dir, "packages/app/.env.staging"), "S=1\n");
	fs.writeFileSync(path.join(dir, "mise.ci.toml"), "x = 1\n");
	const dynamicDeny = buildWritableDenyPaths(dir, { ignoredBefore });
	assert.ok(dynamicDeny.includes(".cache/existing.bin"));
	assert.ok(dynamicDeny.includes("mise.ci.toml"));
	assert.ok(dynamicDeny.includes("mise.local.toml"));
	assert.ok(dynamicDeny.includes(".env.local"));
	assert.ok(dynamicDeny.includes("packages/app/.env.staging"));
	assert.ok(dynamicDeny.includes("packages/app/.mise/conf.d"));
	const dynamicDenyWithAllowed = buildWritableDenyPaths(dir, {
		ignoredBefore,
		allowedIgnoredPatterns: [".cache"],
	});
	assert.ok(!dynamicDenyWithAllowed.includes(".cache/existing.bin"));
	assert.ok(dynamicDenyWithAllowed.includes("mise.ci.toml"));

	// 既存の除外ファイルが改ざんまたは削除された場合、rollbackWorkingTree はフェイルクローズで例外を送出する。
	fs.writeFileSync(path.join(dir, ".cache/existing.bin"), "hack\n");
	await assert.rejects(
		rollbackWorkingTree(dir, { ignoredBefore }),
		/\.cache\/existing\.bin/,
	);
	fs.unlinkSync(path.join(dir, ".cache/existing.bin"));
	await assert.rejects(
		rollbackWorkingTree(dir, { ignoredBefore }),
		/\.cache\/existing\.bin/,
	);

	// 既存の .gitignore 対象ディレクトリ配下の追加・改ざん・削除も snapshotIgnoredFiles / assertNoIgnoredFileChanges で検知する。
	fs.mkdirSync(path.join(dir, "dist/nested"), { recursive: true });
	fs.writeFileSync(path.join(dir, "dist/nested/keep.js"), "keep\n");
	const dirSnapshotBefore = await snapshotIgnoredFiles(dir);
	fs.writeFileSync(path.join(dir, "dist/nested/added.js"), "added\n");
	await assert.rejects(
		assertNoIgnoredFileChanges(dirSnapshotBefore, dir),
		/dist\/nested\/added\.js/,
	);
	fs.unlinkSync(path.join(dir, "dist/nested/added.js"));
	fs.writeFileSync(path.join(dir, "dist/nested/keep.js"), "tampered\n");
	await assert.rejects(
		assertNoIgnoredFileChanges(dirSnapshotBefore, dir),
		/dist\/nested\/keep\.js/,
	);
	fs.unlinkSync(path.join(dir, "dist/nested/keep.js"));
	await assert.rejects(
		assertNoIgnoredFileChanges(dirSnapshotBefore, dir),
		/dist\/nested\/keep\.js/,
	);

	// 既存除外ディレクトリ配下への新規ファイル追加は rollbackWorkingTree で正常に削除・復元でき、
	// スナップショット上限超過エラーは親ディレクトリの catch に握りつぶされず伝播する。
	fs.writeFileSync(path.join(dir, "dist/nested/keep.js"), "keep\n");
	const dirRollbackBefore = await snapshotIgnoredFiles(dir);
	fs.writeFileSync(path.join(dir, "dist/nested/temp.js"), "temp\n");
	await rollbackWorkingTree(dir, { ignoredBefore: dirRollbackBefore });
	assert.equal(fs.existsSync(path.join(dir, "dist/nested/temp.js")), false);
	assert.equal(
		fs.readFileSync(path.join(dir, "dist/nested/keep.js"), "utf8"),
		"keep\n",
	);
	fs.writeFileSync(path.join(dir, "dist/nested/extra.js"), "extra\n");
	await assert.rejects(
		snapshotIgnoredFiles(dir, { maxEntries: 1 }),
		/スナップショット上限（1件）を超えました/,
	);
});

test("検証コマンドは MDW_VERIFY_TIMEOUT_SECONDS を独立して参照する", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-verify-timeout-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const ok = await runVerificationCommand("true", {
		cwd: dir,
		env: {
			...process.env,
			MDW_REVIEW_TIMEOUT_SECONDS: "invalid",
			MDW_VERIFY_TIMEOUT_SECONDS: "10",
		},
	});
	assert.equal(ok.ok, true);

	await assert.rejects(
		runVerificationCommand("sleep 3", {
			cwd: dir,
			env: { ...process.env, MDW_VERIFY_TIMEOUT_SECONDS: "1" },
		}),
		/タイムアウト/,
	);

	await assert.rejects(
		runVerificationCommand("true", {
			cwd: dir,
			env: { ...process.env, MDW_VERIFY_TIMEOUT_SECONDS: "0" },
		}),
		/MDW_VERIFY_TIMEOUT_SECONDS.*正の整数/,
	);
});
