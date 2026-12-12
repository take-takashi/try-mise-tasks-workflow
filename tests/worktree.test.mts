import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	formatDirtyStatusMessage,
	resolveCleanIgnoredPaths,
} from "../.mise/tasks/mdw/_lib/worktree.mts";
import { cleanupWorktree } from "../.mise/tasks/mdw/worktree/cleanup.mts";
import { createWorktree } from "../.mise/tasks/mdw/worktree/new.mts";

const project = fileURLToPath(new URL("..", import.meta.url));
function run(args, cwd, options = {}) {
	const result = spawnSync(args[0], args.slice(1), {
		cwd,
		encoding: "utf8",
		...options,
	});
	assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}
function fixture(t) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-worktree-test-"));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const bare = path.join(temp, "remote.git"),
		root = path.join(temp, "project");
	run(["git", "init", "--bare", "--initial-branch=main", bare], temp);
	run(["git", "clone", bare, root], temp);
	run(["git", "config", "commit.gpgsign", "false"], root);
	run(["git", "config", "user.name", "Test User"], root);
	run(["git", "config", "user.email", "test@example.com"], root);
	fs.writeFileSync(path.join(root, ".gitignore"), "/.worktree/\nignored.txt\n");
	fs.writeFileSync(path.join(root, "readme"), "initial\n");
	fs.cpSync(
		path.join(project, ".mise/tasks/mdw"),
		path.join(root, ".mise/tasks/mdw"),
		{ recursive: true },
	);
	run(["git", "add", "."], root);
	run(["git", "commit", "-m", "initial"], root);
	run(["git", "push", "-u", "origin", "main"], root);
	return { temp, bare, root };
}
function commit(root, file, text) {
	fs.writeFileSync(path.join(root, file), text);
	run(["git", "add", file], root);
	run(["git", "commit", "-m", "change"], root);
}
test("main の未プッシュのコミットを含めて作成し、重複時は別名を付ける", async (t) => {
	const { root } = fixture(t);
	commit(root, "local", "local\n");
	const expected = run(["git", "rev-parse", "main"], root);
	const a = await createWorktree({ cwd: root, branch: "feat/example" });
	const b = await createWorktree({ cwd: root, branch: "feat/example" });
	assert.equal(a.base_commit, expected);
	assert.equal(
		a.path,
		path.join(fs.realpathSync(root), ".worktree/feat-example"),
	);
	assert.equal(b.branch, "feat/example-2");
	assert.equal(run(["git", "rev-parse", "HEAD"], b.path), expected);
	await assert.rejects(
		createWorktree({ cwd: root, branch: "feat/../../escape" }),
	);
});
test("main の最新化、未コミット変更と履歴分岐の保護", async (t) => {
	const { temp, bare, root } = fixture(t);
	const other = path.join(temp, "other");
	run(["git", "clone", bare, other], temp);
	run(["git", "config", "commit.gpgsign", "false"], other);
	run(["git", "config", "user.name", "Test User"], other);
	run(["git", "config", "user.email", "test@example.com"], other);
	commit(other, "remote", "remote\n");
	run(["git", "push"], other);
	fs.writeFileSync(path.join(root, "local-untracked"), "keep");
	await assert.rejects(
		createWorktree({ cwd: root, branch: "fix/dirty" }),
		/未コミット/,
	);
	fs.rmSync(path.join(root, "local-untracked"));
	const created = await createWorktree({ cwd: root, branch: "fix/fresh" });
	assert.equal(created.base_commit, run(["git", "rev-parse", "HEAD"], other));
	commit(root, "local", "local\n");
	commit(other, "remote2", "remote2\n");
	run(["git", "push"], other);
	await assert.rejects(
		createWorktree({ cwd: root, branch: "fix/diverged" }),
		/分岐/,
	);
	assert.equal(fs.readFileSync(path.join(root, "local"), "utf8"), "local\n");
});
test("通常マージ後だけ対象を削除し、未追跡と無視されたファイルを保護する", async (t) => {
	const { root } = fixture(t);
	const item = await createWorktree({ cwd: root, branch: "feat/cleanup" });
	commit(item.path, "feature", "feature\n");
	assert.throws(
		() => cleanupWorktree({ cwd: root, target: item.path }),
		/マージ済み/,
	);
	run(["git", "merge", "--no-ff", item.branch, "-m", "merge"], root);
	fs.writeFileSync(path.join(item.path, "ignored.txt"), "keep");
	assert.throws(
		() => cleanupWorktree({ cwd: root, target: item.path }),
		/無視された/,
	);
	assert.equal(
		fs.readFileSync(path.join(item.path, "ignored.txt"), "utf8"),
		"keep",
	);
	fs.rmSync(path.join(item.path, "ignored.txt"));
	const output = cleanupWorktree({ cwd: root, target: item.path });
	assert.equal(output.removed, true);
	assert.equal(fs.existsSync(item.path), false);
	assert.notEqual(
		spawnSync(
			"git",
			["show-ref", "--verify", "--quiet", "refs/heads/feat/cleanup"],
			{ cwd: root },
		).status,
		0,
	);
});
test("squash マージを PR と差分の両方で確認する", async (t) => {
	const { temp, bare, root } = fixture(t);
	const item = await createWorktree({ cwd: root, branch: "feat/squashed" });
	commit(item.path, "feature", "feature\n");
	const head = run(["git", "rev-parse", "HEAD"], item.path);
	run(["git", "merge", "--squash", item.branch], root);
	run(["git", "commit", "-m", "squash"], root);
	const merge = run(["git", "rev-parse", "HEAD"], root);
	const fakebin = path.join(temp, "bin");
	fs.mkdirSync(fakebin);
	const response = JSON.stringify([
		{
			headRefOid: head,
			headRefName: item.branch,
			baseRefName: "main",
			mergedAt: "2026-01-01T00:00:00Z",
			mergeCommit: { oid: merge },
		},
	]);
	fs.writeFileSync(
		path.join(fakebin, "gh"),
		`#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(response)});\n`,
		{ mode: 0o755 },
	);
	run(
		[
			"git",
			"remote",
			"set-url",
			"origin",
			"https://github.com/example/project.git",
		],
		root,
	);
	run(
		[
			"git",
			"config",
			`url.${bare}.insteadOf`,
			"https://github.com/example/project.git",
		],
		root,
	);
	const previousPath = process.env.PATH;
	process.env.PATH = `${fakebin}${path.delimiter}${previousPath}`;
	try {
		assert.equal(
			cleanupWorktree({ cwd: root, target: item.path }).removed,
			true,
		);
	} finally {
		process.env.PATH = previousPath;
	}
});
test("コピーしたタスクを mise で検出し、指定された名前で実行する", (t) => {
	const { root } = fixture(t);
	const listed = JSON.parse(run(["mise", "tasks", "ls", "--json"], root));
	assert.ok(listed.some((item) => item.name === "mdw:worktree:new"));
	assert.ok(listed.some((item) => item.name === "mdw:worktree:cleanup"));
	const created = JSON.parse(
		run(
			["mise", "run", "mdw:worktree:new", "--branch", "feat/from-mise"],
			root,
		),
	);
	assert.equal(created.branch, "feat/from-mise");
	assert.ok(fs.existsSync(created.path));
});

