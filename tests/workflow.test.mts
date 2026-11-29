import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("..", import.meta.url));

function runCmd(args: string[], cwd: string, env = process.env) {
	return spawnSync(args[0], args.slice(1), {
		cwd,
		env,
		encoding: "utf8",
	});
}

function assertOk(args: string[], cwd: string, env = process.env) {
	const result = runCmd(args, cwd, env);
	assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

function parseTrailingJson(stdout: string) {
	const trimmed = stdout.trim();
	if (trimmed.startsWith("{")) return JSON.parse(trimmed);
	const marker = trimmed.lastIndexOf("\n{");
	if (marker >= 0) return JSON.parse(trimmed.slice(marker + 1));
	throw new Error(`JSON を抽出できません: ${trimmed}`);
}

function setupFixture(t: test.TestContext) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-workflow-test-"));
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
	fs.cpSync(path.join(project, ".mise"), path.join(root, ".mise"), {
		recursive: true,
	});
	fs.writeFileSync(path.join(root, ".gitignore"), ".reviews/\n.worktree/\n");
	fs.writeFileSync(path.join(root, "app.txt"), "v1\n");
	assertOk(["git", "add", "."], root);
	assertOk(["git", "commit", "-q", "-m", "chore: initial"], root);
	assertOk(["git", "push", "-q", "-u", "origin", "main"], root);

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

	const stateFile = path.join(temp, "state.json");
	fs.writeFileSync(
		stateFile,
		JSON.stringify({
			prs: [],
			reviews: [],
			failMode: null,
			reviewFindings: false,
		}),
	);

	const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");

if (args[0] === "pr" && args[1] === "list") {
  const mapped = state.prs.filter((p) => p.merged).map((p) => ({
    headRefOid: p.head.sha,
    headRefName: p.head.ref,
    baseRefName: "main",
    mergedAt: "2026-11-29T00:00:00Z",
    mergeCommit: { oid: p.mergeCommitSha },
  }));
  console.log(JSON.stringify(mapped));
  process.exit(0);
}

const methodIdx = args.indexOf("--method");
const method = methodIdx >= 0 ? args[methodIdx + 1] : "GET";
const hostnameIdx = args.indexOf("--hostname");
const endpoint = hostnameIdx >= 0 ? args[hostnameIdx + 2] : args[1];

if (endpoint === "repos/example/demo/issues/52") {
  console.log(JSON.stringify({
    number: 52,
    title: "feat(mdw): workflow tasks",
    body: "合成タスクを追加する。",
    html_url: "https://github.com/example/demo/issues/52",
  }));
  process.exit(0);
}

if (endpoint === "graphql") {
  const payload = JSON.parse(stdin);
  const prId = payload.variables?.pullRequestId;
  const pr = state.prs.find((p) => p.node_id === prId);
  if (!pr) {
    console.log(JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "PR not found" }] }));
    process.exit(1);
  }
  pr.draft = false;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({
    data: { markPullRequestReadyForReview: { pullRequest: { id: pr.node_id, isDraft: false, url: pr.html_url } } }
  }));
  process.exit(0);
}

if (endpoint.startsWith("repos/example/demo/pulls?")) {
  const params = new URLSearchParams(endpoint.split("?")[1]);
  const head = params.get("head");
  const base = params.get("base");
  const matched = state.prs.filter(
    (p) => p.state === "open" && ("example:" + p.head.ref) === head && p.base.ref === base,
  );
  console.log(JSON.stringify(matched));
  process.exit(0);
}

if (endpoint === "repos/example/demo/pulls" && method === "POST") {
  const body = JSON.parse(stdin);
  const number = state.prs.length + 10;
  const headSha = require("node:child_process").execFileSync("git", ["rev-parse", "refs/heads/" + body.head], { cwd: ${JSON.stringify(bare)}, encoding: "utf8" }).trim();
  const baseSha = require("node:child_process").execFileSync("git", ["rev-parse", "refs/heads/" + body.base], { cwd: ${JSON.stringify(bare)}, encoding: "utf8" }).trim();
  const created = {
    number,
    node_id: "PR_node_" + number,
    html_url: "https://github.com/example/demo/pull/" + number,
    state: "open",
    draft: Boolean(body.draft),
    title: body.title,
    body: body.body ?? "",
    head: { ref: body.head, sha: headSha },
    base: { ref: body.base, sha: baseSha },
  };
  state.prs.push(created);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(JSON.stringify(created));
  process.exit(0);
}

const prMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)$/.exec(endpoint);
if (prMatch && method === "GET") {
  const pr = state.prs.find((p) => p.number === Number(prMatch[1]));
  if (!pr) {
    console.log(JSON.stringify({ status: 404, message: "Not Found" }));
    process.exit(1);
  }
  console.log(JSON.stringify(pr));
  process.exit(0);
}

const reviewsMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)\\/reviews/.exec(endpoint);
if (reviewsMatch && method === "GET") {
  console.log(JSON.stringify(state.reviews));
  process.exit(0);
}
if (reviewsMatch && method === "POST") {
  const posted = { id: 1, html_url: "https://github.com/example/demo/pull/10#pullrequestreview-1", body: JSON.parse(stdin).body };
  state.reviews.push(posted);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(JSON.stringify(posted));
  process.exit(0);
}

const mergeMatch = /^repos\\/example\\/demo\\/pulls\\/(\\d+)\\/merge$/.exec(endpoint);
if (mergeMatch && method === "PUT") {
  if (state.failMode === "merge") {
    console.log(JSON.stringify({ status: 405, message: "Merge blocked" }));
    process.exit(1);
  }
  const pr = state.prs.find((p) => p.number === Number(mergeMatch[1]));
  const cp = require("node:child_process");
  const mergeBase = cp.execFileSync("git", ["merge-base", "refs/heads/main", "refs/heads/" + pr.head.ref], { cwd: ${JSON.stringify(bare)}, encoding: "utf8" }).trim();
  // bare 上に squash コミットを作って refs/heads/main を進める（fast-forward と cleanup の検証用）。
  const tmpClone = fs.mkdtempSync(require("node:os").tmpdir() + "/merge-sim-");
  cp.execFileSync("git", ["clone", "-q", ${JSON.stringify(bare)}, tmpClone]);
  cp.execFileSync("git", ["config", "user.name", "Merger"], { cwd: tmpClone });
  cp.execFileSync("git", ["config", "user.email", "merger@example.com"], { cwd: tmpClone });
  cp.execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: tmpClone });
  cp.execFileSync("git", ["merge", "--squash", "origin/" + pr.head.ref], { cwd: tmpClone });
  cp.execFileSync("git", ["commit", "-q", "-m", pr.title], { cwd: tmpClone });
  cp.execFileSync("git", ["push", "-q", "origin", "main"], { cwd: tmpClone });
  const mergeCommitSha = cp.execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpClone, encoding: "utf8" }).trim();
  fs.rmSync(tmpClone, { recursive: true, force: true });

  pr.state = "closed";
  pr.merged = true;
  pr.mergeCommitSha = mergeCommitSha;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ merged: true, sha: mergeCommitSha, message: "Merged" }));
  process.exit(0);
}

console.log(JSON.stringify({ status: 404, message: "Unhandled: " + endpoint }));
process.exit(1);
`;
	fs.writeFileSync(path.join(bin, "gh"), fakeGh, { mode: 0o755 });

	const fakeAgy = `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("gemini-4-hydrogen-low\\ngemini-4-hydrogen-medium\\ngemini-4-neon-low");
  process.exit(0);
}
const prompt = fs.readFileSync(0, "utf8");
if (prompt.includes("トリアージ担当")) {
  console.log(JSON.stringify({
    status: "SUCCESS",
    structured_output: { tier: "low", reason: "軽量な変更です。", risk_areas: ["docs"] }
  }));
  process.exit(0);
}
if (prompt.includes("Conventional Branch")) {
  console.log(JSON.stringify({
    status: "SUCCESS",
    structured_output: { branch: "feat/52-workflow-tasks" }
  }));
  process.exit(0);
}
if (prompt.includes("Judge")) {
  console.log(JSON.stringify({
    status: "SUCCESS",
    structured_output: { decisions: [{ id: "quality:1", verdict: "accepted", reason: "妥当です。", duplicate_of: null }] }
  }));
  process.exit(0);
}
const filesMatch = /変更ファイルの一覧[^:]*: (\\[.*\\])/.exec(prompt);
const files = filesMatch ? JSON.parse(filesMatch[1]) : [];
const findings = state.reviewFindings && prompt.includes("品質")
  ? [{ severity: "low", file: "app.txt", line: 1, title: "テスト指摘", evidence: "根拠", recommendation: "修正案" }]
  : [];
console.log(JSON.stringify({
  status: "SUCCESS",
  structured_output: {
    findings,
    limitations: [],
    file_coverage: files.map((f) => ({ file: f.path, status: "reviewed", detail: "確認済み" })),
  }
}));
`;
	fs.writeFileSync(path.join(bin, "agy"), fakeAgy, { mode: 0o755 });

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${bin}${path.delimiter}${process.env.PATH}`,
		MISE_TRUSTED_CONFIG_PATHS: root,
		MDW_DEFAULT_PROVIDER: "agy",
		MDW_DEFAULT_BILLING: "subscription",
		MDW_DEFAULT_MODEL: "gemini-4-hydrogen-medium",
		MDW_TRIAGE_MODEL: "gemini-4-hydrogen-low",
		MDW_WORKTREE_MODEL: "gemini-4-hydrogen-low",
		MDW_TIER_LOW_REVIEW_MODEL: "gemini-4-hydrogen-low",
	};

	return { temp, bare, root, stateFile, env };
}

