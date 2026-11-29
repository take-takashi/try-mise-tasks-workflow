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

	// サブディレクトリから相対パス指定でコミットし、一時ファイルを巻き込まない。
	const committed = await runCommit({
		cwd: path.join(root, "sub"),
		message: "feat(sub): 対象ファイルを追加する",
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

test("--message 省略時に代替 AI CLI からメッセージを生成してコミットする", async (t) => {
	const { temp, root } = createRepo(t);
	const bin = path.join(temp, "fake-ai");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "agy"),
		'#!/usr/bin/env node\nif (process.argv[2] === "models") { console.log("gemini-3.8-flash-medium"); process.exit(0); } process.stdout.write(JSON.stringify({status:"SUCCESS",structured_output:{message:"docs(readme): 自動生成されたメッセージで更新する"}}));\n',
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
		"docs(readme): 自動生成されたメッセージで更新する",
	);
	assert.deepEqual(result.paths, ["keep.txt"]);
});

test("main ブランチ・変更なし・存在しないパス・外部パス・秘密ファイル・同時指定を拒否する", async (t) => {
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

	const { root } = createRepo(t);
	// 変更なし
	await assert.rejects(
		runCommit({ cwd: root, message: "chore: empty" }),
		/コミット対象の変更がありません/,
	);
	// 存在しないパス
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: missing",
			files: ["no-such-file.txt"],
		}),
		/見つかりません/,
	);
	// 作業ツリー外パス
	const outside = path.join(temp, "outside.txt");
	fs.writeFileSync(outside, "secret\n");
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: escape",
			files: [outside],
		}),
		/作業ツリー外/,
	);
	// 秘密ファイル
	fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
	await assert.rejects(
		runCommit({
			cwd: root,
			message: "chore: env",
			files: [".env"],
		}),
		/コミット禁止対象/,
	);
	// --message と --message-file の同時指定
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