test("自然文から Codex・Claude・agy の出力を使ってブランチ名を生成する", async (t) => {
	const { temp, root } = fixture(t);
	const bin = path.join(temp, "fake-ai");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "codex"),
		'#!/usr/bin/env node\nconst fs = require("node:fs"); const args = process.argv; if (args[2] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); } fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({branch:"feat/codex-name"}));\n',
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(bin, "claude"),
		'#!/usr/bin/env node\nif (process.argv[2] === "auth") { console.log(JSON.stringify({authMethod:"claude.ai"})); process.exit(0); } process.stdout.write(JSON.stringify({structured_output:{branch:"fix/claude-name"}}));\n',
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(bin, "agy"),
		'#!/usr/bin/env node\nif (process.argv[2] === "models") { console.log("gemini-3.8-flash-medium"); process.exit(0); } process.stdout.write(JSON.stringify({status:"SUCCESS",structured_output:{branch:"refactor/agy-name"}}));\n',
		{ mode: 0o755 },
	);
	const keys = ["PATH", "MDW_WORKTREE_PROVIDER", "MDW_WORKTREE_BILLING"];
	const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
	process.env.MDW_WORKTREE_BILLING = "subscription";
	try {
		process.env.MDW_WORKTREE_PROVIDER = "codex";
		assert.equal(
			(await createWorktree({ cwd: root, task: "名前を作る" })).branch,
			"feat/codex-name",
		);
		process.env.MDW_WORKTREE_PROVIDER = "claude";
		assert.equal(
			(await createWorktree({ cwd: root, task: "問題を修正する" })).branch,
			"fix/claude-name",
		);
		process.env.MDW_WORKTREE_PROVIDER = "agy";
		assert.equal(
			(await createWorktree({ cwd: root, task: "構成を整理する" })).branch,
			"refactor/agy-name",
		);
	} finally {
		for (const key of keys) {
			if (old[key] === undefined) delete process.env[key];
			else process.env[key] = old[key];
		}
	}
});

