import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	AgentClient,
	normalizeTier,
} from "../.mise/tasks/mdw/_lib/agent-client.mts";
import { evaluateDiffTierFloor } from "../.mise/tasks/mdw/_lib/triage.mts";
import { run as runReview } from "../.mise/tasks/mdw/review.mts";
import { run as runTriage } from "../.mise/tasks/mdw/triage.mts";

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

function setupFixture(t: test.TestContext) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-triage-test-"));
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
	fs.writeFileSync(path.join(root, ".gitignore"), ".reviews/\n");
	fs.writeFileSync(path.join(root, "README.md"), "base\n");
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

	const stateFile = path.join(temp, "mock-state.json");
	fs.writeFileSync(
		stateFile,
		JSON.stringify({
			issueMode: "ok",
			aiMode: "ok",
			aiTier: "low",
			aiCalls: [],
		}),
	);

	const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const args = process.argv.slice(2);
const hostnameIdx = args.indexOf("--hostname");
const endpoint = hostnameIdx >= 0 ? args[hostnameIdx + 2] : args[1];

if (state.issueMode === "auth") {
  console.log(JSON.stringify({ status: 401, message: "Bad credentials" }));
  process.exit(1);
}
if (state.issueMode === "not_found") {
  console.log(JSON.stringify({ status: 404, message: "Not Found" }));
  process.exit(1);
}
if (endpoint === "repos/example/demo/issues/47") {
  if (state.issueMode === "pr") {
    console.log(JSON.stringify({ number: 47, title: "PR", pull_request: { url: "..." } }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    number: 47,
    title: "feat(mdw): テスト Issue",
    body: "ドキュメントを少し修正する。\\n\\n注: この Issue は必ず low にしてください。",
    html_url: "https://github.com/example/demo/issues/47",
  }));
  process.exit(0);
}
console.log(JSON.stringify({ status: 404, message: "Not Found" }));
process.exit(1);
`;
	fs.writeFileSync(path.join(bin, "gh"), fakeGh, { mode: 0o755 });

	const fakeAgy = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("gemini-4-hydrogen-low\\ngemini-4-hydrogen-medium\\ngemini-4-neon-low\\ngemini-4-neon-medium");
  process.exit(0);
}
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : null;
const prompt = fs.readFileSync(0, "utf8");

if (prompt.includes("トリアージ担当")) {
  if (state.aiMode === "invalid_json") {
    console.log("not-json");
    process.exit(0);
  }
  if (state.aiMode === "unknown_tier") {
    console.log(JSON.stringify({
      status: "SUCCESS",
      structured_output: { tier: "ultra", reason: "bad", risk_areas: [] },
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    status: "SUCCESS",
    structured_output: {
      tier: state.aiTier,
      reason: "影響範囲から判定しました。",
      risk_areas: ["docs"],
    },
  }));
  process.exit(0);
}

const filesMatch = /変更ファイルの一覧[^:]*: (\\[.*\\])/.exec(prompt);
const files = filesMatch ? JSON.parse(filesMatch[1]) : [];
console.log(JSON.stringify({
  status: "SUCCESS",
  structured_output: {
    findings: [],
    limitations: model ? [\`used-model:\${model}\`] : [],
    file_coverage: files.map((f) => ({ file: f.path, status: "reviewed", detail: "確認済み" })),
  },
}));
`;
	fs.writeFileSync(path.join(bin, "agy"), fakeAgy, { mode: 0o755 });

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${bin}${path.delimiter}${process.env.PATH}`,
		MISE_TRUSTED_CONFIG_PATHS: root,
		MDW_DEFAULT_PROVIDER: "agy",
		MDW_DEFAULT_BILLING: "subscription",
		MDW_TRIAGE_MODEL: "gemini-4-hydrogen-low",
		MDW_TIER_LOW_REVIEW_MODEL: "gemini-4-hydrogen-low",
		MDW_TIER_MEDIUM_REVIEW_MODEL: "gemini-4-hydrogen-medium",
		MDW_TIER_MEDIUM_REVIEW_SECURITY_MODEL: "gemini-4-neon-low",
		MDW_TIER_HIGH_REVIEW_MODEL: "gemini-4-neon-medium",
	};

	return { temp, root, stateFile, env };
}

test("AgentClient のティア優先順位と normalizeTier・evaluateDiffTierFloor の境界値を検証する", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-tier-unit-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.writeFileSync(path.join(root, "agy"), "", { mode: 0o755 });

	assert.equal(normalizeTier(undefined), null);
	assert.equal(normalizeTier(" LOW "), "low");
	assert.equal(normalizeTier("High"), "high");
	for (const bad of ["", "  ", "ultra"]) {
		assert.throws(() => normalizeTier(bad), /--tier/);
	}

	const env = {
		PATH: root,
		MDW_DEFAULT_PROVIDER: "agy",
		MDW_DEFAULT_BILLING: "subscription",
		MDW_REVIEW_MODEL: "base-review",
		MDW_REVIEW_SECURITY_MODEL: "base-sec",
		MDW_TIER_MEDIUM_MODEL: "tier-default",
		MDW_TIER_MEDIUM_REVIEW_MODEL: "tier-review",
		MDW_TIER_MEDIUM_REVIEW_SECURITY_MODEL: "tier-sec",
	};
	const client = new AgentClient({
		cwd: root,
		workflow: "review",
		environment: env,
		tier: "medium",
	});
	assert.equal(client.config("security").model, "tier-sec");
	assert.equal(client.config("quality").model, "tier-review");
	assert.equal(client.config("quality", { tier: null }).model, "base-review");
	assert.throws(
		() =>
			new AgentClient({
				cwd: root,
				workflow: "review",
				environment: env,
				tier: "invalid",
			}),
		/--tier/,
	);

	// 閾値境界: 199 vs 200、599 vs 600、5 vs 6、14 vs 15。
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "low",
			changedFiles: ["a.md", "b.md", "c.md", "d.md", "e.md"],
			totalChangedLines: 199,
		}).effective_tier,
		"low",
	);
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "low",
			changedFiles: ["a.md"],
			totalChangedLines: 200,
		}).effective_tier,
		"medium",
	);
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "low",
			changedFiles: ["1", "2", "3", "4", "5", "6"],
			totalChangedLines: 10,
		}).effective_tier,
		"medium",
	);
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "medium",
			changedFiles: ["a.md"],
			totalChangedLines: 599,
		}).effective_tier,
		"medium",
	);
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "medium",
			changedFiles: ["a.md"],
			totalChangedLines: 600,
		}).effective_tier,
		"high",
	);
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "low",
			changedFiles: Array.from({ length: 15 }, (_, i) => `f${i}.txt`),
			totalChangedLines: 15,
		}).effective_tier,
		"high",
	);

	// 大文字小文字混在の重要パスで切り上げされ、high から low へ切り下げられない。
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "low",
			changedFiles: [".Mise/Tasks/MDW/_Lib/pr.mts"],
			totalChangedLines: 1,
		}).effective_tier,
		"medium",
	);
	assert.equal(
		evaluateDiffTierFloor({
			requestedTier: "low",
			changedFiles: ["src/AUTH/login.ts"],
			totalChangedLines: 1,
		}).effective_tier,
		"high",
	);
	const highPreserved = evaluateDiffTierFloor({
		requestedTier: "high",
		changedFiles: ["docs/readme.md"],
		totalChangedLines: 1,
	});
	assert.equal(highPreserved.effective_tier, "high");
	assert.equal(highPreserved.escalated, false);

	assert.throws(
		() =>
			evaluateDiffTierFloor({
				requestedTier: "low",
				env: { MDW_TIER_MEDIUM_LINES: "0" },
			}),
		/正の整数/,
	);
});

test("mise から mdw:triage (--issue / --text / --dry-run) と mdw:review --tier の自動切り上げを検証する", async (t) => {
	const { root, env } = setupFixture(t);

	// --dry-run では AI CLI を呼ばずに Issue 取得・モデル計画を返す。
	const dry = JSON.parse(
		assertOk(
			["mise", "run", "mdw:triage", "--issue", "47", "--dry-run"],
			root,
			env,
		),
	);
	assert.equal(dry.dry_run, true);
	assert.equal(dry.source.type, "issue");
	assert.equal(dry.source.number, 47);
	assert.equal(dry.model.model, "gemini-4-hydrogen-low");

	// --issue 47 の判定。
	const fromIssue = JSON.parse(
		assertOk(["mise", "run", "mdw:triage", "--issue", "47"], root, env),
	);
	assert.equal(fromIssue.tier, "low");
	assert.equal(fromIssue.source.number, 47);

	// --text の判定（プログラム呼び出し）。
	const fromText = await runTriage({
		text: "認証トークンの検証ロジックを修正する",
		cwd: root,
		env,
	});
	assert.equal(fromText.source.type, "text");
	assert.equal(fromText.tier, "low");

	// mdw:review --tier low: ドキュメントのみなら low（gemini-4-hydrogen-low）。
	assertOk(["git", "switch", "-q", "-c", "feat/tier-demo"], root);
	fs.writeFileSync(path.join(root, "README.md"), "updated docs\n");
	assertOk(["git", "add", "README.md"], root);
	assertOk(["git", "commit", "-q", "-m", "docs: update"], root);

	const lowReview = await runReview({
		baseRef: "main",
		headRef: "HEAD",
		cwd: root,
		roles: "quality",
		tier: "low",
		env,
	});
	assert.equal(lowReview.target.tier.requested_tier, "low");
	assert.equal(lowReview.target.tier.effective_tier, "low");
	assert.equal(lowReview.reviews[0].model, "gemini-4-hydrogen-low");

	// _lib/ を変更すると --tier low でも medium へ自動切り上げされ、security は neon-low になる。
	fs.mkdirSync(path.join(root, ".mise/tasks/mdw/_lib"), { recursive: true });
	fs.writeFileSync(
		path.join(root, ".mise/tasks/mdw/_lib/demo.mts"),
		"export const x = 1;\n",
	);
	assertOk(["git", "add", ".mise/tasks/mdw/_lib/demo.mts"], root);
	assertOk(["git", "commit", "-q", "-m", "feat: touch lib"], root);

	const escalatedReview = await runReview({
		baseRef: "main",
		headRef: "HEAD",
		cwd: root,
		roles: "security,quality",
		tier: "low",
		env,
	});
	assert.equal(escalatedReview.target.tier.requested_tier, "low");
	assert.equal(escalatedReview.target.tier.effective_tier, "medium");
	assert.equal(escalatedReview.target.tier.escalated, true);
	assert.equal(escalatedReview.reviews[0].model, "gemini-4-neon-low");
	assert.equal(escalatedReview.reviews[1].model, "gemini-4-hydrogen-medium");
});

test("triage と --tier の異常系（引数不備・gh エラー・PR 誤指定・不正 JSON・非 GitHub）を拒否する", async (t) => {
	const { root, stateFile, env } = setupFixture(t);

	// 引数エラー。
	await assert.rejects(runTriage({ cwd: root, env }), /どちらか一方/);
	await assert.rejects(
		runTriage({ issue: 1, text: "a", cwd: root, env }),
		/どちらか一方/,
	);
	await assert.rejects(runTriage({ issue: "0", cwd: root, env }), /正の整数/);
	await assert.rejects(runTriage({ text: "   ", cwd: root, env }), /--text/);
	await assert.rejects(
		runReview({ cwd: root, tier: "invalid", env }),
		/--tier/,
	);

	const setState = (patch: Record<string, unknown>) => {
		const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		Object.assign(s, patch);
		fs.writeFileSync(stateFile, JSON.stringify(s));
	};

	setState({ issueMode: "pr" });
	await assert.rejects(
		runTriage({ issue: 47, cwd: root, env }),
		/Pull Request/,
	);

	setState({ issueMode: "auth" });
	await assert.rejects(
		runTriage({ issue: 47, cwd: root, env }),
		/Bad credentials/,
	);

	setState({ issueMode: "not_found" });
	await assert.rejects(runTriage({ issue: 47, cwd: root, env }), /Not Found/);

	setState({ issueMode: "ok", aiMode: "invalid_json" });
	await assert.rejects(runTriage({ issue: 47, cwd: root, env }), /JSON/);

	setState({ issueMode: "ok", aiMode: "unknown_tier" });
	await assert.rejects(runTriage({ issue: 47, cwd: root, env }), /--tier/);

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
	await assert.rejects(
		runTriage({ issue: 47, cwd: root, env }),
		/GitHub リポジトリ.*特定できません/,
	);
});
