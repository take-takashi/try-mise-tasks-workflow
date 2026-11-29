#!/usr/bin/env node
//MISE description="ADR または機能仕様書（spec）を新規作成する"
//USAGE arg "<type>" help="文書の種別（adr / spec）"
//USAGE arg "<title>" help="文書のタイトル"
//USAGE flag "--path <path>" help="spec の保存先相対パス（docs/specs/ 配下。type=spec 時に必須）"
//USAGE flag "--id <id>" help="spec の ID（例: SPEC-MOVEMENT。省略時はパスから自動生成）"
//USAGE flag "--tags <csv>" help="spec のタグ（カンマ区切り）"
import {
	adrDocuments,
	cli,
	error,
	nextDocumentNumber,
	saveDocument,
	saveSpecDocument,
} from "./_lib/documents.mts";

export function newDocument(
	kind: string,
	title: string,
	options: { path?: string; id?: string; tags?: string | string[] } = {},
) {
	// 文書の種別とタイトルを確認する。
	if (kind !== "adr" && kind !== "spec")
		return error("type は adr または spec を指定してください");
	const normalizedTitle = typeof title === "string" ? title.trim() : "";
	if (!normalizedTitle || /[\r\n]/.test(normalizedTitle))
		return error("タイトルには空でない一行の文字列を指定してください");

	if (kind === "spec") {
		// 指定された機能ツリーパスに spec のひな型を保存する。
		return saveSpecDocument({
			title: normalizedTitle,
			specPath: options.path,
			id: options.id,
			tags: options.tags,
		});
	}

	// 既存の ADR を列挙する。
	const files = adrDocuments();
	// 次に使う番号を決める。
	const next = nextDocumentNumber(files);
	if (!next.ok) return next;
	// 決めた番号で ADR のひな型を保存する。
	return saveDocument(kind, normalizedTitle, next.digits);
}

// タスクファイルを実行したときは、処理の結果を cli() が JSON で出力する。
// 別のワークフローからは、上の関数を import して呼び出せる。
if (import.meta.main) {
	// mise が渡した種別とタイトル・オプションで文書を作成する。
	cli(newDocument, process.env.usage_type, process.env.usage_title, {
		path: process.env.usage_path,
		id: process.env.usage_id,
		tags: process.env.usage_tags,
	});
}