test("リモートに同じ名前のブランチがある場合も別名を選ぶ", async (t) => {
	const { root } = fixture(t);
	run(["git", "push", "origin", "main:refs/heads/feat/remote-only"], root);
	const created = await createWorktree({
		cwd: root,
		branch: "feat/remote-only",
	});
	assert.equal(created.branch, "feat/remote-only-2");
});

test("squash マージ後に追加されたコミットは削除しない", async (t) => {
	const { temp, bare, root } = fixture(t);
	const item = await createWorktree({
		cwd: root,
		branch: "fix/changed-after-merge",
	});
	commit(item.path, "feature", "feature\n");
	const mergedHead = run(["git", "rev-parse", "HEAD"], item.path);
	run(["git", "merge", "--squash", item.branch], root);
	run(["git", "commit", "-m", "squash"], root);
	const merge = run(["git", "rev-parse", "HEAD"], root);
	commit(item.path, "later", "keep\n");
	const bin = path.join(temp, "bin");
	fs.mkdirSync(bin);
	const response = JSON.stringify([
		{
			headRefOid: mergedHead,
			headRefName: item.branch,
			baseRefName: "main",
			mergedAt: "2026-01-01T00:00:00Z",
			mergeCommit: { oid: merge },
		},
	]);
	fs.writeFileSync(
		path.join(bin, "gh"),
		`#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(response)});\n`,
		{ mode: 0o755 },
	);
	run(
		[
			"git",
			"remote",
			"set-url",
			"origin",
			"https://github.com/example/project.git",
		],
		root,
	);
	run(
		[
			"git",
			"config",
			`url.${bare}.insteadOf`,
			"https://github.com/example/project.git",
		],
		root,
	);
	const previousPath = process.env.PATH;
	process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
	try {
		assert.throws(
			() => cleanupWorktree({ cwd: root, target: item.path }),
			/マージ済み/,
		);
		assert.equal(
			fs.readFileSync(path.join(item.path, "later"), "utf8"),
			"keep\n",
		);
	} finally {
		process.env.PATH = previousPath;
	}
});

test("dirty 停止時に種別ごとのパス一覧と件数上限省略を表示し、空白・非 ASCII パスも扱う", async (t) => {
	const { root } = fixture(t);
	const item = await createWorktree({ cwd: root, branch: "feat/dirty-report" });
	commit(item.path, "feature", "feature\n");
	run(["git", "merge", "--no-ff", item.branch, "-m", "merge"], root);

	// 未コミット・未追跡（空白・日本語あり）・無視対象を同時に作る。
	fs.writeFileSync(path.join(item.path, "readme"), "modified\n");
	fs.writeFileSync(path.join(item.path, "メモ file.txt"), "untracked\n");
	fs.writeFileSync(path.join(item.path, "ignored.txt"), "ignored\n");
	fs.mkdirSync(path.join(item.path, ".reviews"), { recursive: true });
	fs.writeFileSync(
		path.join(item.path, ".reviews/.gitignore"),
		"# Created by MDW\n*\n",
	);
	fs.writeFileSync(path.join(item.path, ".reviews/merged.json"), "{}\n");

	assert.throws(
		() => cleanupWorktree({ cwd: root, target: item.path }),
		(error: Error) => {
			assert.match(error.message, /未コミット（1 件）: readme/);
			assert.match(error.message, /未追跡（1 件）: メモ file\.txt/);
			assert.match(error.message, /無視対象（\d+ 件）:.*ignored\.txt/);
			assert.match(error.message, /\.reviews/);
			return true;
		},
	);

	// 25 件のパスがある場合は 20 件で切り詰め「... 他 5 件」を表示する。
	const many = Array.from({ length: 25 }, (_, i) => `file-${i + 1}.txt`);
	const msg = formatDirtyStatusMessage({
		uncommitted: [],
		untracked: many,
		ignored: [],
	});
	assert.match(msg, /未追跡（25 件）:/);
	assert.match(msg, /\.\.\. 他 5 件/);
});

