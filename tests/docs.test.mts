import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
function setup(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-docs-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.cpSync(
		path.join(project, ".mise/tasks/docs"),
		path.join(root, ".mise/tasks/docs"),
		{ recursive: true },
	);
	const env = { ...process.env, MISE_YES: "1" };
	delete env.MISE_ORIGINAL_CWD;
	const run = (args, cwd = root) =>
		spawnSync("mise", args, { cwd, env, encoding: "utf8" });
	return { root, run };
}

test("コピーしたDocsタスクを検出し、ADRを作成、検索、検証する", (t) => {
	const { root, run } = setup(t);
	const listing = run(["tasks", "ls", "--json"]);
	assert.equal(listing.status, 0, listing.stderr);
	const names = new Set(JSON.parse(listing.stdout).map((item) => item.name));
	for (const name of ["docs:new", "docs:search", "docs:validate"])
		assert.ok(names.has(name));
	assert.ok(![...names].some((name) => name.startsWith("docs:_lib:")));
	const help = run(["run", "docs:new", "--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /<type>/);
	assert.match(help.stdout, /<title>/);
	const created = run(["run", "docs:new", "adr", "日本語の設計判断"]);
	assert.equal(created.status, 0, created.stderr);
	const document = JSON.parse(created.stdout).document;
	assert.equal(document.id, "ADR-0001");
	assert.match(
		fs.readFileSync(path.join(root, document.path), "utf8"),
		/日本語の設計判断/,
	);
	const second = run(["run", "docs:new", "adr", "二件目"]);
	assert.equal(JSON.parse(second.stdout).document.id, "ADR-0002");
	fs.appendFileSync(
		path.join(root, "docs/decisions/0002.md"),
		"\n[[ADR-0001]]\n",
	);
	const found = run(["run", "docs:search", "日本語"], path.join(root, "docs"));
	assert.equal(found.status, 0, found.stderr);
	assert.equal(JSON.parse(found.stdout).documents[0].path, document.path);
	assert.deepEqual(
		JSON.parse(run(["run", "docs:search", "見つからない語句"]).stdout)
			.documents,
		[],
	);
	fs.appendFileSync(path.join(root, document.path), "\nStraße と ﬃ と ς\n");
	for (const query of ["STRASSE", "FFI", "Σ"]) {
		const match = run(["run", "docs:search", query]);
		assert.equal(match.status, 0, match.stderr);
		assert.equal(JSON.parse(match.stdout).documents[0].id, "ADR-0001");
	}
	const valid = run(["run", "docs:validate"]);
	assert.equal(valid.status, 0, valid.stderr);
	assert.equal(JSON.parse(valid.stdout).checked, 2);
});

test("不正な入力、重複ID、壊れたメタデータと参照を報告する", (t) => {
	const { root, run } = setup(t);
	const invalid = run(["run", "docs:new", "other", "題名"]);
	assert.notEqual(invalid.status, 0);
	assert.equal(JSON.parse(invalid.stdout).ok, false);
	assert.ok(!fs.existsSync(path.join(root, "docs")));
	assert.equal(run(["run", "docs:new", "adr", "判断"]).status, 0);
	const original = path.join(root, "docs/decisions/0001.md");
	fs.writeFileSync(
		path.join(root, "docs/decisions/0001-copy.md"),
		fs.readFileSync(original, "utf8") + "\n[[ADR-9999]]\n",
	);
	fs.writeFileSync(
		path.join(root, "docs/decisions/0002.md"),
		"---\nnot json\n---\n",
	);
	const result = run(["run", "docs:validate"]);
	assert.notEqual(result.status, 0);
	const errors = JSON.parse(result.stdout)
		.errors.map((item) => item.message)
		.join("\n");
	assert.match(errors, /重複/);
	assert.match(errors, /参照先/);
	assert.match(errors, /JSON/);
});

// 本リポジトリ自身の docs:validate が tests/docs.test.mts を走査した際に誤検知しないよう、
// テスト用の TE ID タグ文字列は動的に組み立てる。
const teTag = (suffix: string) => `[${"TE"}-${suffix}]`;

test("docs/specs の機能ツリー作成・横断検索・相互参照・testent 紐づけ検証を検証する", (t) => {
	const { root, run } = setup(t);

	// ADR とネストした機能ツリーの Spec を作成する。
	assert.equal(run(["run", "docs:new", "adr", "基盤設計"]).status, 0);
	const specRes = run([
		"run",
		"docs:new",
		"spec",
		"8方向移動と角抜け",
		"--path",
		"core/movement",
		"--tags",
		"core,movement",
	]);
	assert.equal(specRes.status, 0, specRes.stderr);
	const specDoc = JSON.parse(specRes.stdout).document;
	assert.equal(specDoc.id, "SPEC-CORE-MOVEMENT");
	assert.equal(specDoc.path, "docs/specs/core/movement/spec.md");
	assert.deepEqual(specDoc.tags, ["core", "movement"]);

	// 別階層の Spec を作成し、相互参照 [[ADR-0001]] / [[SPEC-CORE-MOVEMENT]] と testent を定義する。
	const uiSpecRes = run([
		"run",
		"docs:new",
		"spec",
		"HUD 表示",
		"--path",
		"ui/hud.md",
		"--id",
		"SPEC-HUD",
		"--tags",
		"UI",
	]);
	assert.equal(uiSpecRes.status, 0, uiSpecRes.stderr);
	const uiSpecPath = path.join(root, "docs/specs/ui/hud.md");
	fs.writeFileSync(
		uiSpecPath,
		[
			"---",
			JSON.stringify({
				id: "SPEC-HUD",
				type: "spec",
				title: "HUD 表示",
				tags: ["UI"],
			}),
			"---",
			"",
			"# HUD 表示",
			"",
			"関連: [[ADR-0001]], [[SPEC-CORE-MOVEMENT]]",
			"",
			`- ${teTag("HUD-001")} 正常系: HP バーを表示できる`,
			`- ${teTag("HUD-002")} (対象外) 将来対応`,
			"",
		].join("\n"),
	);

	// テストファイルに testent ID を記載する。
	fs.mkdirSync(path.join(root, "tests/unit"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "tests/unit/movement.test.ts"),
		`// ${teTag("CORE-MOVEMENT-001")} ${teTag("CORE-MOVEMENT-002")}\n`,
	);
	fs.writeFileSync(
		path.join(root, "tests/unit/hud.test.ts"),
		`// ${teTag("HUD-001")}\n`,
	);

	// docs:validate が正常終了すること（対象外の TE-HUD-002 は未実装でも通過する）。
	const valid = run(["run", "docs:validate"]);
	assert.equal(valid.status, 0, valid.stderr);
	assert.equal(JSON.parse(valid.stdout).checked, 3);

	// docs:search のクエリ省略一覧・--type・--tag（大文字小文字無視）・--path 絞り込み。
	const allList = JSON.parse(run(["run", "docs:search"]).stdout);
	assert.equal(allList.documents.length, 3);
	const onlySpecs = JSON.parse(
		run(["run", "docs:search", "--type", "spec"]).stdout,
	);
	assert.equal(onlySpecs.documents.length, 2);
	const byTag = JSON.parse(run(["run", "docs:search", "--tag", "ui"]).stdout);
	assert.deepEqual(
		byTag.documents.map((d: { id: string }) => d.id),
		["SPEC-HUD"],
	);
	const byPath = JSON.parse(
		run(["run", "docs:search", "--path", "core/"]).stdout,
	);
	assert.deepEqual(
		byPath.documents.map((d: { id: string }) => d.id),
		["SPEC-CORE-MOVEMENT"],
	);

	// MDW_TEST_GLOBS でカスタムテスト配置先を指定し、node_modules 等の除外ディレクトリは無視されること。
	fs.mkdirSync(path.join(root, "custom-specs"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "custom-specs/all.spec.ts"),
		`// ${teTag("CORE-MOVEMENT-001")} ${teTag("CORE-MOVEMENT-002")} ${teTag("HUD-001")}\n`,
	);
	fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "node_modules/pkg/bad.test.js"),
		`// ${teTag("ORPHAN-999")}\n`,
	);
	const customEnv = {
		...process.env,
		MISE_YES: "1",
		MDW_TEST_GLOBS: "custom-specs/**/*.spec.ts",
	};
	const customValidate = spawnSync("mise", ["run", "docs:validate"], {
		cwd: root,
		env: customEnv,
		encoding: "utf8",
	});
	assert.equal(customValidate.status, 0, customValidate.stderr);
});

