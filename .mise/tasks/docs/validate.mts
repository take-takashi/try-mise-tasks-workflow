#!/usr/bin/env node
//MISE description="ADR・仕様書（spec）のメタデータ、参照、testent 紐づけを検証する"
import {
	cli,
	documents,
	findMissingReferences,
	inspectDocuments,
	root,
} from "./_lib/documents.mts";
import { validateTestents } from "./_lib/testent.mts";

export function validate(env: NodeJS.ProcessEnv = process.env) {
	// 検証する ADR と仕様書を列挙する。
	const files = documents();
	// メタデータと ID を検証し、文書間の参照と testent ID 定義を集める。
	const { issues, found, references, specTestents } = inspectDocuments(files);
	// 参照先が見つからない場合は、検証エラーに加える。
	const referenceErrors = findMissingReferences(references, found);
	// 仕様書の testent ID とテストコード内の [TE-*] の紐づけを検証する。
	const testentErrors = validateTestents(root, specTestents, { env });
	const errors = issues.concat(referenceErrors, testentErrors);
	return { ok: errors.length === 0, checked: files.length, errors };
}

// タスクファイルを実行したときは、処理の結果を cli() が JSON で出力する。
// 別のワークフローからは、上の関数を import して呼び出せる。
if (import.meta.main) {
	// 文書と testent 紐づけの検証結果を返す。
	cli(validate);
}