test("明示許可した ignored 生成物（.reviews・node_modules・ネスト・ワイルドカード）をマージ済み確認後に掃除できる", async (t) => {
	const { root } = fixture(t);
	fs.appendFileSync(
		path.join(root, ".gitignore"),
		"node_modules/\napps/client/dist/\npackages/*/dist/\n.env.local\n",
	);
	run(["git", "add", ".gitignore"], root);
	run(["git", "commit", "-m", "update gitignore"], root);
	run(["git", "push", "origin", "main"], root);

	const item = await createWorktree({
		cwd: root,
		branch: "feat/clean-artifacts",
	});
	commit(item.path, "feature", "feature\n");

	// 生成物を作る（.reviews は自己無視 .gitignore 形式）。
	fs.mkdirSync(path.join(item.path, ".reviews"), { recursive: true });
	fs.writeFileSync(
		path.join(item.path, ".reviews/.gitignore"),
		"# Created by MDW\n*\n",
	);
	fs.writeFileSync(path.join(item.path, ".reviews/merged.json"), "{}\n");
	fs.mkdirSync(path.join(item.path, "node_modules/pkg"), { recursive: true });
	fs.writeFileSync(path.join(item.path, "node_modules/pkg/index.js"), "1\n");
	fs.mkdirSync(path.join(item.path, "apps/client/dist"), { recursive: true });
	fs.writeFileSync(path.join(item.path, "apps/client/dist/app.js"), "2\n");
	fs.mkdirSync(path.join(item.path, "packages/ui/dist"), { recursive: true });
	fs.writeFileSync(path.join(item.path, "packages/ui/dist/ui.js"), "3\n");

	const allowEnv = {
		...process.env,
		MDW_WORKTREE_CLEANUP_IGNORED:
			"node_modules,apps/client/dist,packages/*/dist,nonexistent-dir",
	};

	// 未マージ時は掃除オプションがあっても生成物を削除せずエラーになる。
	assert.throws(
		() =>
			cleanupWorktree({
				cwd: root,
				target: item.path,
				cleanReviews: true,
				env: allowEnv,
			}),
		/マージ済み/,
	);
	assert.equal(
		fs.existsSync(path.join(item.path, ".reviews/merged.json")),
		true,
	);
	assert.equal(
		fs.existsSync(path.join(item.path, "node_modules/pkg/index.js")),
		true,
	);

	// マージ後、未許可の .env.local が残っている場合は許可済み生成物も含めて削除しない。
	run(["git", "merge", "--no-ff", item.branch, "-m", "merge"], root);
	fs.writeFileSync(path.join(item.path, ".env.local"), "SECRET=1\n");
	assert.throws(
		() =>
			cleanupWorktree({
				cwd: root,
				target: item.path,
				cleanReviews: true,
				env: allowEnv,
			}),
		/\.env\.local/,
	);
	assert.equal(fs.existsSync(path.join(item.path, ".env.local")), true);
	assert.equal(
		fs.existsSync(path.join(item.path, ".reviews/merged.json")),
		true,
	);
	fs.rmSync(path.join(item.path, ".env.local"));

	// --dry-run では削除せず掃除予定パスを返す。
	const dry = cleanupWorktree({
		cwd: root,
		target: item.path,
		cleanReviews: true,
		dryRun: true,
		env: allowEnv,
	});
	assert.equal(dry.removed, false);
	assert.equal(dry.dry_run, true);
	assert.ok(dry.cleaned_ignored.length >= 4);
	assert.equal(
		fs.existsSync(path.join(item.path, ".reviews/merged.json")),
		true,
	);

	// mise CLI 経由（--clean-reviews + MDW_WORKTREE_CLEANUP_IGNORED）で正常に掃除＆削除できる。
	const cleaned = JSON.parse(
		run(
			["mise", "run", "mdw:worktree:cleanup", "--clean-reviews", item.path],
			root,
			{
				env: {
					...allowEnv,
					MISE_TRUSTED_CONFIG_PATHS: root,
				},
			},
		),
	);
	assert.equal(cleaned.removed, true);
	assert.ok(cleaned.cleaned_ignored.length >= 4);
	assert.equal(fs.existsSync(item.path), false);
});

