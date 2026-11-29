import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import { excludedTestDirs, extractSpecTestents } from "./testent.mts";

export const root = fileURLToPath(new URL("../../../../", import.meta.url));
const decisionsDirectory = path.join(root, "docs", "decisions");
const specsDirectory = path.join(root, "docs", "specs");
const adrIdPattern = /^ADR-(\d{4,})$/;
const specIdPattern = /^SPEC-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const filenamePattern = /^(\d{4,})(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?\.md$/;
const referencesPattern =
	/\[\[((?:ADR-\d{4,}|SPEC-[A-Z0-9]+(?:-[A-Z0-9]+)*))\]\]/g;
const specAllowedKeys = new Set(["id", "type", "title", "tags", "status"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Python版と同じUnicode 16.0のケースフォールディングを使う。
const casefoldMapping = JSON.parse(
	fs.readFileSync(new URL("./casefold.json", import.meta.url), "utf8"),
).mapping;
const relative = (file: string) =>
	path.relative(root, file).split(path.sep).join("/");
export const error = (message: string) => ({ ok: false, error: message });

function hasControlChar(value: string) {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export function adrDocuments() {
	if (!fs.existsSync(decisionsDirectory)) return [];
	return fs
		.readdirSync(decisionsDirectory)
		.filter((name) => name.endsWith(".md"))
		.sort()
		.map((name) => path.join(decisionsDirectory, name));
}

function walkSpecs(dir: string, results: string[]) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) {
			throw new Error(
				`docs/specs 配下にシンボリックリンクは使用できません: ${relative(full)}`,
			);
		}
		if (entry.isDirectory()) {
			if (excludedTestDirs.has(entry.name)) continue;
			walkSpecs(full, results);
			continue;
		}
		if (entry.isFile() && entry.name.endsWith(".md")) {
			results.push(full);
		}
	}
}

export function specDocuments() {
	if (!fs.existsSync(specsDirectory)) return [];
	const stats = fs.lstatSync(specsDirectory);
	if (stats.isSymbolicLink()) {
		throw new Error("docs/specs にシンボリックリンクは使用できません");
	}
	if (!stats.isDirectory()) return [];
	const results: string[] = [];
	walkSpecs(specsDirectory, results);
	return results.sort();
}

export function documents() {
	return [...adrDocuments(), ...specDocuments()];
}

function isInsideSpecs(file: string) {
	const rel = path.relative(specsDirectory, file);
	return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function readDocument(file: string) {
	const text = decoder.decode(fs.readFileSync(file));
	const lines = text.split(/\r\n|\n|\r/);
	if (lines.length < 4 || lines[0] !== "---" || lines[2] !== "---") {
		throw new Error("先頭に JSON 形式のメタデータが必要です");
	}
	let metadata: Record<string, unknown>;
	try {
		metadata = JSON.parse(lines[1]);
	} catch {
		throw new Error("メタデータが不正な JSON です");
	}
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		throw new Error("メタデータは JSON オブジェクトである必要があります");
	}

	if (isInsideSpecs(file)) {
		for (const key of Object.keys(metadata)) {
			if (!specAllowedKeys.has(key)) {
				throw new Error(`仕様書のメタデータに未知の項目があります: ${key}`);
			}
		}
		if (typeof metadata.id !== "string" || !specIdPattern.test(metadata.id)) {
			throw new Error(
				"id は SPEC-NAME の形式（英大文字・数字・ハイフン）で指定してください",
			);
		}
		if (metadata.type !== "spec") {
			throw new Error("type は spec にしてください");
		}
		if (typeof metadata.title !== "string" || !metadata.title.trim()) {
			throw new Error("title は空にできません");
		}
		if (metadata.tags !== undefined) {
			if (
				!Array.isArray(metadata.tags) ||
				!metadata.tags.every(
					(tag) => typeof tag === "string" && Boolean(tag.trim()),
				)
			) {
				throw new Error("tags は空でない文字列の配列で指定してください");
			}
		}
		if (
			metadata.status !== undefined &&
			(typeof metadata.status !== "string" || !metadata.status.trim())
		) {
			throw new Error("status は空でない文字列で指定してください");
		}
		return {
			metadata: metadata as {
				id: string;
				type: "spec";
				title: string;
				tags?: string[];
				status?: string;
			},
			text,
			testents: extractSpecTestents(lines.slice(3)),
		};
	}

	if (Object.keys(metadata).sort().join(",") !== "id,title,type") {
		throw new Error("メタデータには id、title、type が必要です");
	}
	if (typeof metadata.id !== "string" || !adrIdPattern.test(metadata.id))
		throw new Error("id は ADR-0001 の形式で指定してください");
	if (typeof metadata.title !== "string" || !metadata.title.trim())
		throw new Error("title は空にできません");
	if (metadata.type !== "adr") throw new Error("type は adr にしてください");
	const match = filenamePattern.exec(path.basename(file));
	if (!match || match[1] !== metadata.id.slice(4))
		throw new Error("ファイル名の番号と id が一致しません");
	return {
		metadata: metadata as { id: string; type: "adr"; title: string },
		text,
		testents: [] as Array<{ id: string; skipped: boolean; line: number }>,
	};
}

export function nextDocumentNumber(files: string[]) {
	let number = 0n;
	for (const file of files) {
		const match = filenamePattern.exec(path.basename(file));
		if (!match) return error(`不正なファイル名です: ${relative(file)}`);
		const candidate = BigInt(match[1]);
		if (candidate > number) number = candidate;
	}
	return { ok: true, digits: String(number + 1n).padStart(4, "0") };
}

export function saveDocument(kind: string, title: string, digits: string) {
	const metadata = { id: `ADR-${digits}`, title, type: kind };
	const file = path.join(decisionsDirectory, `${digits}.md`);
	const content =
		"---\n" +
		JSON.stringify(metadata) +
		"\n---\n\n# " +
		title +
		"\n\n## 背景\n\n## 決定\n\n## 影響\n";
	fs.mkdirSync(decisionsDirectory, { recursive: true });
	try {
		fs.writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
	} catch (exc) {
		if (exc.code === "EEXIST")
			return error("同じ番号の文書が作成されました。もう一度実行してください");
		throw exc;
	}
	return { ok: true, document: { ...metadata, path: relative(file) } };
}

export function resolveSafeSpecPath(rawPath: string) {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		throw new Error("--path には docs/specs/ 配下の相対パスを指定してください");
	}
	const trimmed = rawPath.trim();
	if (hasControlChar(trimmed)) {
		throw new Error("--path に制御文字は使用できません");
	}
	if (trimmed.includes("\\") || path.posix.isAbsolute(trimmed)) {
		throw new Error("--path には docs/specs/ 配下の相対パスを指定してください");
	}
	let normalized = trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
	if (normalized === "docs/specs") {
		throw new Error("--path には機能名やファイル名を含めてください");
	}
	if (normalized.startsWith("docs/specs/")) {
		normalized = normalized.slice("docs/specs/".length);
	}
	if (!normalized.endsWith(".md")) {
		normalized = `${normalized}/spec.md`;
	}
	const segments = normalized.split("/");
	if (
		segments.some(
			(seg) => !seg || seg === "." || seg === ".." || seg === ".git",
		)
	) {
		throw new Error(`--path が不正です: ${trimmed}`);
	}
	// 既存の祖先ディレクトリにシンボリックリンクがないことを確認する。
	let current = root;
	for (const seg of ["docs", "specs", ...segments]) {
		current = path.join(current, seg);
		let stats: fs.Stats;
		try {
			stats = fs.lstatSync(current);
		} catch (exc) {
			if (exc?.code === "ENOENT") continue;
			throw exc;
		}
		if (stats.isSymbolicLink()) {
			throw new Error(
				`保存先のパスにシンボリックリンクは使用できません: ${relative(current)}`,
			);
		}
	}
	const fullPath = path.resolve(specsDirectory, normalized);
	if (!isInsideSpecs(fullPath)) {
		throw new Error("--path に docs/specs/ 外のパスは指定できません");
	}
	return { fullPath, relativeSpecPath: normalized };
}