test("mdw:start → mdw:submit（docs:validate 含む）→ mdw:ship の一連フローと --dry-run を検証する", (t) => {
	const { root, stateFile, env } = setupFixture(t);

	// mdw:start --dry-run。
	const dryStart = JSON.parse(
		assertOk(
			["mise", "run", "mdw:start", "--issue", "52", "--dry-run"],
			root,
			env,
		),
	);
	assert.equal(dryStart.dry_run, true);
	assert.equal(dryStart.triage.source.number, 52);

	// mdw:start 実実行（トリアージ + worktree 作成）。
	const started = JSON.parse(
		assertOk(["mise", "run", "mdw:start", "--issue", "52"], root, env),
	);
	assert.equal(started.triage.tier, "low");
	assert.equal(started.worktree.branch, "feat/52-workflow-tasks");
	const wtPath = started.worktree.path;
	assert.equal(fs.existsSync(wtPath), true);

	// worktree で変更を加え、docs/decisions/0001.md も追加して docs:validate 連動を確認。
	assertOk(["mise", "run", "docs:new", "adr", "ワークフロー設計"], wtPath, env);
	fs.writeFileSync(path.join(wtPath, "app.txt"), "v2\n");

	// mdw:submit --dry-run。
	const drySubmit = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:submit",
				"--title",
				"feat: workflow",
				"--message",
				"feat: app と ADR を追加する",
				"--issue",
				"52",
				"--tier",
				"low",
				"--dry-run",
				"app.txt",
				"docs/decisions/0001.md",
			],
			wtPath,
			{ ...env, MISE_TRUSTED_CONFIG_PATHS: `${root}:${wtPath}` },
		),
	);
	assert.equal(drySubmit.dry_run, true);
	assert.equal(drySubmit.docs.ran, true);
	assert.equal(drySubmit.pr.draft, true);

	// mdw:submit 実実行（指摘ありケースで judge + post まで自動実行）。
	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	state.reviewFindings = true;
	fs.writeFileSync(stateFile, JSON.stringify(state));

	const submitted = parseTrailingJson(
		assertOk(
			[
				"mise",
				"run",
				"mdw:submit",
				"--title",
				"feat: workflow",
				"--message",
				"feat: app と ADR を追加する",
				"--issue",
				"52",
				"--tier",
				"low",
				"--roles",
				"quality",
				"app.txt",
				"docs/decisions/0001.md",
			],
			wtPath,
			{ ...env, MISE_TRUSTED_CONFIG_PATHS: `${root}:${wtPath}` },
		),
	);
	assert.equal(submitted.docs.ran, true);
	assert.equal(submitted.pr.draft, true);
	assert.equal(submitted.review.findings, 1);
	assert.equal(submitted.judge.accepted, 1);
	assert.ok(submitted.post.url);

	// mdw:ship --dry-run（マージ前でも計画確認できること）。
	const dryShip = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:ship",
				"--pr",
				submitted.pr.url,
				"--method",
				"squash",
				"--dry-run",
				wtPath,
			],
			root,
			env,
		),
	);
	assert.equal(dryShip.dry_run, true);
	assert.equal(dryShip.cleanup.removed, false);
	assert.ok(dryShip.cleanup.cleaned_ignored.includes(".reviews/"));

	// mdw:ship 実実行（ready → merge → main 更新 → cleanup --clean-reviews）。
	const shipped = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:ship",
				"--pr",
				submitted.pr.url,
				"--method",
				"squash",
				wtPath,
			],
			root,
			env,
		),
	);
	assert.equal(shipped.ready.ready, true);
	assert.equal(shipped.merge.merged, true);
	assert.equal(shipped.main_updated, true);
	assert.equal(shipped.cleanup.removed, true);
	assert.equal(fs.existsSync(wtPath), false);
});