test("不正な掃除パス指定およびシンボリックリンク経由の削除を拒否する", async (t) => {
	const { temp, root } = fixture(t);
	fs.appendFileSync(path.join(root, ".gitignore"), "linkdir\nlinked-parent\n");
	run(["git", "add", ".gitignore"], root);
	run(["git", "commit", "-m", "ignore symlink targets"], root);
	run(["git", "push", "origin", "main"], root);

	// resolveCleanIgnoredPaths の異常系。
	for (const bad of [
		"../outside",
		"/abs/path",
		".git",
		".git/hooks",
		"*",
		"packages/**/dist",
		"dist*",
		".reviews,",
		"bad\u0007path",
	]) {
		assert.throws(() => resolveCleanIgnoredPaths({ cleanIgnored: bad }));
	}
	assert.throws(
		() =>
			resolveCleanIgnoredPaths({
				cleanIgnored: "",
				env: { MDW_WORKTREE_CLEANUP_IGNORED: ".reviews" },
			}),
		/--clean-ignored/,
	);

	// シンボリックリンクを無視対象ディレクトリとして置いた場合、リンク先を消さず拒否する。
	const outsideDir = path.join(temp, "outside-secret");
	fs.mkdirSync(outsideDir);
	fs.writeFileSync(path.join(outsideDir, "keep.txt"), "important\n");

	const item = await createWorktree({
		cwd: root,
		branch: "feat/symlink-guard",
	});
	commit(item.path, "feature", "feature\n");
	run(["git", "merge", "--no-ff", item.branch, "-m", "merge"], root);
	fs.symlinkSync(outsideDir, path.join(item.path, "linkdir"));

	assert.throws(
		() =>
			cleanupWorktree({
				cwd: root,
				target: item.path,
				cleanIgnored: "linkdir",
			}),
		/シンボリックリンク/,
	);
	assert.equal(
		fs.readFileSync(path.join(outsideDir, "keep.txt"), "utf8"),
		"important\n",
	);
});

