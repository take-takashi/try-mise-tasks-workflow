import fs from "node:fs";
import { runCommand } from "./command.mts";
import {
	githubApi,
	githubGraphql,
	parseGithubRepoFromRemote,
} from "./github-pr.mts";
import { readSafeWorktreeTextFile } from "./safe-file.mts";

const validMergeMethods = new Set(["squash", "merge", "rebase"]);

const markPullRequestReadyMutation = `
mutation($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      id
      isDraft
      url
    }
  }
}
`;

function hasControlChar(value: string, { allowNewline = false } = {}) {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (allowNewline && (code === 0x09 || code === 0x0a)) continue;
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

async function runGit(
	args: string[],
	{
		cwd,
		env = process.env,
		allowNonZero = false,
	}: { cwd: string; env?: NodeJS.ProcessEnv; allowNonZero?: boolean },
) {
	const result = await runCommand(["git", ...args], {
		cwd,
		env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 60,
		allowNonZero: true,
	});
	if (result.code !== 0 && !allowNonZero) {
		const detail = (
			result.stderr.toString("utf8") || result.stdout.toString("utf8")
		).trim();
		throw new Error(
			`git ${args[0]} が失敗しました${detail ? `: ${detail}` : ""}。`,
		);
	}
	return result;
}

export async function readOriginGithubRepo(
	root: string,
	env: NodeJS.ProcessEnv,
) {
	const remoteUrl = (
		await runGit(["config", "--get", "remote.origin.url"], {
			cwd: root,
			env,
		})
	).stdout
		.toString("utf8")
		.trim();
	const repo = parseGithubRepoFromRemote(remoteUrl);
	if (!repo) {
		throw new Error(
			"origin リモートから GitHub リポジトリ（owner/repo）を特定できません。",
		);
	}
	return repo;
}

export async function verifyPullRequestMatchesOrigin(
	target: { owner: string; repo: string },
	{
		cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
		env = process.env,
	}: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
	const root = (
		await runGit(["rev-parse", "--show-toplevel"], { cwd, env })
	).stdout
		.toString("utf8")
		.trim();
	const realRoot = fs.realpathSync(root);
	const originRepo = await readOriginGithubRepo(realRoot, env);
	if (
		originRepo.owner.toLowerCase() !== target.owner.toLowerCase() ||
		originRepo.repo.toLowerCase() !== target.repo.toLowerCase()
	) {
		throw new Error(
			`指定された Pull Request（${target.owner}/${target.repo}）が現在の作業リポジトリ（${originRepo.owner}/${originRepo.repo}）と一致しません。`,
		);
	}
	return originRepo;
}

export function validateBaseBranch(base: unknown) {
	if (
		typeof base !== "string" ||
		!base.trim() ||
		base.trim().startsWith("-") ||
		hasControlChar(base)
	) {
		throw new Error("--base に有効なベースブランチ名を指定してください。");
	}
	return base.trim();
}

export async function resolvePrCreateContext({
	base = "main",
	cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
	env = process.env,
} = {}) {
	const baseBranch = validateBaseBranch(base);

	const root = (
		await runGit(["rev-parse", "--show-toplevel"], { cwd, env })
	).stdout
		.toString("utf8")
		.trim();
	const realRoot = fs.realpathSync(root);

	const branchResult = await runGit(["symbolic-ref", "--short", "HEAD"], {
		cwd: realRoot,
		env,
		allowNonZero: true,
	});
	if (branchResult.code !== 0) {
		throw new Error(
			"detached HEAD では Pull Request を作成できません。作業ブランチをチェックアウトしてください。",
		);
	}
	const branch = branchResult.stdout.toString("utf8").trim();
	if (branch === "main" || branch === baseBranch) {
		throw new Error(
			`${branch} ブランチからは Pull Request を作成できません。作業ブランチで実行してください。`,
		);
	}

	const status = (
		await runGit(["status", "--porcelain", "--untracked-files=normal"], {
			cwd: realRoot,
			env,
		})
	).stdout
		.toString("utf8")
		.trim();
	if (status) {
		throw new Error(
			"未コミットの変更が残っています。先にコミットしてから Pull Request を作成してください。",
		);
	}

	const repo = await readOriginGithubRepo(realRoot, env);

	return {
		root: realRoot,
		owner: repo.owner,
		repo: repo.repo,
		branch,
		base: baseBranch,
	};
}

export function resolvePrContent({
	title,
	body,
	bodyFile,
	issue,
	root,
	cwd = root,
}: {
	title?: string;
	body?: string;
	bodyFile?: string;
	issue?: string | number;
	root: string;
	cwd?: string;
}) {
	if (typeof title !== "string" || !title.trim()) {
		throw new Error("--title に Pull Request のタイトルを指定してください。");
	}
	const normalizedTitle = title.trim();
	if (normalizedTitle.length > 256 || hasControlChar(normalizedTitle)) {
		throw new Error(
			"--title は改行や制御文字を含まない 256 文字以内で指定してください。",
		);
	}

	const hasBody = body !== undefined && body !== null;
	const hasBodyFile = bodyFile !== undefined && bodyFile !== null;
	if (hasBody && hasBodyFile) {
		throw new Error("--body と --body-file は同時に指定できません。");
	}

	let rawBody = "";
	if (hasBody) {
		if (typeof body !== "string") {
			throw new Error("--body には文字列を指定してください。");
		}
		rawBody = body;
	} else if (hasBodyFile) {
		rawBody = readSafeWorktreeTextFile(bodyFile, cwd, {
			rootDir: root,
			flagName: "--body-file",
			label: "Pull Request 本文ファイル",
		});
	}

	let normalizedBody = rawBody.replace(/\r\n/g, "\n").trim();
	if (hasControlChar(normalizedBody, { allowNewline: true })) {
		throw new Error("Pull Request 本文に制御文字は使用できません。");
	}

	let issueNumber: number | null = null;
	if (issue !== undefined && issue !== null) {
		const text = String(issue).trim();
		if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
			throw new Error("--issue には正の整数を指定してください。");
		}
		issueNumber = Number(text);
		const alreadyLinked = new RegExp(
			`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issueNumber}\\b`,
			"i",
		).test(normalizedBody);
		if (!alreadyLinked) {
			normalizedBody = normalizedBody
				? `Closes #${issueNumber}\n\n${normalizedBody}`
				: `Closes #${issueNumber}`;
		}
	}

	return {
		title: normalizedTitle,
		body: normalizedBody,
		issueNumber,
	};
}

