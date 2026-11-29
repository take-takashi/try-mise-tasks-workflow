import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./command.mts";
import { judgeFindings, loadReviewInput, saveJudgment } from "./judge.mts";
import { ReviewWorkspace } from "./review-workspace.mts";

const submitValueFlags = new Set([
	"--title",
	"--body",
	"--body-file",
	"--issue",
	"--base",
	"--review-base",
	"--message",
	"--message-file",
	"--tier",
	"--roles",
]);

const submitBooleanFlags = new Set([
	"--incremental",
	"--no-draft",
	"--no-docs-validate",
	"--dry-run",
]);

export function parseSubmitCliArgs(argv: string[]) {
	const files: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index];
		if (token === "--") {
			files.push(...argv.slice(index + 1));
			break;
		}
		if (submitBooleanFlags.has(token)) continue;
		if (submitValueFlags.has(token)) {
			index++;
			continue;
		}
		if (
			[...submitValueFlags].some((flag) => token.startsWith(`${flag}=`)) ||
			[...submitBooleanFlags].some((flag) => token.startsWith(`${flag}=`))
		) {
			continue;
		}
		if (token.startsWith("-")) {
			throw new Error(`不明な引数です: ${token}`);
		}
		files.push(token);
	}
	return files;
}

export async function runDocsValidationIfPresent(
	cwd: string,
	{
		env = process.env,
		skipDocsValidate = false,
	}: { env?: NodeJS.ProcessEnv; skipDocsValidate?: boolean } = {},
) {
	if (skipDocsValidate) {
		return { ran: false, skipped: true, ok: true };
	}
	const rootResult = await runCommand(["git", "rev-parse", "--show-toplevel"], {
		cwd,
		env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 30,
	});
	const root = fs.realpathSync(rootResult.stdout.toString("utf8").trim());
	const validateScript = path.join(root, ".mise/tasks/docs/validate.mts");
	const hasDocsDir =
		fs.existsSync(path.join(root, "docs/decisions")) ||
		fs.existsSync(path.join(root, "docs/specs"));
	if (!fs.existsSync(validateScript) || !hasDocsDir) {
		return { ran: false, skipped: false, ok: true };
	}
	const result = await runCommand([process.execPath, validateScript], {
		cwd: root,
		env,
		timeout: 30,
		allowNonZero: true,
	});
	const stdoutText = result.stdout.toString("utf8").trim();
	let parsed: {
		ok?: boolean;
		checked?: number;
		errors?: Array<{ path?: string; message?: string }>;
		error?: string;
	} | null = null;
	try {
		parsed = JSON.parse(stdoutText);
	} catch {
		throw new Error(
			`docs:validate の出力を JSON として読み取れません: ${stdoutText || result.stderr.toString("utf8").trim()}`,
		);
	}
	if (result.code !== 0 || !parsed?.ok) {
		const summary = Array.isArray(parsed?.errors)
			? parsed.errors
					.slice(0, 5)
					.map((item) => `${item.path ?? ""}: ${item.message ?? ""}`.trim())
					.join("; ")
			: (parsed?.error ?? "検証エラー");
		throw new Error(`docs:validate が失敗しました: ${summary}`);
	}
	return {
		ran: true,
		skipped: false,
		ok: true,
		checked: parsed.checked ?? 0,
	};
}

export async function hasPendingCommitChanges(
	cwd: string,
	files: string[],
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	if (files.length > 0) return true;
	const result = await runCommand(["git", "diff", "--cached", "--name-only"], {
		cwd,
		env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 30,
	});
	return Boolean(result.stdout.toString("utf8").trim());
}

export function countReviewFindings(summary: {
	reviews?: Array<{ review?: { findings?: unknown[] } }>;
}) {
	if (!Array.isArray(summary?.reviews)) return 0;
	return summary.reviews.reduce(
		(total, item) => total + (item?.review?.findings?.length ?? 0),
		0,
	);
}

export async function runJudgeInWorkspace(cwd: string) {
	const workspace = await ReviewWorkspace.discover(cwd);
	const input = await loadReviewInput(workspace);
	const evaluation = await judgeFindings(input);
	saveJudgment(input, evaluation);
	const acceptedCount = evaluation.decisions.filter(
		(item) => item.verdict === "accepted",
	).length;
	return {
		total: evaluation.decisions.length,
		accepted: acceptedCount,
		decisions: evaluation.decisions,
	};
}

export async function fastForwardMain(
	cwd: string,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const result = await runCommand(["git", "pull", "--ff-only"], {
		cwd,
		env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 60,
		allowNonZero: true,
	});
	if (result.code !== 0) {
		const detail = (
			result.stderr.toString("utf8") || result.stdout.toString("utf8")
		).trim();
		throw new Error(
			`main の fast-forward 更新に失敗しました${detail ? `: ${detail}` : ""}。`,
		);
	}
	return true;
}
