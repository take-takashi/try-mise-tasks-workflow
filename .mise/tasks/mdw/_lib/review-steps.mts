import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import { AgentClient, normalizeTier } from "./agent-client.mts";
import { runCommand } from "./command.mts";
import {
	parseReviewRoles,
	resolveDiffContextMaxBytes,
	roles,
	validateReview,
	validateReviewPrompts,
} from "./review-data.mts";
import { ReviewWorkspace } from "./review-workspace.mts";
import { review } from "./reviewer.mts";
import { evaluateDiffTierFloor } from "./triage.mts";

const commitHashPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function readPreviousHeadCommit(workspace: ReviewWorkspace) {
	const candidate = workspace.exists("merged.json")
		? "merged.json"
		: workspace.exists("manifest.json")
			? "manifest.json"
			: null;
	if (!candidate) {
		throw new Error(
			"前回のレビュー結果（.reviews/merged.json）が見つからないため --incremental を実行できません。先に通常の mdw:review を実行してください。",
		);
	}
	let parsed: { target?: { head_commit?: unknown }; head_commit?: unknown };
	try {
		parsed = workspace.read(candidate);
	} catch (error) {
		throw new Error(
			`前回のレビュー結果（${candidate}）を読み取れないため --incremental を実行できません: ${error.message}`,
		);
	}
	const headCommit =
		candidate === "merged.json"
			? parsed?.target?.head_commit
			: parsed?.head_commit;
	if (typeof headCommit !== "string" || !commitHashPattern.test(headCommit)) {
		throw new Error(
			`前回のレビュー結果（${candidate}）に有効な head_commit が記録されていないため --incremental を実行できません。`,
		);
	}
	return headCommit;
}

function truncateUtf8Bytes(buffer: Buffer, maxBytes: number) {
	if (buffer.length <= maxBytes) {
		return { text: buffer.toString("utf8"), truncated: false };
	}
	let end = maxBytes;
	// UTF-8 の継続バイト（10xxxxxx）の途中で切らないよう先頭バイト側へ戻す。
	while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
		end--;
	}
	return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}

export async function runRole(role, options = {}) {
	if (!Object.hasOwn(roles, role))
		throw new Error("不明なレビューの観点です: " + role);
	validateReviewPrompts([role]);
	const workspace = await ReviewWorkspace.discover(options.cwd);
	const agent = new AgentClient({ cwd: workspace.root });
	const manifest = await prepare({ ...options, roles: [role] }, workspace);
	await agent.check([role]);
	return review(role, manifest, workspace, agent);
}

const monotonicSeconds = () => Number(process.hrtime.bigint()) / 1e9;

function decodePath(bytes) {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	try {
		return { path: decoder.decode(bytes), path_encoding_error: false };
	} catch {
		let result = "";
		for (let i = 0; i < bytes.length; ) {
			const first = bytes[i];
			const size =
				first < 0x80
					? 1
					: first >= 0xc2 && first <= 0xdf
						? 2
						: first >= 0xe0 && first <= 0xef
							? 3
							: first >= 0xf0 && first <= 0xf4
								? 4
								: 0;
			if (size && i + size <= bytes.length) {
				try {
					result += decoder.decode(bytes.subarray(i, i + size));
					i += size;
					continue;
				} catch {}
			}
			result += "\\x" + first.toString(16).padStart(2, "0");
			i++;
		}
		return { path: result, path_encoding_error: true };
	}
}