export async function findExistingOpenPullRequest(
	context: {
		owner: string;
		repo: string;
		branch: string;
		base: string;
	},
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const query = new URLSearchParams({
		state: "open",
		head: `${context.owner}:${context.branch}`,
		base: context.base,
		per_page: "10",
	});
	const list = await githubApi(
		`repos/${context.owner}/${context.repo}/pulls?${query.toString()}`,
		[],
		"",
		{ env },
	);
	if (!Array.isArray(list) || list.length === 0) return null;
	const matched = list.find(
		(item) =>
			item?.state === "open" &&
			item?.head?.ref === context.branch &&
			item?.base?.ref === context.base &&
			typeof item?.html_url === "string",
	);
	if (!matched) return null;
	return {
		url: matched.html_url,
		number: matched.number,
		draft: Boolean(matched.draft),
	};
}

export async function pushCurrentBranch(
	context: { root: string; branch: string },
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	await runGit(["push", "-u", "origin", "--", `refs/heads/${context.branch}`], {
		cwd: context.root,
		env,
	});
}

export async function createPullRequest(
	context: { owner: string; repo: string; branch: string; base: string },
	content: { title: string; body: string },
	{
		draft = false,
		env = process.env,
	}: { draft?: boolean; env?: NodeJS.ProcessEnv } = {},
) {
	const created = await githubApi(
		`repos/${context.owner}/${context.repo}/pulls`,
		["--method", "POST", "--input", "-"],
		JSON.stringify({
			title: content.title,
			body: content.body,
			head: context.branch,
			base: context.base,
			draft: Boolean(draft),
		}),
		{ env },
	);
	if (typeof created?.html_url !== "string") {
		throw new Error("作成した Pull Request の URL を取得できませんでした。");
	}
	return {
		url: created.html_url,
		number: created.number,
		draft: Boolean(created.draft),
	};
}

