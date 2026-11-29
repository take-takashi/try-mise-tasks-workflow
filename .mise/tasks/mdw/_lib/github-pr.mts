import { runCommand } from "./command.mts";

const pullRequestPattern =
	/^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/i;

export function parseGithubRepoFromRemote(remoteUrl) {
	if (typeof remoteUrl !== "string") return null;
	const trimmed = remoteUrl.trim();
	const patterns = [
		/^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i,
		/^git@github\.com:([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+?)(?:\.git)?$/i,
		/^ssh:\/\/git@github\.com\/([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(trimmed);
		if (match && match[2] !== "." && match[2] !== "..") {
			return { owner: match[1], repo: match[2] };
		}
	}
	return null;
}

export function parsePullRequestUrl(url) {
	const match = typeof url === "string" && pullRequestPattern.exec(url);
	if (!match || match[2] === "." || match[2] === "..")
		throw new Error(
			"--pr に GitHub の Pull Request の URL を指定してください。",
		);
	const owner = match[1];
	const repo = match[2];
	const number = Number(match[3]);
	return {
		owner,
		repo,
		number,
		url,
		endpoint: `repos/${owner}/${repo}/pulls/${number}`,
	};
}

function summarizeGraphqlErrors(errors) {
	return errors
		.slice(0, 3)
		.map((item) => {
			const kind = typeof item?.type === "string" ? `[${item.type}] ` : "";
			const message =
				typeof item?.message === "string" ? item.message.trim() : "";
			return `${kind}${message}`.slice(0, 160);
		})
		.filter(Boolean)
		.join("; ");
}

function summarizeRestErrors(errors) {
	return errors
		.slice(0, 3)
		.map((item) => {
			if (typeof item === "string") return item.trim().slice(0, 160);
			if (!item || typeof item !== "object") return "";
			const parts = [item.resource, item.field, item.code, item.message]
				.filter((value) => typeof value === "string" && value.trim())
				.map((value) => value.trim());
			return parts.join(" ").slice(0, 160);
		})
		.filter(Boolean)
		.join("; ");
}

function summarizeRestFailure(stdoutText, code, signal) {
	let parsed: {
		message?: unknown;
		status?: unknown;
		errors?: unknown[];
	} | null = null;
	try {
		parsed = JSON.parse(stdoutText);
	} catch {}
	const status =
		parsed &&
		(typeof parsed.status === "string" || typeof parsed.status === "number")
			? `HTTP ${parsed.status} `
			: "";
	const message =
		typeof parsed?.message === "string"
			? parsed.message.trim().slice(0, 160)
			: "";
	const errorDetail =
		Array.isArray(parsed?.errors) && parsed.errors.length > 0
			? summarizeRestErrors(parsed.errors)
			: "";
	const detail = [
		`${status}${message}`.trim(),
		errorDetail ? `(${errorDetail})` : "",
	]
		.filter(Boolean)
		.join(" ");
	if (detail) {
		return `GitHub API の呼び出しが終了コード ${code ?? signal} で失敗しました: ${detail}。`;
	}
	return `GitHub API の呼び出しが終了コード ${code ?? signal} で失敗しました。gh の認証状態と通信環境を確認してください。`;
}

export async function githubApi(
	endpoint,
	args = [],
	input = "",
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const { stdout, code, signal } = await runCommand(
		["gh", "api", "--hostname", "github.com", endpoint, ...args],
		{ input, env, timeout: 30, allowNonZero: true },
	);
	const stdoutText = stdout.toString("utf8");
	if (code !== 0) {
		throw new Error(summarizeRestFailure(stdoutText, code, signal));
	}
	try {
		return JSON.parse(stdoutText);
	} catch {
		throw new Error("GitHub API の応答を JSON として読み取れません。");
	}
}

export async function githubGraphql(
	query,
	variables = {},
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	const { stdout, code, signal } = await runCommand(
		[
			"gh",
			"api",
			"--hostname",
			"github.com",
			"graphql",
			"--method",
			"POST",
			"--input",
			"-",
		],
		{
			input: JSON.stringify({ query, variables }),
			env,
			timeout: 30,
			allowNonZero: true,
		},
	);
	const stdoutText = stdout.toString("utf8");
	let result: {
		errors?: Array<{ type?: unknown; message?: unknown }>;
		data?: Record<string, unknown> | null;
	} | null = null;
	try {
		result = JSON.parse(stdoutText);
	} catch {
		if (code !== 0)
			throw new Error(summarizeRestFailure(stdoutText, code, signal));
		throw new Error("GitHub GraphQL API の応答を JSON として読み取れません。");
	}
	if (Array.isArray(result?.errors) && result.errors.length > 0) {
		const summary = summarizeGraphqlErrors(result.errors);
		throw new Error(
			`GitHub GraphQL API がエラーを返しました（${result.errors.length} 件）${summary ? `: ${summary}` : ""}。`,
		);
	}
	if (code !== 0)
		throw new Error(summarizeRestFailure(stdoutText, code, signal));
	if (!result || typeof result.data !== "object" || result.data === null) {
		throw new Error("GitHub GraphQL API の応答データが不正です。");
	}
	return result.data;
}

export async function verifyOpenPullRequest(
	url,
	{
		baseCommit,
		headCommit,
		env = process.env,
	}: {
		baseCommit?: string;
		headCommit?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	const parsed = parsePullRequestUrl(url);
	const pr = await githubApi(parsed.endpoint, [], "", { env });
	if (pr?.html_url?.toLowerCase() !== url.toLowerCase() || pr.state !== "open")
		throw new Error(
			"指定した URL のオープンな Pull Request を確認できません。",
		);
	if (
		(baseCommit && pr.base?.sha !== baseCommit) ||
		(headCommit && pr.head?.sha !== headCommit)
	)
		throw new Error(
			"Pull Request のベースまたはヘッドが評価時と異なります。レビューを実行し直してください。",
		);
	if (typeof pr.head?.sha !== "string" || !pr.head.sha)
		throw new Error("Pull Request のヘッドコミットを取得できません。");
	return {
		...parsed,
		pr,
		body: typeof pr.body === "string" ? pr.body : "",
		draft: Boolean(pr.draft),
		nodeId: typeof pr.node_id === "string" ? pr.node_id : null,
		baseSha: pr.base?.sha ?? null,
		headSha: pr.head.sha,
		headRef: pr.head?.ref ?? null,
	};
}

export async function addIssueLabels(
	target,
	issueNumber,
	labels,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) {
		throw new Error("ラベル付与先の Issue 番号が不正です。");
	}
	const normalized = Array.isArray(labels)
		? labels
				.filter((label) => typeof label === "string")
				.map((label) => label.trim())
				.filter(Boolean)
		: [];
	if (!normalized.length) {
		throw new Error("付与するラベルを 1 件以上指定してください。");
	}
	return await githubApi(
		`repos/${target.owner}/${target.repo}/issues/${issueNumber}/labels`,
		["--method", "POST", "--input", "-"],
		JSON.stringify({ labels: normalized }),
		{ env },
	);
}

export async function addIssueComment(
	target,
	issueNumber,
	body,
	{ env = process.env }: { env?: NodeJS.ProcessEnv } = {},
) {
	if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) {
		throw new Error("コメント投稿先の Issue 番号が不正です。");
	}
	if (typeof body !== "string" || !body.trim()) {
		throw new Error("Issue コメント本文は空にできません。");
	}
	return await githubApi(
		`repos/${target.owner}/${target.repo}/issues/${issueNumber}/comments`,
		["--method", "POST", "--input", "-"],
		JSON.stringify({ body: body.trim() }),
		{ env },
	);
}

// AI の文章はコードブロックに入れ、メンションや Markdown として解釈されないようにする。
export function asPlainText(value) {
	const longest = Math.max(
		2,
		...Array.from(value.matchAll(/~+/g), ([run]) => run.length),
	);
	const fence = "~".repeat(longest + 1);
	return `${fence}\n${value}\n${fence}`;
}
