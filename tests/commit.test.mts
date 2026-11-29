import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	isBlockedCommitPath,
	parseCommitCliArgs,
	validateCommitMessage,
} from "../.mise/tasks/mdw/_lib/commit.mts";
import { run as runCommit } from "../.mise/tasks/mdw/commit.mts";

const project = fileURLToPath(new URL("..", import.meta.url));

function runCmd(args: string[], cwd: string, env = process.env) {
	const result = spawnSync(args[0], args.slice(1), {
		cwd,
		env,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

function createRepo(t: test.TestContext, { branch = "feat/demo" } = {}) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-commit-test-"));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const root = path.join(temp, "project");
	fs.mkdirSync(root);
	runCmd(["git", "init", "-q", "-b", "main"], root);
	runCmd(["git", "config", "commit.gpgsign", "false"], root);
	runCmd(["git", "config", "user.name", "Test User"], root);
	runCmd(["git", "config", "user.email", "test@example.com"], root);
	fs.cpSync(
		path.join(project, ".mise/tasks/mdw"),
		path.join(root, ".mise/tasks/mdw"),
		{ recursive: true },
	);
	fs.writeFileSync(path.join(root, "keep.txt"), "initial\n");
	fs.writeFileSync(path.join(root, "remove-me.txt"), "bye\n");
	runCmd(["git", "add", "."], root);
	runCmd(["git", "commit", "-q", "-m", "chore: initial"], root);
	if (branch !== "main") {
		runCmd(["git", "switch", "-q", "-c", branch], root);
	}
	return { temp, root };
}

test("Conventional Commits 形式・禁止パス・CLI 引数パースを単体検証する", () => {
	assert.equal(
		validateCommitMessage("feat(mdw): 新機能を追加する"),
		"feat(mdw): 新機能を追加する",
	);
	assert.equal(
		validateCommitMessage("docs: ドキュメントを更新する\n\n詳細な説明。"),
		"docs: ドキュメントを更新する\n\n詳細な説明。",
	);
	assert.equal(
		validateCommitMessage("fix(mdw): CRLF 正規化\r\n\r\n本文。"),
		"fix(mdw): CRLF 正規化\n\n本文。",
	);
	assert.throws(
		() => validateCommitMessage("機能追加"),
		/Conventional Commits/,
	);
	assert.throws(
		() => validateCommitMessage("unknown(mdw): テスト"),
		/Conventional Commits/,
	);
	assert.throws(
		() => validateCommitMessage("feat: 件名\n空行なし本文"),
		/空行/,
	);
	assert.throws(() => validateCommitMessage("   "), /空です/);
	assert.throws(() => validateCommitMessage("feat: bad\x00char"), /制御文字/);
	assert.throws(
		() => validateCommitMessage("feat: \r単独CRを含む"),
		/制御文字/,
	);

	assert.equal(isBlockedCommitPath(".env"), true);
	assert.equal(isBlockedCommitPath("sub/.env.local"), true);
	assert.equal(isBlockedCommitPath(".mdw/models.local.env"), true);
	assert.equal(isBlockedCommitPath(".reviews/merged.json"), true);
	assert.equal(isBlockedCommitPath(".worktree/a/b"), true);
	assert.equal(isBlockedCommitPath("src/app.mts"), false);

	assert.deepEqual(
		parseCommitCliArgs([
			"--message",
			"feat: test",
			"--dry-run",
			"a.txt",
			"dir/b c.txt",
		]),
		["a.txt", "dir/b c.txt"],
	);
	assert.deepEqual(parseCommitCliArgs(["--message=feat: x", "--", "-weird"]), [
		"-weird",
	]);
	assert.throws(() => parseCommitCliArgs(["--unknown"]), /不明なオプション/);
});

test("明示パス指定で対象のみコミットし、未指定の一時ファイルを巻き込まず、--dry-run と削除コミットとサブディレクトリ実行を検証する", async (t) => {
	const { root } = createRepo(t);
	const cleanEnv = { ...process.env, MISE_TRUSTED_CONFIG_PATHS: root };

	fs.mkdirSync(path.join(root, "sub"), { recursive: true });
	fs.writeFileSync(path.join(root, "sub/target.txt"), "hello\n");
	fs.writeFileSync(path.join(root, "temp-untracked.log"), "do not commit\n");

	// --dry-run はステージもコミットも行わず計画のみ返す。
	const headBefore = runCmd(["git", "rev-parse", "HEAD"], root);
	const dry = JSON.parse(
		runCmd(
			[
				"mise",
				"run",
				"mdw:commit",
				"--dry-run",
				"--message",
				"feat(sub): 対象ファイルを追加する",
				"sub/target.txt",
			],
			root,
			cleanEnv,
		),
	);
	assert.equal(dry.dry_run, true);
	assert.equal(dry.commit_sha, null);
	assert.deepEqual(dry.paths, ["sub/target.txt"]);
	assert.equal(runCmd(["git", "rev-parse", "HEAD"], root), headBefore);
	assert.equal(runCmd(["git", "diff", "--cached", "--name-only"], root), "");

	// サブディレクトリから相対パス指定・worktree 親階層の --message-file でコミットし、一時ファイルを巻き込まない。
	fs.writeFileSync(
		path.join(root, "parent-msg.txt"),
		"feat(sub): 対象ファイルを追加する\n",
	);
	const committed = await runCommit({
		cwd: path.join(root, "sub"),
		messageFile: "../parent-msg.txt",
		files: ["target.txt"],
	});
	assert.equal(committed.dry_run, false);
	assert.equal(committed.branch, "feat/demo");
	assert.deepEqual(committed.paths, ["sub/target.txt"]);
	assert.equal(
		runCmd(["git", "show", "--name-only", "--pretty=format:", "HEAD"], root),
		"sub/target.txt",
	);
	assert.equal(fs.existsSync(path.join(root, "temp-untracked.log")), true);
	assert.match(
		runCmd(["git", "status", "--porcelain"], root),
		/\?\? temp-untracked\.log/,
	);

	// ファイル削除のみの変更を明示パスでコミットできる。
	fs.rmSync(path.join(root, "remove-me.txt"));
	const deleted = await runCommit({
		cwd: root,
		message: "chore: 不要ファイルを削除する",
		files: ["remove-me.txt"],
	});
	assert.deepEqual(deleted.paths, ["remove-me.txt"]);
	assert.equal(
		runCmd(["git", "show", "--name-only", "--pretty=format:", "HEAD"], root),
		"remove-me.txt",
	);

	// --message-file で複数行メッセージを読み込んでコミットできる。
	fs.writeFileSync(path.join(root, "keep.txt"), "updated\n");
	fs.writeFileSync(
		path.join(root, "msg.txt"),
		"fix(mdw): 内容を更新する\n\n本文の詳細です。\n",
	);
	const fromFile = await runCommit({
		cwd: root,
		messageFile: "msg.txt",
		files: ["keep.txt"],
	});
	assert.equal(
		fromFile.message,
		"fix(mdw): 内容を更新する\n\n本文の詳細です。",
	);
	assert.equal(
		runCmd(["git", "log", "-1", "--pretty=%B"], root),
		"fix(mdw): 内容を更新する\n\n本文の詳細です。",
	);
});

test("--message 省略時に代替 AI CLI からメッセージを生成し、リトライや失敗時にインデックスを汚さない", async (t) => {
	const { temp, root } = createRepo(t);
	const bin = path.join(temp, "fake-ai");
	fs.mkdirSync(bin);
	const counterFile = path.join(temp, "count.txt");
	fs.writeFileSync(counterFile, "0");
	// 1 回目は不正形式を返し、2 回目で有効な Conventional Commits を返すリトライ検証用 CLI。
	fs.writeFileSync(
		path.join(bin, "agy"),
		`#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "models") { console.log("gemini-3.8-flash-medium"); process.exit(0); }
const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
const msg = n === 1 ? "invalid message without type" : "docs(readme): リトライ後に生成されたメッセージ";
process.stdout.write(JSON.stringify({ status: "SUCCESS", structured_output: { message: msg } }));
`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(path.join(root, "keep.txt"), "ai commit\n");
	runCmd(["git", "add", "keep.txt"], root);

	const env = {
		...process.env,
		PATH: `${bin}${path.delimiter}${process.env.PATH}`,
		MDW_COMMIT_PROVIDER: "agy",
		MDW_COMMIT_BILLING: "subscription",
		MDW_COMMIT_EFFORT: "medium",
	};
	delete env.MDW_COMMIT_MODEL;
	delete env.MDW_DEFAULT_MODEL;

	const result = await runCommit({ cwd: root, env });
	assert.equal(result.generated_message, true);
	assert.equal(
		result.message,
		"docs(readme): リトライ後に生成されたメッセージ",
	);
	assert.deepEqual(result.paths, ["keep.txt"]);
	assert.equal(fs.readFileSync(counterFile, "utf8"), "2");

	// 未追跡ファイルを明示指定して AI 生成するときに、新規ファイルの内容がプロンプトへ渡される。
	const promptLog = path.join(temp, "prompt.txt");
	fs.writeFileSync(
		path.join(bin, "agy"),
		`#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "models") { console.log("gemini-3.8-flash-medium"); process.exit(0); }
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(promptLog)}, stdin);
process.stdout.write(JSON.stringify({ status: "SUCCESS", structured_output: { message: "feat(new): 新規ファイルを追加する" } }));
`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(root, "brand-new.txt"),
		"UNIQUE_NEW_CONTENT_123\n",
	);
	const newFileCommit = await runCommit({
		cwd: root,
		files: ["brand-new.txt"],
		env,
	});
	assert.equal(newFileCommit.message, "feat(new): 新規ファイルを追加する");
	assert.match(fs.readFileSync(promptLog, "utf8"), /UNIQUE_NEW_CONTENT_123/);

	// 3 回すべて不正出力を返す CLI ではエラー終了し、未ステージファイルをステージして汚さない。
	fs.writeFileSync(
		path.join(bin, "agy"),
		'#!/usr/bin/env node\nif (process.argv[2] === "models") { console.log("gemini-3.8-flash-medium"); process.exit(0); } process.stdout.write(JSON.stringify({ status: "SUCCESS", structured_output: { message: "bad" } }));\n',
		{ mode: 0o755 },
	);
	fs.writeFileSync(path.join(root, "keep.txt"), "ai fail\n");
	await assert.rejects(
		runCommit({ cwd: root, files: ["keep.txt"], env }),
		/コミットメッセージを生成できません/,
	);
	assert.equal(runCmd(["git", "diff", "--cached", "--name-only"], root), "");
});

test("安全境界・異常系・pathspec 注入・事前ステージ混入・インデックス非汚染を検証する", async (t) => {
	const { temp, root: mainRoot } = createRepo(t, { branch: "main" });
	fs.writeFileSync(path.join(mainRoot, "keep.txt"), "on main\n");
	await assert.rejects(
		runCommit({
			cwd: mainRoot,
			message: "feat: main へ直接コミット",
			files: ["keep.txt"],
		}),
		/main ブランチ/,
	);

	// detached HEAD 拒否
	const headSha = runCmd(["git", "rev-parse", "HEAD"], mainRoot);
	runCmd(["git", "checkout", "-q", "--detach", headSha], mainRoot);
	await assert.rejects(
		runCommit({
			cwd: mainRoot,
			message: "feat: detached",
			files: ["keep.txt"],
		}),
		/detached HEAD/,
	);

	const { root } = createRepo(t);
	// 変更なし
	await assert.rejects(
		runCommit({ cwd: root, message: "chore: empty" }),
		/コミット対象の変更がありません/,
	);
	// 存在しないパスおよび Git pathspec magic / glob 注入を拒否する。
	for (const badPath of [
		"no-such-file.txt",
		":(top)",
		":(glob)**/*",
		"*.txt",
	]) {
		await assert.rejects(
			runCommit({
				cwd: root,
				message: "chore: bad pathspec",
				files: [badPath],
			}),
			/見つかりません/,
		);
	}

	// 作業ツリー外パス・外部を指すシンボリックリンク・壊れたシンボリックリンクを拒否する。
	const outside = path.join(temp, "outside.txt");
	fs.writeFileSync(outside, "secret\n");
	await assert.rejects(
		runCommit({ cwd: root, message: "chore: escape", files: [outside] }),
		/作業ツリー外/,
	);
	fs.symlinkSync(outside, path.join(root, "escape-link.txt"));
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: symlink escape",
			files: ["escape-link.txt"],
		}),
		/作業ツリー外/,
	);
	fs.rmSync(path.join(root, "escape-link.txt"));

	fs.symlinkSync(
		path.join(root, "nonexistent"),
		path.join(root, "dangling.txt"),
	);
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: dangling",
			files: ["dangling.txt"],
		}),
		/壊れたシンボリックリンク/,
	);
	fs.rmSync(path.join(root, "dangling.txt"));

	// --message-file の異常系（シンボリックリンク・外部パス・上限超過）を拒否する。
	fs.writeFileSync(path.join(root, "keep.txt"), "msg-file checks\n");
	fs.symlinkSync(outside, path.join(root, "msg-link.txt"));
	await assert.rejects(
		runCommit({ cwd: root, messageFile: "msg-link.txt", files: ["keep.txt"] }),
		/通常ファイル/,
	);
	fs.rmSync(path.join(root, "msg-link.txt"));
	await assert.rejects(
		runCommit({ cwd: root, messageFile: outside, files: ["keep.txt"] }),
		/作業ディレクトリ外/,
	);
	fs.writeFileSync(
		path.join(root, "huge-msg.txt"),
		"feat: " + "a".repeat(70000),
	);
	await assert.rejects(
		runCommit({ cwd: root, messageFile: "huge-msg.txt", files: ["keep.txt"] }),
		/サイズが上限/,
	);
	fs.rmSync(path.join(root, "huge-msg.txt"));

	// 不正メッセージ指定時に git add を実行せずインデックスを汚さない。
	await assert.rejects(
		runCommit({ cwd: root, message: "not conventional", files: ["keep.txt"] }),
		/Conventional Commits/,
	);
	assert.equal(runCmd(["git", "diff", "--cached", "--name-only"], root), "");

	// 明示パス指定時に指定外ファイルが事前ステージされている場合は拒否する。
	fs.writeFileSync(path.join(root, "other.txt"), "other\n");
	runCmd(["git", "add", "other.txt"], root);
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "feat: explicit only",
			files: ["keep.txt"],
		}),
		/指定外のファイルが既にステージ/,
	);
	runCmd(["git", "reset", "-q", "HEAD", "--", "other.txt"], root);
	fs.rmSync(path.join(root, "other.txt"));

	// 秘密ファイル（明示指定および事前ステージ済みの両方）を拒否する。
	fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
	await assert.rejects(
		runCommit({ cwd: root, message: "chore: env", files: [".env"] }),
		/コミット禁止対象/,
	);
	runCmd(["git", "add", "-f", ".env"], root);
	await assert.rejects(
		runCommit({ cwd: root, message: "chore: staged env" }),
		/秘密情報または保護対象/,
	);
	runCmd(["git", "reset", "-q", "HEAD", "--", ".env"], root);
	fs.rmSync(path.join(root, ".env"));

	// リネーム済みステージ（git mv）で移動先のみ明示指定した場合は、移動元削除の混入を防ぐため拒否する。
	runCmd(["git", "mv", "keep.txt", "renamed-keep.txt"], root);
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "refactor: リネーム先のみ指定",
			files: ["renamed-keep.txt"],
		}),
		/指定外のファイルが既にステージ/,
	);
	runCmd(["git", "reset", "-q", "--hard", "HEAD"], root);

	// ディレクトリ指定配下の外部シンボリックリンクも拒否する。
	fs.mkdirSync(path.join(root, "dir-escape"), { recursive: true });
	fs.symlinkSync(outside, path.join(root, "dir-escape/link.txt"));
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: dir symlink escape",
			files: ["dir-escape"],
		}),
		/作業ツリー外/,
	);
	fs.rmSync(path.join(root, "dir-escape"), { recursive: true, force: true });

	// --message と --message-file の同時指定を拒否する。
	fs.writeFileSync(path.join(root, "keep.txt"), "both\n");
	fs.writeFileSync(path.join(root, "msg.txt"), "chore: file\n");
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: inline",
			messageFile: "msg.txt",
			files: ["keep.txt"],
		}),
		/同時に指定できません/,
	);
});
