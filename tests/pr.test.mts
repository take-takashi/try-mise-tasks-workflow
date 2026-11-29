import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	resolveMergeMethod,
	resolvePrContent,
} from "../.mise/tasks/mdw/_lib/pr.mts";
import { run as runPrCreate } from "../.mise/tasks/mdw/pr/create.mts";
import { run as runPrMerge } from "../.mise/tasks/mdw/pr/merge.mts";
import { run as runPrReady } from "../.mise/tasks/mdw/pr/ready.mts";

const project = fileURLToPath(new URL("..", import.meta.url));

function runCmd(args: string[], cwd: string, env = process.env) {
	const result = spawnSync(args[0], args.slice(1), {
		cwd,
		env,
		encoding: "utf8",
	});
	return result;
}

function assertOk(args: string[], cwd: string, env = process.env) {
	const result = runCmd(args, cwd, env);
	assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

function setupFixture(t: test.TestContext, { branch = "feat/pr-demo" } = {}) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-pr-test-"));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const bare = path.join(temp, "remote.git");
	const root = path.join(temp, "project");
	const bin = path.join(temp, "bin");
	fs.mkdirSync(bin);

	assertOk(["git", "init", "--bare", "--initial-branch=main", bare], temp);
	assertOk(["git", "clone", bare, root], temp);
	assertOk(["git", "config", "commit.gpgsign", "false"], root);
	assertOk(["git", "config", "user.name", "Test User"], root);
	assertOk(["git", "config", "user.email", "test@example.com"], root);
	fs.cpSync(
		path.join(project, ".mise/tasks/mdw"),
		path.join(root, ".mise/tasks/mdw"),
		{ recursive: true },
	);
	fs.writeFileSync(path.join(root, "app.txt"), "v1\n");
	assertOk(["git", "add", "."], root);
	assertOk(["git", "commit", "-q", "-m", "chore: initial"], root);
	assertOk(["git", "push", "-q", "-u", "origin", "main"], root);

	if (branch !== "main") {
		assertOk(["git", "switch", "-q", "-c", branch], root);
		fs.writeFileSync(path.join(root, "app.txt"), "v2\n");
		assertOk(["git", "add", "app.txt"], root);
		assertOk(["git", "commit", "-q", "-m", "feat: update app"], root);
	}

	// origin を GitHub URL にしつつ push/fetch 先をローカル bare リポジトリへ差し替える。
	assertOk(
		[
			"git",
			"remote",
			"set-url",
			"origin",
			"https://github.com/example/demo.git",
		],
		root,
	);
	assertOk(
		[
			"git",
			"config",
			`url.${bare}.insteadOf`,
			"https://github.com/example/demo.git",
		],
		root,
	);

	const headSha = assertOk(["git", "rev-parse", "HEAD"], root);
	const stateFile = path.join(temp, "gh-state.json");
	fs.writeFileSync(
		stateFile,
		JSON.stringify(
			{
				prs: [],
				calls: [],
				failMode: null,
			},
			null,
			2,
		),
	);

	// 代替 gh CLI（gh api / graphql）を作成する。
	const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const methodIdx = args.indexOf("--method");
const method = methodIdx >= 0 ? args[methodIdx + 1] : "GET";
const hostnameIdx = args.indexOf("--hostname");
const endpoint = hostnameIdx >= 0 ? args[hostnameIdx + 2] : args[1];
state.calls.push({ method, endpoint, body: stdin ? JSON.parse(stdin) : null });

function save() {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

if (state.failMode === "auth") {
  save();
  console.log(JSON.stringify({ status: 401, message: "Bad credentials" }));
  process.exit(1);
}

if (endpoint === "graphql") {
  const payload = JSON.parse(stdin);
  const prId = payload.variables?.pullRequestId;
  const pr = state.prs.find((item) => item.node_id === prId);
  if (state.failMode === "graphql_error" || !pr) {
    save();
    console.log(JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "PR not found" }] }));
    process.exit(1);
  }
  if (state.failMode === "graphql_null_draft") {
    save();
    console.log(JSON.stringify({
      data: {
        markPullRequestReadyForReview: {
          pullRequest: { id: pr.node_id, isDraft: null, url: pr.html_url }
        }
      }
    }));
    process.exit(0);
  }
  pr.draft = false;
  save();
  console.log(JSON.stringify({
    data: {
      markPullRequestReadyForReview: {
        pullRequest: { id: pr.node_id, isDraft: false, url: pr.html_url }
      }
    }
  }));
  process.exit(0);
}

