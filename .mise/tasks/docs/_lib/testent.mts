import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

export const excludedTestDirs = new Set([
	".git",
	"node_modules",
	".worktree",
	".reviews",
	"dist",
	"build",
	"coverage",
	".next",
	".nuxt",
]);

export const testentPattern = /\[(TE-[A-Z0-9]+(?:-[A-Z0-9]+)*)\]/g;
const testentSkipLinePattern = /\((?:skip|pending|対象外|保留)\)/i;
const defaultTestDirs = ["tests", "test", "__tests__", "e2e", "spec"];
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function hasControlChar(value: string) {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export function extractSpecTestents(lines: string[]) {
	const results: Array<{ id: string; skipped: boolean; line: number }> = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		for (const match of line.matchAll(testentPattern)) {
			const after = line.slice((match.index ?? 0) + match[0].length);
			results.push({
				id: match[1],
				skipped: testentSkipLinePattern.test(after),
				line: index + 1,
			});
		}
	}
	return results;
}

function globToRegExp(glob: string) {
	let regex = "^";
	for (let index = 0; index < glob.length; index++) {
		const ch = glob[index];
		if (ch === "*") {
			if (glob[index + 1] === "*") {
				if (glob[index + 2] === "/") {
					regex += "(?:.*/)?";
					index += 2;
				} else {
					regex += ".*";
					index++;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else {
			regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	regex += "$";
	return new RegExp(regex);
}

function toPosix(filePath: string) {
	return filePath.split(path.sep).join("/");
}

function walkDirectorySafe(
	root: string,
	currentDir: string,
	files: string[],
	errors: Array<{ path: string; message: string }>,
) {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(currentDir, { withFileTypes: true });
	} catch (exc) {
		errors.push({
			path: toPosix(path.relative(root, currentDir)) || ".",
			message: `ディレクトリを読み取れません: ${exc.message}`,
		});
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		const full = path.join(currentDir, entry.name);
		if (entry.isSymbolicLink()) {
			continue;
		}
		if (entry.isDirectory()) {
			if (excludedTestDirs.has(entry.name)) continue;
			walkDirectorySafe(root, full, files, errors);
			continue;
		}
		if (entry.isFile()) {
			files.push(full);
		}
	}
}

function assertSafeRelativeEntry(root: string, rawPattern: string) {
	const trimmed = rawPattern.trim();
	if (!trimmed) {
		throw new Error("MDW_TEST_GLOBS に空のパターンは指定できません");
	}
	if (hasControlChar(trimmed)) {
		throw new Error(`MDW_TEST_GLOBS に制御文字は使用できません: ${rawPattern}`);
	}
	if (trimmed.includes("\\") || path.posix.isAbsolute(trimmed)) {
		throw new Error(
			`MDW_TEST_GLOBS にはリポジトリ内の相対パスを指定してください: ${trimmed}`,
		);
	}
	const normalized = trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
	const segments = normalized.split("/");
	if (
		!normalized ||
		segments.some((seg) => !seg || seg === "." || seg === "..")
	) {
		throw new Error(`MDW_TEST_GLOBS に不正なパスが含まれています: ${trimmed}`);
	}
	// 固定プレフィックス部分にシンボリックリンクやルート外脱出がないか確認する。
	const realRoot = fs.realpathSync(root);
	let prefixDir = realRoot;
	for (const seg of segments) {
		if (seg.includes("*") || seg.includes("?")) break;
		prefixDir = path.join(prefixDir, seg);
		let stats: fs.Stats;
		try {
			stats = fs.lstatSync(prefixDir);
		} catch (exc) {
			if (exc?.code === "ENOENT") break;
			throw exc;
		}
		if (stats.isSymbolicLink()) {
			throw new Error(
				`MDW_TEST_GLOBS のパスにシンボリックリンクは使用できません: ${trimmed}`,
			);
		}
		const rel = path.relative(realRoot, prefixDir);
		if (
			!rel ||
			rel === ".." ||
			rel.startsWith(`..${path.sep}`) ||
			path.isAbsolute(rel)
		) {
			throw new Error(
				`MDW_TEST_GLOBS にリポジトリ外のパスは指定できません: ${trimmed}`,
			);
		}
	}
	return normalized;
}

function collectTestFiles(
	root: string,
	env: NodeJS.ProcessEnv,
	errors: Array<{ path: string; message: string }>,
) {
	const rawGlobs = env.MDW_TEST_GLOBS;
	if (rawGlobs !== undefined && rawGlobs !== null && rawGlobs.trim() !== "") {
		const patterns = rawGlobs
			.split(",")
			.map((item) => assertSafeRelativeEntry(root, item));
		const matched = new Set<string>();
		const allWalked: string[] = [];
		let walkedWholeRepo = false;

		for (const pattern of patterns) {
			if (!pattern.includes("*") && !pattern.includes("?")) {
				const target = path.join(root, pattern);
				if (!fs.existsSync(target)) continue;
				const stats = fs.lstatSync(target);
				if (stats.isSymbolicLink()) {
					throw new Error(
						`MDW_TEST_GLOBS の対象にシンボリックリンクは使用できません: ${pattern}`,
					);
				}
				if (stats.isFile()) {
					matched.add(target);
					continue;
				}
				if (stats.isDirectory()) {
					const dirFiles: string[] = [];
					walkDirectorySafe(root, target, dirFiles, errors);
					for (const file of dirFiles) matched.add(file);
					continue;
				}
			}
			if (!walkedWholeRepo) {
				walkDirectorySafe(root, root, allWalked, errors);
				walkedWholeRepo = true;
			}
			const regex = globToRegExp(pattern);
			for (const file of allWalked) {
				const rel = toPosix(path.relative(root, file));
				if (regex.test(rel)) matched.add(file);
			}
		}
		return [...matched].sort();
	}

	const collected: string[] = [];
	for (const dirName of defaultTestDirs) {
		const dir = path.join(root, dirName);
		if (!fs.existsSync(dir)) continue;
		const stats = fs.lstatSync(dir);
		if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
		walkDirectorySafe(root, dir, collected, errors);
	}
	return collected.sort();
}

export function validateTestents(
	root: string,
	specTestents: Map<string, { file: string; skipped: boolean }>,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const errors: Array<{ path: string; message: string }> = [];
	const testFiles = collectTestFiles(root, env, errors);
	const foundInTests = new Map<string, string>();

	for (const file of testFiles) {
		const rel = toPosix(path.relative(root, file));
		let buffer: Buffer;
		try {
			buffer = fs.readFileSync(file);
		} catch (exc) {
			errors.push({
				path: rel,
				message: `テストファイルを読み取れません: ${exc.message}`,
			});
			continue;
		}
		// 先頭 8KB に NUL バイトを含むバイナリーファイルはスキップする。
		if (buffer.subarray(0, 8192).includes(0)) continue;
		let text: string;
		try {
			text = decoder.decode(buffer);
		} catch {
			errors.push({
				path: rel,
				message: "テストファイルを UTF-8 として読み取れません",
			});
			continue;
		}
		for (const match of text.matchAll(testentPattern)) {
			const id = match[1];
			if (!foundInTests.has(id)) {
				foundInTests.set(id, rel);
			}
		}
	}

	for (const [id, info] of specTestents.entries()) {
		if (!info.skipped && !foundInTests.has(id)) {
			errors.push({
				path: info.file,
				message: `テストに紐づいていない testent ID です: ${id}`,
			});
		}
	}

	for (const [id, testRelPath] of foundInTests.entries()) {
		if (!specTestents.has(id)) {
			errors.push({
				path: testRelPath,
				message: `仕様書に定義されていない孤児 testent ID です: ${id}`,
			});
		}
	}

	return errors;
}
