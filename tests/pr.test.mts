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
  if (!pr) {
    save();
    console.log(JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "PR not found" }] }));
    process.exit(1);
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

const prMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)$/.exec(endpoint);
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

const mergeMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)\\/merge$/.exec(endpoint);
if (mergeMatch && method === "PUT") {
  const num = Number(mergeMatch[1]);
  const pr = state.prs.find((item) => item.number === num);
  const body = JSON.parse(stdin);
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
		() =>
			resolvePrContent({
				title: "ok",
				body: "a",
				bodyFile: "b.md",
				root: temp,
			}),
		/同時に指定できません/,
	);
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

	// クローズ済み PR へのマージは拒否される。
	const closedMerge = runCmd(
		["mise", "run", "mdw:pr:merge", "--pr", created.url],
		root,
		mergeEnv,
	);
	assert.equal(closedMerge.status, 1);
	assert.match(closedMerge.stderr, /オープンな Pull Request を確認できません/);
});

test("異常系（main ブランチ・未コミット変更・外部 --body-file・認証エラー・不正 URL）を拒否する", (t) => {
	const { root: mainRoot, env: mainEnv } = setupFixture(t, { branch: "main" });
	const onMain = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: on main"],
		mainRoot,
		mainEnv,
	);
	assert.equal(onMain.status, 1);
	assert.match(onMain.stderr, /main ブランチからは/);

	const { temp, root, stateFile, env } = setupFixture(t);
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

	// gh の認証エラーが分かりやすく伝わる。
	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	state.failMode = "auth";
	fs.writeFileSync(stateFile, JSON.stringify(state));
	const authErr = runCmd(
		["mise", "run", "mdw:pr:create", "--title", "feat: auth fail"],
		root,
		env,
	);
	assert.equal(authErr.status, 1);
	assert.match(authErr.stderr, /Bad credentials/);
});