test("docs/specs と testent の異常系・境界値・トラバーサル・UTF-8 障害を検知する", (t) => {
	const { root, run } = setup(t);

	// パストラバーサルとシンボリックリンク脱出を拒否する。
	for (const badPath of ["../outside", "/abs/path", "core/../bad", ".git/x"]) {
		const res = run(["run", "docs:new", "spec", "不正パス", "--path", badPath]);
		assert.notEqual(res.status, 0);
		assert.equal(JSON.parse(res.stdout).ok, false);
	}

	const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-docs-out-"));
	t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, "docs/specs"), { recursive: true });
	fs.symlinkSync(outsideDir, path.join(root, "docs/specs/linked"));
	const symCreate = run([
		"run",
		"docs:new",
		"spec",
		"シンボリックリンク",
		"--path",
		"linked/test",
	]);
	assert.notEqual(symCreate.status, 0);
	fs.rmSync(path.join(root, "docs/specs/linked"));

	// 重複 TE ID・未紐づけ TE ID・孤児 TE ID・切れた [[SPEC-...]] 参照・未知メタ項目・不正 UTF-8 を検知する。
	fs.mkdirSync(path.join(root, "docs/specs/a"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "docs/specs/a/spec.md"),
		[
			"---",
			JSON.stringify({ id: "SPEC-A", type: "spec", title: "A", extra: 1 }),
			"---",
			"",
			`- ${teTag("A-001")}`,
			"",
		].join("\n"),
	);
	fs.mkdirSync(path.join(root, "docs/specs/b"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "docs/specs/b/spec.md"),
		[
			"---",
			JSON.stringify({ id: "SPEC-B", type: "spec", title: "B" }),
			"---",
			"",
			"[[SPEC-MISSING]]",
			`- ${teTag("B-001")}`,
			`- ${teTag("B-001")}`,
			"",
		].join("\n"),
	);
	fs.mkdirSync(path.join(root, "tests"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "tests/sample.test.ts"),
		`// ${teTag("ORPHAN-001")}\n`,
	);
	fs.writeFileSync(
		path.join(root, "tests/broken.test.ts"),
		Buffer.from([0xff, 0xfe, 0xfd]),
	);

	const invalid = run(["run", "docs:validate"]);
	assert.notEqual(invalid.status, 0);
	const messages = JSON.parse(invalid.stdout)
		.errors.map((e: { message: string }) => e.message)
		.join("\n");
	assert.match(messages, /未知の項目/);
	assert.match(messages, /参照先/);
	assert.match(messages, /testent ID が重複/);
	assert.match(messages, /テストに紐づいていない testent ID/);
	assert.match(messages, /孤児 testent ID/);
	assert.match(messages, /UTF-8/);
});