if (endpoint.startsWith("repos/example/demo/pulls?")) {
  const params = new URLSearchParams(endpoint.split("?")[1]);
  const head = params.get("head");
  const base = params.get("base");
  const matched = state.prs.filter(
    (item) => item.state === "open" && ("example:" + item.head.ref) === head && item.base.ref === base,
  );
  save();
  console.log(JSON.stringify(matched));
  process.exit(0);
}

if (endpoint === "repos/example/demo/pulls" && method === "POST") {
  const body = JSON.parse(stdin);
  const number = state.prs.length + 10;
  const created = {
    number,
    node_id: "PR_node_" + number,
    html_url: "https://github.com/example/demo/pull/" + number,
    state: "open",
    draft: Boolean(body.draft),
    title: body.title,
    body: body.body ?? "",
    head: { ref: body.head, sha: ${JSON.stringify(headSha)} },
    base: { ref: body.base, sha: "0000000000000000000000000000000000000000" },
  };
  state.prs.push(created);
  save();
  console.log(JSON.stringify(created));
  process.exit(0);
}

const prMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)$/i.exec(endpoint);
if (prMatch && method === "GET") {
  const num = Number(prMatch[1]);
  const pr = state.prs.find((item) => item.number === num);
  save();
  if (!pr) {
    console.log(JSON.stringify({ status: 404, message: "Not Found" }));
    process.exit(1);
  }
  console.log(JSON.stringify(pr));
  process.exit(0);
}

const mergeMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)\\/merge$/i.exec(endpoint);
if (mergeMatch && method === "PUT") {
  const num = Number(mergeMatch[1]);
  const pr = state.prs.find((item) => item.number === num);
  const body = JSON.parse(stdin);
  if (state.failMode === "merge_false") {
    save();
    console.log(JSON.stringify({ merged: false, message: "Merge conflict" }));
    process.exit(0);
  }
  if (!pr || pr.state !== "open") {
    save();
    console.log(JSON.stringify({ status: 405, message: "Pull Request is not mergeable" }));
    process.exit(1);
  }
  pr.state = "closed";
  pr.merged = true;
  pr.merge_method = body.merge_method;
  save();
  console.log(JSON.stringify({ merged: true, sha: "mergedsha1234567890", message: "Pull Request successfully merged" }));
  process.exit(0);
}