export async function prepare(
	options: {
		baseRef?: unknown;
		headRef?: unknown;
		cwd?: string;
		roles?: string | string[] | null;
		incremental?: boolean;
		since?: unknown;
		tier?: string | null;
		env?: NodeJS.ProcessEnv;
	} = {},
	workspace?: ReviewWorkspace,
) {
	const baseRef = options.baseRef ?? "main";
	const headRef = options.headRef ?? "HEAD";
	if (
		typeof baseRef !== "string" ||
		!baseRef.trim() ||
		typeof headRef !== "string" ||
		!headRef.trim()
	) {
		throw new Error(
			"baseRef と headRef には空でないコミットまたはブランチを指定してください。",
		);
	}
	const hasSince = options.since !== undefined && options.since !== null;
	if (options.incremental && hasSince) {
		throw new Error("--incremental と --since は同時に指定できません。");
	}
	let sinceRef: string | null = null;
	if (hasSince) {
		if (
			typeof options.since !== "string" ||
			!options.since.trim() ||
			options.since.trim().startsWith("-")
		) {
			throw new Error(
				"--since には有効なコミットまたはブランチを指定してください。",
			);
		}
		sinceRef = options.since.trim();
	}
	const selectedRoles = parseReviewRoles(options.roles);
	const requestedTier = normalizeTier(options.tier);
	const env = options.env ?? process.env;
	const diffMaxBytes = resolveDiffContextMaxBytes(env);

	workspace ??= await ReviewWorkspace.discover(options.cwd);
	const started = monotonicSeconds();
	const previousFromWorkspace = options.incremental
		? readPreviousHeadCommit(workspace)
		: null;
	const rev = async (ref: string) =>
		(
			await runCommand(
				["git", "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
				{ cwd: workspace.root, timeout: 30 },
			)
		).stdout
			.toString("utf8")
			.trim();
	const base = await rev(baseRef),
		head = await rev(headRef);
	const mergeBase = (
		await runCommand(["git", "merge-base", base, head], {
			cwd: workspace.root,
			timeout: 30,
		})
	).stdout
		.toString("utf8")
		.trim();

	let reviewMode: "full" | "incremental" = "full";
	let previousHead: string | null = null;
	let diffBase = mergeBase;
	if (options.incremental || sinceRef) {
		reviewMode = "incremental";
		previousHead = sinceRef ? await rev(sinceRef) : previousFromWorkspace;
		const isAncestor = await runCommand(
			["git", "merge-base", "--is-ancestor", previousHead, head],
			{ cwd: workspace.root, timeout: 30, allowNonZero: true },
		);
		if (isAncestor.code !== 0) {
			throw new Error(
				`起点コミット（${previousHead}）が現在の HEAD の祖先ではないため増分レビューを実行できません。通常の mdw:review（フルレビュー）を実行してください。`,
			);
		}
		diffBase = previousHead;
	}

	const diff = (
		await runCommand(
			[
				"git",
				"diff",
				"--numstat",
				"-z",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				diffBase,
				head,
				"--",
			],
			{ cwd: workspace.root, timeout: 30 },
		)
	).stdout;
	if (!diff.length) {
		throw new Error(
			reviewMode === "incremental"
				? "指定したコミット間に増分レビュー対象の差分がありません。"
				: "指定したコミット間にレビュー対象の差分がありません。",
		);
	}
	const files = [];
	let totalChangedLines = 0;
	for (let position = 0; position < diff.length; ) {
		const end = diff.indexOf(0, position);
		if (end < 0) throw new Error("Gitの変更ファイル一覧を読み取れません。");
		const entry = diff.subarray(position, end);
		position = end + 1;
		if (!entry.length) continue;
		const first = entry.indexOf(9),
			second = entry.indexOf(9, first + 1);
		if (first < 0 || second < 0 || second === entry.length - 1)
			throw new Error("Gitの変更ファイル一覧を読み取れません。");
		const addedText = entry.subarray(0, first).toString();
		const deletedText = entry.subarray(first + 1, second).toString();
		const binary = addedText === "-" && deletedText === "-";
		if (!binary) {
			totalChangedLines +=
				(Number.parseInt(addedText, 10) || 0) +
				(Number.parseInt(deletedText, 10) || 0);
		}
		const decoded = decodePath(entry.subarray(second + 1));
		files.push({
			path: decoded.path,
			binary,
			path_encoding_error: decoded.path_encoding_error,
		});
	}
	const tierDecision = requestedTier
		? evaluateDiffTierFloor({
				requestedTier,
				changedFiles: files,
				totalChangedLines,
				env,
			})
		: null;

	let sharedDiffTruncated = false;
	let sharedText = "";
	if (diffMaxBytes > 0) {
		const patchBuffer = (
			await runCommand(
				[
					"git",
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--no-renames",
					diffBase,
					head,
					"--",
				],
				{ cwd: workspace.root, timeout: 30 },
			)
		).stdout;
		const { text, truncated } = truncateUtf8Bytes(patchBuffer, diffMaxBytes);
		sharedDiffTruncated = truncated;
		sharedText = truncated
			? `${text}\n... (差分が上限 ${diffMaxBytes} バイトを超えたため省略しました。残りは git diff で確認してください) ...`
			: text;
	}

	// 前提条件（ref 解決・祖先確認・差分存在確認）がすべて通ってから既存の成果物を消去する。
	workspace.reset();
	if (sharedText.trim()) {
		workspace.writeText("diff.txt", sharedText);
	}

	const manifest = {
		run_id: randomUUID(),
		base_ref: baseRef,
		head_ref: headRef,
		base_commit: base,
		merge_base_commit: mergeBase,
		head_commit: head,
		diff_base_commit: diffBase,
		review_mode: reviewMode,
		previous_head_commit: previousHead,
		roles: selectedRoles,
		tier: tierDecision,
		shared_diff_truncated: sharedDiffTruncated,
		changed_files: files,
		started_monotonic: started,
	};
	workspace.write("manifest.json", manifest);
	return manifest;
}

export function collect(manifest, workspace: ReviewWorkspace) {
	const expectedRoles = parseReviewRoles(manifest.roles);
	const reviews = expectedRoles.map((role) => workspace.read(`${role}.json`));
	const result = summarizeReviews(manifest, reviews, workspace);
	saveReviewSummary(result, workspace);
	return result;
}

export function requireReviewResult(outcome) {
	if (outcome.status === "rejected") throw outcome.reason;
	return outcome.value;
}

export function summarizeReviews(
	manifest,
	reviews,
	workspace: ReviewWorkspace,
) {
	const expectedRoles = parseReviewRoles(manifest.roles);
	if (!Array.isArray(reviews) || reviews.length !== expectedRoles.length) {
		throw new Error("レビュー結果の件数が対象の観点数と一致しません。");
	}
	for (const [index, role] of expectedRoles.entries()) {
		const item = reviews[index];
		if (
			!item ||
			item.reviewer_id !== role ||
			!isDeepStrictEqual(item.target, manifest)
		)
			throw new Error(`${role} の結果が今回のレビューと一致しません。`);
		validateReview(item.review);
	}
	if (!isDeepStrictEqual(workspace.read("manifest.json"), manifest))
		throw new Error("集約前にレビューの対象が変更されました。");
	return {
		target: manifest,
		duration_seconds:
			Math.round((monotonicSeconds() - manifest.started_monotonic) * 1000) /
			1000,
		reviews,
	};
}

export function saveReviewSummary(result, workspace: ReviewWorkspace) {
	return workspace.write("merged.json", result);
}