export function deriveSpecId(relativeSpecPath: string) {
	const withoutExt = relativeSpecPath
		.replace(/(?:^|\/)spec\.md$/i, "")
		.replace(/\.md$/i, "");
	const slug = withoutExt
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug) {
		throw new Error(
			"パスから SPEC ID を自動生成できません。--id で明示指定してください",
		);
	}
	return `SPEC-${slug}`;
}

export function saveSpecDocument({
	title,
	specPath,
	id,
	tags,
}: {
	title: string;
	specPath?: string;
	id?: string;
	tags?: string | string[];
}) {
	if (!specPath) {
		return error(
			"spec を作成するには --path で保存先（docs/specs/ 配下の相対パス）を指定してください",
		);
	}
	let fullPath: string;
	let relativeSpecPath: string;
	let resolvedId: string;
	try {
		({ fullPath, relativeSpecPath } = resolveSafeSpecPath(specPath));
		resolvedId = id ? id.trim() : deriveSpecId(relativeSpecPath);
	} catch (exc) {
		return error(exc.message);
	}
	if (!specIdPattern.test(resolvedId)) {
		return error(
			"--id は SPEC-MOVEMENT の形式（英大文字・数字・ハイフン）で指定してください",
		);
	}
	const parsedTags =
		tags === undefined || tags === null || String(tags).trim() === ""
			? undefined
			: (Array.isArray(tags) ? tags : String(tags).split(","))
					.map((item) => item.trim())
					.filter(Boolean);

	const metadata: Record<string, unknown> = {
		id: resolvedId,
		type: "spec",
		title,
	};
	if (parsedTags?.length) {
		metadata.tags = parsedTags;
	}

	const tePrefix = resolvedId.replace(/^SPEC-/, "TE-");
	const content = [
		"---",
		JSON.stringify(metadata),
		"---",
		"",
		`# ${title}`,
		"",
		"## 概要",
		"",
		"## 仕様",
		"",
		"## テスト観点（testent）",
		"",
		`- [${tePrefix}-001] 正常系: `,
		`- [${tePrefix}-002] 異常系: `,
		"",
	].join("\n");

	fs.mkdirSync(path.dirname(fullPath), { recursive: true });
	try {
		fs.writeFileSync(fullPath, content, { encoding: "utf8", flag: "wx" });
	} catch (exc) {
		if (exc.code === "EEXIST") {
			return error(`すでに仕様書が存在します: ${relative(fullPath)}`);
		}
		throw exc;
	}
	return { ok: true, document: { ...metadata, path: relative(fullPath) } };
}