export async function markPullRequestReady(
	target: {
		url: string;
		number: number;
		draft: boolean;
		nodeId: string | null;
	},
	{
		dryRun = false,
		env = process.env,
	}: { dryRun?: boolean; env?: NodeJS.ProcessEnv } = {},
) {
	if (!target.draft) {
		return {
			pr: target.url,
			number: target.number,
			ready: true,
			already_ready: true,
			dry_run: dryRun,
		};
	}
	if (dryRun) {
		return {
			pr: target.url,
			number: target.number,
			ready: false,
			already_ready: false,
			dry_run: true,
		};
	}
	if (!target.nodeId) {
		throw new Error(
			"Pull Request の node_id を取得できないため本番 PR 化できません。",
		);
	}
	const data = await githubGraphql(
		markPullRequestReadyMutation,
		{
			pullRequestId: target.nodeId,
		},
		{ env },
	);
	const updated = data?.markPullRequestReadyForReview?.pullRequest;
	if (updated?.isDraft !== false) {
		throw new Error(
			"Pull Request の本番化（Ready for review）に失敗しました。",
		);
	}
	return {
		pr: typeof updated.url === "string" ? updated.url : target.url,
		number: target.number,
		ready: true,
		already_ready: false,
		dry_run: false,
	};
}

export function resolveMergeMethod(
	flagValue: unknown,
	env: NodeJS.ProcessEnv = process.env,
) {
	let raw: string | null;
	if (flagValue !== undefined && flagValue !== null) {
		if (typeof flagValue !== "string" || !flagValue.trim()) {
			throw new Error(
				"--method に有効なマージ方式（squash / merge / rebase）を指定してください。",
			);
		}
		raw = flagValue.trim();
	} else if (
		typeof env.MDW_PR_MERGE_METHOD === "string" &&
		env.MDW_PR_MERGE_METHOD.trim() !== ""
	) {
		raw = env.MDW_PR_MERGE_METHOD.trim();
	} else {
		raw = null;
	}
	if (!raw) {
		throw new Error(
			"--method または MDW_PR_MERGE_METHOD でマージ方式（squash / merge / rebase）を指定してください。",
		);
	}
	const normalized = raw.toLowerCase();
	if (!validMergeMethods.has(normalized)) {
		throw new Error(
			`マージ方式が不正です（${raw}）。squash / merge / rebase のいずれかを指定してください。`,
		);
	}
	return normalized as "squash" | "merge" | "rebase";
}

export async function mergePullRequest(
	target: {
		owner: string;
		repo: string;
		number: number;
		url: string;
		headSha: string;
		draft?: boolean;
	},
	method: "squash" | "merge" | "rebase",
	{
		dryRun = false,
		env = process.env,
	}: { dryRun?: boolean; env?: NodeJS.ProcessEnv } = {},
) {
	if (target.draft) {
		throw new Error(
			"Draft Pull Request はマージできません。先に `mise run mdw:pr:ready` で本番 PR へ切り替えてください。",
		);
	}
	if (dryRun) {
		return {
			pr: target.url,
			number: target.number,
			method,
			head_sha: target.headSha,
			merge_commit_sha: null,
			merged: false,
			dry_run: true,
		};
	}
	// GitHub REST API でマージを実行し、ローカルのブランチや worktree を変更しない。
	const response = await githubApi(
		`repos/${target.owner}/${target.repo}/pulls/${target.number}/merge`,
		["--method", "PUT", "--input", "-"],
		JSON.stringify({
			merge_method: method,
			sha: target.headSha,
		}),
		{ env },
	);
	if (!response?.merged) {
		throw new Error(
			`Pull Request のマージが完了しませんでした${typeof response?.message === "string" ? `: ${response.message}` : ""}。`,
		);
	}
	return {
		pr: target.url,
		number: target.number,
		method,
		head_sha: target.headSha,
		merge_commit_sha: typeof response.sha === "string" ? response.sha : null,
		merged: true,
		dry_run: false,
	};
}