test("MDW_WORKTREE_SETUP_CMD の実行・未設定・--no-setup・失敗時残存・タイムアウト・不正設定を検証する", async (t) => {
	const { root } = fixture(t);

	// 1. 未設定および空白のみの場合はセットアップを実行せず成功する。
	const unsetEnv = { ...process.env };
	delete unsetEnv.MDW_WORKTREE_SETUP_CMD;
	const unsetResult = await createWorktree({
		cwd: root,
		branch: "feat/setup-unset",
		env: unsetEnv,
	});
	assert.deepEqual(unsetResult.setup, {
		executed: false,
		skipped: false,
		command: null,
	});

	const blankResult = await createWorktree({
		cwd: root,
		branch: "feat/setup-blank",
		env: { ...unsetEnv, MDW_WORKTREE_SETUP_CMD: "   \t  " },
	});
	assert.deepEqual(blankResult.setup, {
		executed: false,
		skipped: false,
		command: null,
	});

	// 2. MDW_WORKTREE_SETUP_CMD 設定時は新しい worktree を cwd として実行される（関数・CLI 両方）。
	const setupCmd =
		'node -e \'require("node:fs").writeFileSync("setup.marker", process.cwd())\'';
	const setupEnv = { ...unsetEnv, MDW_WORKTREE_SETUP_CMD: setupCmd };
	const executed = await createWorktree({
		cwd: root,
		branch: "feat/setup-run",
		env: setupEnv,
	});
	assert.deepEqual(executed.setup, {
		executed: true,
		skipped: false,
		command: setupCmd,
	});
	assert.equal(
		fs.readFileSync(path.join(executed.path, "setup.marker"), "utf8"),
		fs.realpathSync(executed.path),
	);

	const cliExecuted = JSON.parse(
		run(
			["mise", "run", "mdw:worktree:new", "--branch", "feat/setup-cli"],
			root,
			{
				env: {
					...setupEnv,
					MISE_TRUSTED_CONFIG_PATHS: root,
				},
			},
		),
	);
	assert.deepEqual(cliExecuted.setup, {
		executed: true,
		skipped: false,
		command: setupCmd,
	});
	assert.equal(
		fs.readFileSync(path.join(cliExecuted.path, "setup.marker"), "utf8"),
		fs.realpathSync(cliExecuted.path),
	);

	// 3. --no-setup 指定時は MDW_WORKTREE_SETUP_CMD があっても実行をスキップする（関数・CLI 両方）。
	const skipped = await createWorktree({
		cwd: root,
		branch: "feat/setup-skip",
		noSetup: true,
		env: setupEnv,
	});
	assert.deepEqual(skipped.setup, {
		executed: false,
		skipped: true,
		command: setupCmd,
	});
	assert.equal(fs.existsSync(path.join(skipped.path, "setup.marker")), false);

	const cliSkipped = JSON.parse(
		run(
			[
				"mise",
				"run",
				"mdw:worktree:new",
				"--branch",
				"feat/setup-cli-skip",
				"--no-setup",
			],
			root,
			{
				env: {
					...setupEnv,
					MISE_TRUSTED_CONFIG_PATHS: root,
				},
			},
		),
	);
	assert.deepEqual(cliSkipped.setup, {
		executed: false,
		skipped: true,
		command: setupCmd,
	});
	assert.equal(
		fs.existsSync(path.join(cliSkipped.path, "setup.marker")),
		false,
	);

	// 4. セットアップ失敗時は worktree パス・終了コード・出力抜粋を示し、worktree を残す。
	const failedBranchPath = path.join(
		fs.realpathSync(root),
		".worktree/fix-setup-fail",
	);
	await assert.rejects(
		createWorktree({
			cwd: root,
			branch: "fix/setup-fail",
			env: {
				...unsetEnv,
				MDW_WORKTREE_SETUP_CMD:
					"node -e 'console.error(\"setup boom\"); process.exit(2)'",
			},
		}),
		(error: Error) => {
			assert.match(error.message, /終了コード 2/);
			assert.match(error.message, /setup boom/);
			assert.ok(error.message.includes(failedBranchPath));
			return true;
		},
	);
	assert.equal(fs.existsSync(failedBranchPath), true);

	// 5. MDW_WORKTREE_TIMEOUT_SECONDS でタイムアウトした場合はエラーとなり worktree を残す。
	const timedOutPath = path.join(
		fs.realpathSync(root),
		".worktree/fix-setup-timeout",
	);
	await assert.rejects(
		createWorktree({
			cwd: root,
			branch: "fix/setup-timeout",
			env: {
				...unsetEnv,
				MDW_WORKTREE_TIMEOUT_SECONDS: "1",
				MDW_WORKTREE_SETUP_CMD: 'node -e "setTimeout(() => {}, 5000)"',
			},
		}),
		(error: Error) => {
			assert.match(error.message, /タイムアウト/);
			assert.ok(error.message.includes(timedOutPath));
			return true;
		},
	);
	assert.equal(fs.existsSync(timedOutPath), true);

	// 6. MDW_WORKTREE_TIMEOUT_SECONDS が不正値の場合は worktree を作成する前にエラーになる。
	const invalidTimeoutPath = path.join(
		fs.realpathSync(root),
		".worktree/fix-invalid-timeout",
	);
	await assert.rejects(
		createWorktree({
			cwd: root,
			branch: "fix/invalid-timeout",
			env: {
				...unsetEnv,
				MDW_WORKTREE_TIMEOUT_SECONDS: "0",
				MDW_WORKTREE_SETUP_CMD: "true",
			},
		}),
		/MDW_WORKTREE_TIMEOUT_SECONDS/,
	);
	assert.equal(fs.existsSync(invalidTimeoutPath), false);

	// 7. MDW_WORKTREE_SETUP_CMD に NUL 文字が含まれる場合はエラーになる。
	const nulPath = path.join(fs.realpathSync(root), ".worktree/fix-invalid-nul");
	await assert.rejects(
		createWorktree({
			cwd: root,
			branch: "fix/invalid-nul",
			env: {
				...unsetEnv,
				MDW_WORKTREE_SETUP_CMD: "echo\u0000bad",
			},
		}),
		/NUL/,
	);
	assert.equal(fs.existsSync(nulPath), false);
});