export function fold(text: string) {
	return Array.from(
		text,
		(character) => casefoldMapping[character] ?? character,
	).join("");
}

export function findMatchingDocuments(
	files: string[],
	query = "",
	filters: { type?: string; tag?: string; pathPrefix?: string } = {},
) {
	if (filters.type && filters.type !== "adr" && filters.type !== "spec") {
		return error("--type には adr または spec を指定してください");
	}
	const foldedTag = filters.tag ? fold(filters.tag.trim()) : "";
	const rawPrefix = filters.pathPrefix
		? filters.pathPrefix.trim().replace(/\\/g, "/").replace(/^\.\//, "")
		: "";
	const matches = [];
	for (const file of files) {
		let document: ReturnType<typeof readDocument>;
		try {
			document = readDocument(file);
		} catch (exc) {
			return error(`${relative(file)}: ${exc.message}`);
		}
		const relPath = relative(file);
		if (filters.type && document.metadata.type !== filters.type) continue;
		if (foldedTag) {
			const docTags =
				document.metadata.type === "spec" &&
				Array.isArray(document.metadata.tags)
					? document.metadata.tags.map((item) => fold(item))
					: [];
			if (!docTags.includes(foldedTag)) continue;
		}
		if (rawPrefix) {
			const specSubPath = relPath.startsWith("docs/specs/")
				? relPath.slice("docs/specs/".length)
				: "";
			if (
				!relPath.startsWith(rawPrefix) &&
				!specSubPath?.startsWith(rawPrefix)
			) {
				continue;
			}
		}
		if (query && !fold(document.text).includes(query)) continue;
		matches.push({
			...document.metadata,
			...(document.metadata.type === "spec"
				? { testents: document.testents.map((item) => item.id) }
				: {}),
			path: relPath,
		});
	}
	return { ok: true, documents: matches };
}

export function inspectDocuments(files: string[]) {
	const issues: Array<{ path: string; message: string }> = [];
	const found = new Map<string, string>();
	const references: Array<[string, string]> = [];
	const specTestents = new Map<string, { file: string; skipped: boolean }>();

	for (const file of files) {
		let document: ReturnType<typeof readDocument>;
		try {
			document = readDocument(file);
		} catch (exc) {
			issues.push({ path: relative(file), message: exc.message });
			continue;
		}
		const id = document.metadata.id;
		if (found.has(id))
			issues.push({
				path: relative(file),
				message: `ID が重複しています: ${id}`,
			});
		found.set(id, file);
		for (const match of document.text.matchAll(referencesPattern))
			references.push([file, match[1]]);
		for (const item of document.testents) {
			if (specTestents.has(item.id)) {
				issues.push({
					path: relative(file),
					message: `testent ID が重複しています: ${item.id}`,
				});
			} else {
				specTestents.set(item.id, {
					file: relative(file),
					skipped: item.skipped,
				});
			}
		}
	}
	return { issues, found, references, specTestents };
}

export function findMissingReferences(
	references: Array<[string, string]>,
	found: Map<string, string>,
) {
	const issues: Array<{ path: string; message: string }> = [];
	for (const [file, reference] of references) {
		if (!found.has(reference))
			issues.push({
				path: relative(file),
				message: `参照先が見つかりません: ${reference}`,
			});
	}
	return issues;
}

export function cli(
	action: (...args: unknown[]) => unknown,
	...args: unknown[]
) {
	try {
		const result = action(...args) as { ok?: boolean };
		console.log(JSON.stringify(result));
		if (!result.ok) process.exitCode = 1;
	} catch (exc) {
		console.log(JSON.stringify(error(`文書を処理できません: ${exc.message}`)));
		process.exitCode = 1;
	}
}
