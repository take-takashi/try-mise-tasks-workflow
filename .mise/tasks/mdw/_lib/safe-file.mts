import fs from "node:fs";
import path from "node:path";

const defaultMaxTextFileBytes = 65536;

export function isSensitiveWorktreePath(relativePath: string) {
	const normalized = relativePath.replace(/\\/g, "/").toLowerCase();
	const segments = normalized.split("/").filter(Boolean);
	if (segments.includes(".git")) return true;
	const base = segments.at(-1) ?? "";
	if (
		base === ".env" ||
		base.startsWith(".env.") ||
		base === ".envrc" ||
		base.endsWith(".local.env")
	) {
		return true;
	}
	if (
		/^\.?mise(?:\.[^/]+)?\.local\.toml$/.test(base) ||
		/^config(?:\.[^/]+)?\.local\.toml$/.test(base)
	) {
		return true;
	}
	if (
		normalized === ".mdw/models.local.env" ||
		normalized.endsWith("/.mdw/models.local.env")
	) {
		return true;
	}
	return false;
}

// 作業ディレクトリ（または指定したルート境界）配下の通常ファイルのみを安全に UTF-8 テキストとして読み込む。
export function readSafeWorktreeTextFile(
	filePath: string,
	cwd: string,
	{
		rootDir = cwd,
		flagName = "--file",
		label = "テキストファイル",
		maxBytes = defaultMaxTextFileBytes,
	} = {},
) {
	if (typeof filePath !== "string" || !filePath.trim()) {
		throw new Error(`${flagName} には空でないファイルパスを指定してください。`);
	}
	const resolveBase = fs.realpathSync(cwd);
	const boundaryBase = fs.realpathSync(rootDir);
	const resolved = path.resolve(resolveBase, filePath);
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
	const relative = path.relative(boundaryBase, realFile);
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
	if (isSensitiveWorktreePath(relative)) {
		throw new Error(
			`${flagName} に機密ファイルや内部ファイルは指定できません: ${filePath}`,
		);
	}
	if (lstat.size > maxBytes) {
		throw new Error(
			`${flagName} のサイズが上限（${maxBytes} バイト）を超えています。`,
		);
	}
	return fs.readFileSync(realFile, "utf8");
}