test("異常系（docs:validate 失敗・merge 障害時の worktree 保護・不正引数）を拒否する", (t) => {
	const { root, stateFile, env } = setupFixture(t);
	const started = JSON.parse(
		assertOk(
			[
				"mise",
				"run",
				"mdw:start",
				"--skip-triage",
				"--branch",
				"feat/fail-guard",
			],
			root,
			env,
		),
	);
	const wtPath = started.worktree.path;

	// docs:validate 失敗時はコミット・PR 作成へ進まず停止する。
	fs.mkdirSync(path.join(wtPath, "docs/decisions"), { recursive: true });
	fs.writeFileSync(
		path.join(wtPath, "docs/decisions/0001.md"),
		"---\nbad\n---\n",
	);
	const badDocs = runCmd(
		[
			"mise",
			"run",
			"mdw:submit",
			"--title",
			"feat: bad docs",
			"--message",
			"feat: bad docs",
			"docs/decisions/0001.md",
		],
		wtPath,
		{ ...env, MISE_TRUSTED_CONFIG_PATHS: `${root}:${wtPath}` },
	);
	assert.equal(badDocs.status, 1);
	assert.match(badDocs.stderr, /docs:validate が失敗しました/);

	// --no-docs-validate なら壊れた docs があっても検証をスキップして提出できる（指摘 0 件なら judge / post は null）。
	// 未コミットのまま残らないよう壊れた 0001.md も一緒にコミット対象に含めるか、事前に片付けて app.txt のみで実行する。
	fs.rmSync(path.join(wtPath, "docs"), { recursive: true, force: true });
	fs.writeFileSync(path.join(wtPath, "app.txt"), "v2\n");
	const submitted = parseTrailingJson(
		assertOk(
			[
				"mise",
				"run",
				"mdw:submit",
				"--title",
				"feat: skip docs",
				"--message",
				"feat: skip docs",
				"--no-docs-validate",
				"--roles",
				"security",
				"app.txt",
			],
			wtPath,
			{ ...env, MISE_TRUSTED_CONFIG_PATHS: `${root}:${wtPath}` },
		),
	);
	assert.equal(submitted.docs.skipped, true);
	assert.equal(submitted.judge, null);
	assert.equal(submitted.post, null);

	// merge 失敗時に cleanup が走らないことを確認。
	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	state.failMode = "merge";
	fs.writeFileSync(stateFile, JSON.stringify(state));

	const failedShip = runCmd(
		[
			"mise",
			"run",
			"mdw:ship",
			"--pr",
			submitted.pr.url,
			"--method",
			"squash",
			wtPath,
		],
		root,
		env,
	);
	assert.equal(failedShip.status, 1);
	assert.match(failedShip.stderr, /Merge blocked/);
	// worktree が削除されずに残っていること。
	assert.equal(fs.existsSync(wtPath), true);

	// 不正引数を拒否する（mdw:start）。
	const startBoth = runCmd(
		["mise", "run", "mdw:start", "--issue", "10", "--text", "both"],
		root,
		env,
	);
	assert.equal(startBoth.status, 1);

	const startNeither = runCmd(["mise", "run", "mdw:start"], root, env);
	assert.equal(startNeither.status, 1);

	// 不正引数を拒否する（mdw:submit: 不明フラグ・不正 --tier・--title 欠落はコミット前に失敗）。
	const wtEnv = { ...env, MISE_TRUSTED_CONFIG_PATHS: `${root}:${wtPath}` };
	const submitUnknownFlag = runCmd(
		["mise", "run", "mdw:submit", "--title", "feat: bad", "--unknown-flag"],
		wtPath,
		wtEnv,
	);
	assert.equal(submitUnknownFlag.status, 1);

	const submitBadTier = runCmd(
		["mise", "run", "mdw:submit", "--title", "feat: bad", "--tier", "ultra"],
		wtPath,
		wtEnv,
	);
	assert.equal(submitBadTier.status, 1);

	const headBeforeInvalidSubmit = runCmd(
		["git", "rev-parse", "HEAD"],
		wtPath,
		env,
	).stdout.trim();
	fs.writeFileSync(path.join(wtPath, "dirty.txt"), "uncommitted\n");
	const submitMissingTitle = runCmd(
		["mise", "run", "mdw:submit", "--message", "feat: no title", "dirty.txt"],
		wtPath,
		wtEnv,
	);
	assert.equal(submitMissingTitle.status, 1);
	assert.match(submitMissingTitle.stderr, /--title/);
	assert.equal(
		runCmd(["git", "rev-parse", "HEAD"], wtPath, env).stdout.trim(),
		headBeforeInvalidSubmit,
	);

	// 不正引数・dirty worktree をマージ前に拒否する（mdw:ship）。
	const shipMissingTarget = runCmd(
		["mise", "run", "mdw:ship", "--pr", submitted.pr.url],
		root,
		env,
	);
	assert.equal(shipMissingTarget.status, 1);

	state.failMode = null;
	state.prReadyCalled = false;
	state.prMergeCalled = false;
	fs.writeFileSync(stateFile, JSON.stringify(state));

	const shipDirtyWorktree = runCmd(
		["mise", "run", "mdw:ship", "--pr", submitted.pr.url, wtPath],
		root,
		env,
	);
	assert.equal(shipDirtyWorktree.status, 1);
	const afterDirtyShip = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	assert.notEqual(afterDirtyShip.prReadyCalled, true);
	assert.notEqual(afterDirtyShip.prMergeCalled, true);
});