save();
console.log(JSON.stringify({ status: 404, message: "Unhandled endpoint: " + endpoint }));
process.exit(1);
`;
	fs.writeFileSync(path.join(bin, "gh"), fakeGh, { mode: 0o755 });

	const env = {
		...process.env,
		PATH: `${bin}${path.delimiter}${process.env.PATH}`,
		MISE_TRUSTED_CONFIG_PATHS: root,
	};
	delete env.MDW_PR_MERGE_METHOD;

	return { temp, bare, root, stateFile, headSha, env };
}

test("resolveMergeMethod と resolvePrContent の境界値・異常入力を単体検証する", (t) => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-pr-unit-"));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

	assert.equal(resolveMergeMethod("squash", {}), "squash");
	assert.equal(resolveMergeMethod("MERGE", {}), "merge");
	assert.equal(
		resolveMergeMethod(undefined, { MDW_PR_MERGE_METHOD: "rebase" }),
		"rebase",
	);
	assert.equal(
		resolveMergeMethod("merge", { MDW_PR_MERGE_METHOD: "squash" }),
		"merge",
	);
	assert.throws(() => resolveMergeMethod(undefined, {}), /マージ方式/);
	assert.throws(
		() => resolveMergeMethod("", { MDW_PR_MERGE_METHOD: "squash" }),
		/--method に有効なマージ方式/,
	);
	assert.throws(
		() => resolveMergeMethod("   ", { MDW_PR_MERGE_METHOD: "squash" }),
		/--method に有効なマージ方式/,
	);
	assert.throws(() => resolveMergeMethod("fast-forward", {}), /不正です/);

	const linked = resolvePrContent({
		title: "feat(mdw): テスト",
		body: "概要です。",
		issue: "36",
		root: temp,
	});
	assert.equal(linked.body, "Closes #36\n\n概要です。");

	// すでに Closes #36 が含まれている場合は重複追記しない。
	const noDup = resolvePrContent({
		title: "feat(mdw): テスト",
		body: "Closes #36\n\n概要です。",
		issue: 36,
		root: temp,
	});
	assert.equal(noDup.body, "Closes #36\n\n概要です。");

	assert.throws(() => resolvePrContent({ title: " ", root: temp }), /--title/);
	assert.throws(
		() => resolvePrContent({ title: "line1\nline2", root: temp }),
		/改行や制御文字/,
	);
	assert.throws(
		() => resolvePrContent({ title: "a".repeat(257), root: temp }),
		/256 文字以内/,
	);
	assert.throws(
		() => resolvePrContent({ title: "ok", body: "bad\u0007text", root: temp }),
		/制御文字/,
	);
	for (const badIssue of ["", "   ", "0", 0, "abc", "-1"]) {
		assert.throws(
			() => resolvePrContent({ title: "ok", issue: badIssue, root: temp }),
			/--issue には正の整数/,
		);
	}
	assert.throws(
		() =>
			resolvePrContent({
				title: "ok",
				body: "a",
				bodyFile: "b.md",
				root: temp,
			}),
		/同時に指定できません/,
	);

	// 機密・内部ファイル（.env / .env.local / .envrc / mise.local.toml / .mise/config.local.toml / .mdw/models.local.env / .git/config）は --body-file に指定できない。
	fs.writeFileSync(path.join(temp, ".env"), "SECRET=1\n");
	fs.writeFileSync(path.join(temp, ".env.local"), "SECRET=2\n");
	fs.writeFileSync(path.join(temp, ".envrc"), "export SECRET=3\n");
	fs.writeFileSync(path.join(temp, "mise.local.toml"), "[env]\nSECRET='4'\n");
	fs.mkdirSync(path.join(temp, ".mise"), { recursive: true });
	fs.writeFileSync(
		path.join(temp, ".mise/config.local.toml"),
		"[env]\nSECRET='5'\n",
	);
	fs.mkdirSync(path.join(temp, ".mdw"), { recursive: true });
	fs.writeFileSync(path.join(temp, ".mdw/models.local.env"), "TOKEN=6\n");
	fs.mkdirSync(path.join(temp, ".git"), { recursive: true });
	fs.writeFileSync(path.join(temp, ".git/config"), "[core]\n");
	for (const sensitivePath of [
		".env",
		".env.local",
		".envrc",
		"mise.local.toml",
		".mise/config.local.toml",
		".mdw/models.local.env",
		".git/config",
	]) {
		assert.throws(
			() =>
				resolvePrContent({
					title: "ok",
					bodyFile: sensitivePath,
					root: temp,
				}),
			/機密ファイルや内部ファイル/,
		);
	}
});

test("既定の mdw:pr:create（--draft なし）で通常 PR を作成し、大文字小文字が異なる owner/repo の URL でも ready / merge できる", (t) => {
	const { root, stateFile, env } = setupFixture(t);
	const created = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:pr:create",
				"--title",
				"feat(mdw): 通常 PR テスト",
				"--body",
				"通常 PR の本文です。",
			],
			root,
			env,
		),
	);
	assert.equal(created.already_exists, false);
	assert.equal(created.draft, false);

	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	const postCall = state.calls.find(
		(c: { method: string; endpoint: string }) =>
			c.method === "POST" && c.endpoint === "repos/example/demo/pulls",
	);
	assert.equal(postCall?.body?.draft, false);

	// owner/repo の大文字小文字が異なっても同一リポジトリとして受け入れる。
	const upperUrl = "https://github.com/EXAMPLE/DEMO/pull/10";
	const ready = JSON.parse(
		assertOk(["mise", "run", "mdw:pr:ready", "--pr", upperUrl], root, env),
	);
	assert.equal(ready.ready, true);
	assert.equal(ready.already_ready, true);

	const merged = JSON.parse(
		assertOk(
			["mise", "run", "mdw:pr:merge", "--pr", upperUrl, "--method", "rebase"],
			root,
			env,
		),
	);
	assert.equal(merged.merged, true);
	assert.equal(merged.method, "rebase");
});

test("mise から mdw:pr:create (--draft) → mdw:pr:ready → mdw:pr:merge の一連フローとべき等性・--dry-run を検証する", (t) => {
	const { root, stateFile, headSha, env } = setupFixture(t);
	const subdir = path.join(root, "sub");
	fs.mkdirSync(subdir, { recursive: true });
	const reviewsDir = path.join(root, ".reviews");
	fs.mkdirSync(reviewsDir, { recursive: true });
	fs.writeFileSync(
		path.join(reviewsDir, ".gitignore"),
		"# Created by MDW\n*\n",
	);
	fs.writeFileSync(
		path.join(reviewsDir, "pr-body.md"),
		"## 概要\n変更の説明です。\n",
	);

	// --dry-run ではプッシュも PR 作成も行わない。
	const dryCreate = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:pr:create",
				"--draft",
				"--dry-run",
				"--title",
				"feat(mdw): Draft PR テスト",
				"--body-file",
				"../.reviews/pr-body.md",
				"--issue",
				"36",
			],
			subdir,
			env,
		),
	);
	assert.equal(dryCreate.dry_run, true);
	assert.equal(dryCreate.draft, true);
	assert.equal(dryCreate.already_exists, false);
	assert.match(dryCreate.body, /^Closes #36\n\n## 概要/);
	assert.equal(
		runCmd(
			["git", "ls-remote", "--heads", "origin", "feat/pr-demo"],
			root,
		).stdout.trim(),
		"",
	);

	// 実際の Draft PR 作成（サブディレクトリから親階層の --body-file を読む）。
	const created = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:pr:create",
				"--draft",
				"--title",
				"feat(mdw): Draft PR テスト",
				"--body-file",
				"../.reviews/pr-body.md",
				"--issue",
				"36",
			],
			subdir,
			env,
		),
	);
	assert.equal(created.already_exists, false);
	assert.equal(created.draft, true);
	assert.equal(created.url, "https://github.com/example/demo/pull/10");
	assert.ok(
		assertOk(
			["git", "ls-remote", "--heads", "origin", "feat/pr-demo"],
			root,
		).includes("refs/heads/feat/pr-demo"),
	);

	// 再実行時は二重作成せず既存 PR を返す。
	const second = JSON.parse(
		assertOk(
			["mise", "run", "mdw:pr:create", "--title", "feat(mdw): Draft PR テスト"],
			root,
			env,
		),
	);
	assert.equal(second.already_exists, true);
	assert.equal(second.url, created.url);

	// Draft PR のままマージしようとすると拒否される。
	const draftMerge = runCmd(
		["mise", "run", "mdw:pr:merge", "--pr", created.url, "--method", "squash"],
		root,
		env,
	);
	assert.equal(draftMerge.status, 1);
	assert.match(draftMerge.stderr, /Draft Pull Request はマージできません/);

	// mdw:pr:ready --dry-run → 実実行 → 再実行（べき等）。
	const dryReady = JSON.parse(
		assertOk(
			["mise", "run", "mdw:pr:ready", "--pr", created.url, "--dry-run"],
			root,
			env,
		),
	);
	assert.equal(dryReady.dry_run, true);
	assert.equal(dryReady.ready, false);

	const ready = JSON.parse(
		assertOk(["mise", "run", "mdw:pr:ready", "--pr", created.url], root, env),
	);
	assert.equal(ready.ready, true);
	assert.equal(ready.already_ready, false);

	const readyAgain = JSON.parse(
		assertOk(["mise", "run", "mdw:pr:ready", "--pr", created.url], root, env),
	);
	assert.equal(readyAgain.ready, true);
	assert.equal(readyAgain.already_ready, true);

	// mdw:pr:merge --dry-run → 環境変数 MDW_PR_MERGE_METHOD で実マージ（ローカルブランチは無変更）。
	const mergeEnv = { ...env, MDW_PR_MERGE_METHOD: "squash" };
	const dryMerge = JSON.parse(
		assertOk(
			["mise", "run", "mdw:pr:merge", "--pr", created.url, "--dry-run"],
			root,
			mergeEnv,
		),
	);
	assert.equal(dryMerge.dry_run, true);
	assert.equal(dryMerge.method, "squash");
	assert.equal(dryMerge.merged, false);

	const merged = JSON.parse(
		assertOk(
			["mise", "run", "mdw:pr:merge", "--pr", created.url],
			root,
			mergeEnv,
		),
	);
	assert.equal(merged.merged, true);
	assert.equal(merged.method, "squash");
	assert.equal(merged.head_sha, headSha);
	assert.equal(merged.merge_commit_sha, "mergedsha1234567890");
	// ローカルブランチや HEAD は変更されない。
	assert.equal(
		assertOk(["git", "symbolic-ref", "--short", "HEAD"], root),
		"feat/pr-demo",
	);

	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	assert.equal(state.prs[0].merge_method, "squash");

	// クローズ済み PR へのマージと ready は拒否される。
	const closedReady = runCmd(
		["mise", "run", "mdw:pr:ready", "--pr", created.url],
		root,
		env,
	);
	assert.equal(closedReady.status, 1);
	assert.match(closedReady.stderr, /オープンな Pull Request を確認できません/);

	const closedMerge = runCmd(
		["mise", "run", "mdw:pr:merge", "--pr", created.url],
		root,
		mergeEnv,
	);
	assert.equal(closedMerge.status, 1);
	assert.match(closedMerge.stderr, /オープンな Pull Request を確認できません/);
});

test("異常系（main・detached HEAD・未コミット・不正引数・別リポジトリ PR・API 異常応答）を拒否する", (t) => {
	const { root: mainRoot, env: mainEnv } = setupFixture(t, { branch: "main" });
	const onMain = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: on main"],
		mainRoot,
		mainEnv,
	);
	assert.equal(onMain.status, 1);
	assert.match(onMain.stderr, /main ブランチからは/);

	const { temp, root, stateFile, env } = setupFixture(t);

	// --base に空文字・不正値・作業ブランチと同名を渡した場合は拒否する。
	for (const [baseArgs, pattern] of [
		[["--base", ""], /有効なベースブランチ名/],
		[["--base=-bad"], /有効なベースブランチ名/],
		[
			["--base", "feat/pr-demo"],
			/ブランチからは Pull Request を作成できません/,
		],
	] as const) {
		const res = runCmd(
			[
				"mise",
				"run",
				"mdw:pr:create",
				"--title",
				"feat: bad base",
				...baseArgs,
			],
			root,
			env,
		);
		assert.equal(res.status, 1);
		assert.match(res.stderr, pattern);
	}

	// --issue に空文字や 0 を渡した場合は拒否する。
	for (const badIssue of ["", "0"]) {
		const res = runCmd(
			[
				"mise",
				"run",
				"mdw:pr:create",
				"--title",
				"feat: bad issue",
				"--issue",
				badIssue,
			],
			root,
			env,
		);
		assert.equal(res.status, 1);
		assert.match(res.stderr, /--issue には正の整数/);
	}

	// 外部ファイル指定の --body-file を拒否する。
	const outside = path.join(temp, "secret.txt");
	fs.writeFileSync(outside, "top secret\n");
	const outsideBody = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:create",
			"--title",
			"feat: outside body",
			"--body-file",
			outside,
		],
		root,
		env,
	);
	assert.equal(outsideBody.status, 1);
	assert.match(outsideBody.stderr, /作業ディレクトリ外/);

	// 未コミット変更がある場合は拒否する。
	fs.writeFileSync(path.join(root, "dirty.txt"), "uncommitted\n");
	const dirty = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: dirty"],
		root,
		env,
	);
	assert.equal(dirty.status, 1);
	assert.match(dirty.stderr, /未コミットの変更/);
	fs.rmSync(path.join(root, "dirty.txt"));

	// 別リポジトリの PR URL は GitHub API 呼び出し前に拒否する。
	const callsBeforeCrossRepo = JSON.parse(fs.readFileSync(stateFile, "utf8"))
		.calls.length;
	const otherRepoReady = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:ready",
			"--pr",
			"https://github.com/other/repo/pull/1",
		],
		root,
		env,
	);
	assert.equal(otherRepoReady.status, 1);
	assert.match(otherRepoReady.stderr, /現在の作業リポジトリ.*一致しません/);

	const otherRepoMerge = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:merge",
			"--pr",
			"https://github.com/other/repo/pull/1",
			"--method",
			"squash",
		],
		root,
		env,
	);
	assert.equal(otherRepoMerge.status, 1);
	assert.match(otherRepoMerge.stderr, /現在の作業リポジトリ.*一致しません/);
	assert.equal(
		JSON.parse(fs.readFileSync(stateFile, "utf8")).calls.length,
		callsBeforeCrossRepo,
	);

	// マージ方式未指定（--method も MDW_PR_MERGE_METHOD もなし）および明示的な --method "" は拒否する。
	const missingMethod = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:merge",
			"--pr",
			"https://github.com/example/demo/pull/10",
		],
		root,
		env,
	);
	assert.equal(missingMethod.status, 1);
	assert.match(missingMethod.stderr, /MDW_PR_MERGE_METHOD/);

	const emptyMethod = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:merge",
			"--pr",
			"https://github.com/example/demo/pull/10",
			"--method",
			"",
		],
		root,
		{ ...env, MDW_PR_MERGE_METHOD: "squash" },
	);
	assert.equal(emptyMethod.status, 1);
	assert.match(emptyMethod.stderr, /--method に有効なマージ方式/);

	// worktree 内の機密・内部ファイル（.git/config）は --body-file に指定できない。
	const gitConfigBody = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:create",
			"--title",
			"feat: sensitive body",
			"--body-file",
			".git/config",
		],
		root,
		env,
	);
	assert.equal(gitConfigBody.status, 1);
	assert.match(gitConfigBody.stderr, /機密ファイルや内部ファイル/);

	// 不正な --pr URL を拒否する。
	const badUrl = runCmd(
		[
			"mise",
			"run",
			"mdw:pr:merge",
			"--pr",
			"https://example.com/not-github/1",
			"--method",
			"squash",
		],
		root,
		env,
	);
	assert.equal(badUrl.status, 1);
	assert.match(badUrl.stderr, /GitHub の Pull Request の URL/);

	// Draft PR を 1 件作って、GraphQL エラー・isDraft: null・merged: false を検証する。
	const draftPr = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:pr:create",
				"--draft",
				"--title",
				"feat: api failure cases",
			],
			root,
			env,
		),
	);

	const setFailMode = (mode: string | null) => {
		const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		s.failMode = mode;
		fs.writeFileSync(stateFile, JSON.stringify(s));
	};

	setFailMode("graphql_error");
	const gqlErr = runCmd(
		["mise", "run", "mdw:pr:ready", "--pr", draftPr.url],
		root,
		env,
	);
	assert.equal(gqlErr.status, 1);
	assert.match(gqlErr.stderr, /PR not found/);

	setFailMode("graphql_null_draft");
	const gqlNull = runCmd(
		["mise", "run", "mdw:pr:ready", "--pr", draftPr.url],
		root,
		env,
	);
	assert.equal(gqlNull.status, 1);
	assert.match(gqlNull.stderr, /本番化（Ready for review）に失敗/);

	setFailMode(null);
	assertOk(["mise", "run", "mdw:pr:ready", "--pr", draftPr.url], root, env);

	setFailMode("merge_false");
	const mergeFalse = runCmd(
		["mise", "run", "mdw:pr:merge", "--pr", draftPr.url, "--method", "squash"],
		root,
		env,
	);
	assert.equal(mergeFalse.status, 1);
	assert.match(mergeFalse.stderr, /Merge conflict/);

	// gh の認証エラーが分かりやすく伝わる。
	setFailMode("auth");
	const authErr = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: auth fail"],
		root,
		env,
	);
	assert.equal(authErr.status, 1);
	assert.match(authErr.stderr, /Bad credentials/);

	// detached HEAD と非 GitHub リモート URL を拒否する。
	setFailMode(null);
	assertOk(["git", "checkout", "--detach", "HEAD"], root);
	const detached = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: detached"],
		root,
		env,
	);
	assert.equal(detached.status, 1);
	assert.match(detached.stderr, /detached HEAD/);

	assertOk(["git", "switch", "-q", "feat/pr-demo"], root);
	assertOk(
		[
			"git",
			"remote",
			"set-url",
			"origin",
			"https://gitlab.com/example/demo.git",
		],
		root,
	);
	const nonGithubCreate = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: gitlab"],
		root,
		env,
	);
	assert.equal(nonGithubCreate.status, 1);
	assert.match(nonGithubCreate.stderr, /GitHub リポジトリ.*特定できません/);

	const nonGithubReady = runCmd(
		["mise", "run", "mdw:pr:ready", "--pr", draftPr.url],
		root,
		env,
	);
	assert.equal(nonGithubReady.status, 1);
	assert.match(nonGithubReady.stderr, /GitHub リポジトリ.*特定できません/);
});

test("プログラムから run() へ渡した env が git と gh の両方に伝播する", async (t) => {
	const { root, env } = setupFixture(t);
	const created = await runPrCreate({
		title: "feat(mdw): programmatic env",
		body: "env 伝播テスト",
		draft: true,
		cwd: root,
		env,
	});
	assert.equal(created.draft, true);
	assert.equal(created.url, "https://github.com/example/demo/pull/10");

	const ready = await runPrReady({ pr: created.url, cwd: root, env });
	assert.equal(ready.ready, true);

	const merged = await runPrMerge({
		pr: created.url,
		cwd: root,
		env: { ...env, MDW_PR_MERGE_METHOD: "squash" },
	});
	assert.equal(merged.merged, true);
	assert.equal(merged.method, "squash");
});
