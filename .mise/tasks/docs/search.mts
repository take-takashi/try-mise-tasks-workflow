#!/usr/bin/env node
//MISE description="ADR や仕様書（spec）の本文とメタデータを検索・一覧表示する"
//USAGE arg "[query]" help="本文またはメタデータに含まれる検索語（省略時は一覧表示）"
//USAGE flag "--type <type>" help="種別で絞り込む（adr / spec）"
//USAGE flag "--tag <tag>" help="タグで絞り込む"
//USAGE flag "--path <prefix>" help="パスの前方一致で絞り込む"
import {
	cli,
	documents,
	findMatchingDocuments,
	fold,
} from "./_lib/documents.mts";

export function search(
	query = "",
	filters: { type?: string; tag?: string; pathPrefix?: string } = {},
) {
	// 検索対象の ADR と仕様書を列挙する。
	const files = documents();
	// 検索語がある場合は大文字と小文字を区別しない形へ変換する。
	const foldedQuery = query.trim() ? fold(query) : "";
	// 条件に一致する文書を探す。
	return findMatchingDocuments(files, foldedQuery, filters);
}

// タスクファイルを実行したときは、処理の結果を cli() が JSON で出力する。
// 別のワークフローからは、上の関数を import して呼び出せる。
if (import.meta.main) {
	// mise が渡した検索語とフィルタで文書を検索する。
	cli(search, process.env.usage_query ?? "", {
		type: process.env.usage_type,
		tag: process.env.usage_tag,
		pathPrefix: process.env.usage_path,
	});
}
