import fs from "node:fs";
import path from "node:path";

const defaultMaxTextFileBytes = 65536;

// 作業ディレクトリ配下の通常ファイルのみを安全に UTF-8 テキストとして読み込む。
export function readSafeWorktreeTextFile(
	filePath: string,
	cwd: string,
	{
		flagName = "--file",
		label = "テキストファイル",
		maxBytes = defaultMaxTextFileBytes,
	} = {},
) {
	if (typeof filePath !== "string" || !filePath.trim()) {
		throw new Error(`${flagName} には空でないファイルパスを指定してください。`);
	}
	const base = fs.realpathSync(cwd);
	const resolved = path.resolve(base, filePath);
	let lstat: fs.Stats;
	try {
		lstat = fs.lstatSync(resolved);
	} catch {
		throw new Error(`${label}を読み取れません: ${filePath}`);
	}
	if (lstat.isSymbolicLink() || !lstat.isFile()) {
		throw new Error(
			`${flagName} には作業ディレクトリ配下の通常ファイルを指定してください。`,
		);
	}
	const realFile = fs.realpathSync(resolved);
	const relative = path.relative(base, realFile);
	if (
		!relative ||
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative)
	) {
		throw new Error(
			`${flagName} に作業ディレクトリ外のファイルは指定できません。`,
		);
	}
	if (lstat.size > maxBytes) {
		throw new Error(
			`${flagName} のサイズが上限（${maxBytes} バイト）を超えています。`,
		);
	}
	return fs.readFileSync(realFile, "utf8");
}
