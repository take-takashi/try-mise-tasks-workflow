import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand, runInteractiveCommand } from "./command.mts";
import { readJson } from "./json.mts";
import { roles } from "./review-data.mts";

export const supportedTiers = ["low", "medium", "high"] as const;
export type ModelTier = (typeof supportedTiers)[number];

export function normalizeTier(tier: unknown): ModelTier | null {
	if (tier === undefined || tier === null) return null;
	if (typeof tier !== "string" || !tier.trim()) {
		throw new Error(
			"--tier には low / medium / high のいずれかを指定してください。",
		);
	}
	const normalized = tier.trim().toLowerCase();
	if (!(supportedTiers as readonly string[]).includes(normalized)) {
		throw new Error(
			`--tier が不正です（${tier}）。low / medium / high のいずれかを指定してください。`,
		);
	}
	return normalized as ModelTier;
}

function resolveSetting(
	workflow,
	role,
	field,
	fallback,
	env,
	tier: ModelTier | null = null,
) {
	const scope = workflow.toUpperCase();
	field = field.toUpperCase();
	const keys = [];
	if (tier) {
		const tierKey = tier.toUpperCase();
		if (role) {
			keys.push(`MDW_TIER_${tierKey}_${scope}_${role.toUpperCase()}_${field}`);
		}
		keys.push(`MDW_TIER_${tierKey}_${scope}_${field}`);
		keys.push(`MDW_TIER_${tierKey}_${field}`);
	}
	if (role) {
		keys.push(`MDW_${scope}_${role.toUpperCase()}_${field}`);
		if (workflow === "review")
			keys.push(`AWF_REVIEW_${role.toUpperCase()}_${field}`);
	}
	keys.push(`MDW_${scope}_${field}`);
	if (workflow === "review") keys.push(`AWF_REVIEW_${field}`);
	keys.push(`MDW_DEFAULT_${field}`);
	for (const key of keys) {
		if (typeof env[key] === "string" && env[key].trim()) return env[key].trim();
	}
	return fallback;
}

export function resolveReviewSetting(
	role,
	field,
	fallback,
	env = process.env,
	tier: ModelTier | null = null,
) {
	return resolveSetting("review", role, field, fallback, env, tier);
}
export const supportedProviders = ["codex", "claude", "agy"] as const;

export function findExecutableOnPath(
	name,
	env = process.env,
	cwd = process.cwd(),
	platform = process.platform,
) {
	const delimiter = platform === "win32" ? ";" : path.delimiter;
	const rawPath =
		platform === "win32" ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
	const rawPathext =
		platform === "win32"
			? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
					.split(";")
					.map((ext) => ext.trim())
					.filter(Boolean)
			: [];
	const hasWindowsExt =
		platform === "win32" &&
		rawPathext.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase()));
	const extensions =
		platform === "win32"
			? [
					...new Set([
						...(hasWindowsExt ? [""] : []),
						...rawPathext.flatMap((ext) => [ext, ext.toLowerCase()]),
					]),
				]
			: [""];
	for (const dir of rawPath.split(delimiter)) {
		if (!dir) continue;
		for (const ext of extensions) {
			const candidateName =
				ext && !name.toLowerCase().endsWith(ext.toLowerCase())
					? `${name}${ext}`
					: name;
			const file = path.resolve(cwd, dir, candidateName);
			try {
				if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
				if (fs.statSync(file).isFile()) return file;
			} catch {}
		}
	}
	return null;
}

function executableOnPath(name, env, cwd) {
	const found = findExecutableOnPath(name, env, cwd);
	if (found) return found;
	throw new Error(`${name} CLI が見つかりません。`);
}
const agyEfforts = ["low", "medium", "high", "xhigh", "max"];
const agyModelEffortPattern = /-(low|medium|high|xhigh|max)$/;
const agyOrchestratorPattern = /orchestrator/i;

function agyModelEffort(model) {
	return typeof model === "string"
		? agyModelEffortPattern.exec(model)?.[1]
		: undefined;
}

function isAgyFixedBudgetModel(model) {
	return typeof model === "string" && agyOrchestratorPattern.test(model);
}

function agyEffortArgs(model, effort) {
	if (
		!model ||
		agyModelEffort(model) ||
		isAgyFixedBudgetModel(model) ||
		!effort
	)
		return [];
	return ["--effort", effort];
}

const agyReadOnlyGitCommands = [
	"command(git diff)",
	"command(git show)",
	"command(git log)",
	"command(git rev-parse)",
];

const agyDeniedGitArgPatterns = [
	"command(regex:^.*--output(?:=|\\s|$).*)",
	"command(regex:^.*--no-index(?:\\s|$).*)",
	"command(regex:^.*--ext-diff(?:\\s|$).*)",
	"command(regex:^.*--textconv(?:\\s|$).*)",
	"command(regex:^.*[;|&`<>].*)",
];

function parseToolNames(tools) {
	return String(tools ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

function agyStructuredPrompt(prompt, tools) {
	const allowedTools = parseToolNames(tools);
	if (!allowedTools.includes("Bash")) return prompt;
	return (
		`${prompt}\n\n` +
		"実行環境の制約: シェルコマンドで許可されているのは、単一の git diff / git show / git log / git rev-parse のみです。" +
		"; && || | ` < > によるコマンド連結や、git grep・git status・テスト実行など他のシェルコマンドは使用しないでください。" +
		"ファイルの閲覧やコード検索にはシェルコマンドを使わず、専用のファイル読み取り・検索ツールを使ってください。"
	);
}

function agyReadOnlySettings(tools) {
	const allowedTools = parseToolNames(tools);
	const allowBash = allowedTools.includes("Bash");
	const allowRead = ["Read", "Grep", "Glob"].some((name) =>
		allowedTools.includes(name),
	);
	const deny = [
		"write_file(*)",
		"read_url(*)",
		"execute_url(*)",
		"mcp(*)",
		...(allowBash ? agyDeniedGitArgPatterns : ["command(*)"]),
		...(!allowRead ? ["read_file(*)"] : []),
	];
	return JSON.stringify({
		agentMode: "",
		enableTerminalSandbox: true,
		toolPermission: "request-review",
		permissions: {
			allow: allowBash ? agyReadOnlyGitCommands : [],
			deny,
		},
	});
}

// 補助的なコマンド抑止ルール。主防御は OS サンドボックス境界および事後検証（.git・全 refs・保護対象パス）。
const agySandboxDeniedCommands = [
	"command(git push)",
	"command(git commit)",
	"command(git config)",
	"command(git branch)",
	"command(git switch)",
	"command(git checkout)",
	"command(git reset)",
	"command(git update-ref)",
	"command(gh)",
];

const claudeSandboxDeniedCommands = [
	"Bash(git push*)",
	"Bash(git commit*)",
	"Bash(git config*)",
	"Bash(git branch*)",
	"Bash(git switch*)",
	"Bash(git checkout*)",
	"Bash(git reset*)",
	"Bash(git update-ref*)",
	"Bash(gh *)",
];

function agyWritableSettings(
	cwd,
	{
		allowWritePaths = [],
		denyWritePaths = [],
		allowSandboxCommands = false,
	} = {},
) {
	const writeAllows =
		allowWritePaths.length > 0
			? [...new Set(allowWritePaths)].map(
					(entry) => `write_file(${path.resolve(cwd, entry)})`,
				)
			: [`write_file(${cwd})`];
	const deniedWriteRules = [
		...new Set([".git", ".claude", ".agents", ...denyWritePaths]),
	].map((entry) => `write_file(${path.resolve(cwd, entry)})`);
	return JSON.stringify({
		agentMode: "",
		enableTerminalSandbox: true,
		toolPermission: "request-review",
		permissions: {
			allow: [
				`read_file(${cwd})`,
				...writeAllows,
				...(allowSandboxCommands ? ["command(*)"] : []),
			],
			deny: [
				...(allowSandboxCommands ? agySandboxDeniedCommands : ["command(*)"]),
				"read_url(*)",
				"execute_url(*)",
				"mcp(*)",
				...deniedWriteRules,
			],
		},
	});
}

function claudeWritableSettings(
	denyWritePaths = [],
	{ allowSandboxCommands = false } = {},
) {
	const patterns = [
		...new Set([
			".git/**",
			".claude/**",
			".agents/**",
			".mise/conf.d/**",
			"mise/conf.d/**",
			"**/.mise/conf.d/**",
			"**/mise/conf.d/**",
			".mise/config*.toml",
			"mise/config*.toml",
			"**/.mise/config*.toml",
			"**/mise/config*.toml",
			"mise*.toml",
			".mise*.toml",
			".env*",
			...denyWritePaths.flatMap((entry) =>
				entry.includes(".") && !entry.startsWith(".")
					? [entry]
					: [`${entry}`, `${entry}/**`],
			),
		]),
	];
	const writeDeny = patterns.flatMap((pattern) => [
		`Edit(${pattern})`,
		`Write(${pattern})`,
	]);
	if (allowSandboxCommands) {
		return JSON.stringify({
			sandbox: {
				enabled: true,
				autoAllowBashIfSandboxed: true,
				allowUnsandboxedCommands: false,
				network: { allowedDomains: [] },
				filesystem: { denyWrite: patterns },
			},
			permissions: {
				deny: [
					"WebFetch(*)",
					"WebSearch(*)",
					...claudeSandboxDeniedCommands,
					...writeDeny,
				],
			},
		});
	}
	const deny = ["Bash(*)", ...writeDeny];
	return JSON.stringify({ permissions: { deny } });
}

function config(workflow, role, env, cwd, tier: ModelTier | null = null) {
	const setting = (field, fallback) =>
		resolveSetting(workflow, role, field, fallback, env, tier);
	const scope = `MDW_${workflow.toUpperCase()}${role ? `_${role.toUpperCase()}` : ""}`;
	const provider = setting("PROVIDER", "codex");
	const model = setting("MODEL", undefined);
	const effort = setting("EFFORT", "medium");
	const billing = setting("BILLING", "subscription");
	const validBilling =
		provider === "agy"
			? ["subscription", "api", "cli"]
			: ["subscription", "api"];
	if (!supportedProviders.includes(provider) || !validBilling.includes(billing))
		throw new Error(`${scope}_* の設定が不正です。`);
	if (provider === "codex" && billing !== "subscription")
		throw new Error("CodexのAPI課金はこのPoCでは対応していません。");
	if (provider === "agy" && billing === "api")
		throw new Error("agyのAPI課金はこのPoCでは対応していません。");
	const allowed =
		provider === "codex"
			? ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
			: provider === "claude"
				? ["low", "medium", "high", "xhigh", "max", "ultracode"]
				: agyEfforts;
	if (!allowed.includes(effort))
		throw new Error(
			`${scope}_EFFORT は ${provider} に対応する値を指定してください。`,
		);
	const resolvedEffort =
		provider === "agy"
			? !model || isAgyFixedBudgetModel(model)
				? null
				: (agyModelEffort(model) ?? effort)
			: effort;
	const resolvedBilling = provider === "agy" ? "cli" : billing;
	return {
		provider,
		model,
		effort: resolvedEffort,
		billing: resolvedBilling,
		executable: executableOnPath(provider, env, cwd),
	};
}
const secretEnvPattern =
	/(?:TOKEN|SECRET|API_?KEY|PRIVATE_?KEY|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH(?:_|$))/i;
const explicitSecretEnvKeys = new Set([
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"OPENAI_API_KEY",
	"CODEX_API_KEY",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"MDW_ANTHROPIC_API_KEY",
	"AWF_ANTHROPIC_API_KEY",
	"REVIEW_ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"NPM_TOKEN",
	"NODE_AUTH_TOKEN",
]);

export function stripSecretEnvironment(
	environment: NodeJS.ProcessEnv = process.env,
) {
	const sanitized: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(environment)) {
		if (explicitSecretEnvKeys.has(key) || secretEnvPattern.test(key)) continue;
		sanitized[key] = value;
	}
	return sanitized;
}

export function childEnvironment(
	provider,
	billing,
	environment = process.env,
	{ stripSecrets = false } = {},
) {
	const env = { ...environment };
	const apiKey = env.MDW_ANTHROPIC_API_KEY || env.AWF_ANTHROPIC_API_KEY || "";
	const sanitized = stripSecrets ? stripSecretEnvironment(env) : env;
	for (const key of [
		"MDW_ANTHROPIC_API_KEY",
		"AWF_ANTHROPIC_API_KEY",
		"REVIEW_ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"CODEX_API_KEY",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
		"CLAUDE_CODE_USE_BEDROCK",
		"CLAUDE_CODE_USE_VERTEX",
		"CLAUDE_CODE_USE_FOUNDRY",
		"CLAUDE_CODE_USE_GATEWAY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"GOOGLE_GENAI_USE_VERTEXAI",
		"AGY_ADC_AUTH",
	])
		delete sanitized[key];
	if (provider === "claude" && billing === "api") {
		if (!apiKey)
			throw new Error("Claude APIには MDW_ANTHROPIC_API_KEY が必要です。");
		sanitized.ANTHROPIC_API_KEY = apiKey;
	}
	return sanitized;
}
export const maxTimeoutSeconds = 86400;

export const timeoutConfigs = {
	implement: {
		envKey: "MDW_IMPLEMENT_TIMEOUT_SECONDS",
		defaultSeconds: 1200,
	},
	review: {
		envKey: "MDW_REVIEW_TIMEOUT_SECONDS",
		defaultSeconds: 600,
	},
	review_fix: {
		envKey: "MDW_REVIEW_FIX_TIMEOUT_SECONDS",
		defaultSeconds: 600,
	},
	verify: {
		envKey: "MDW_VERIFY_TIMEOUT_SECONDS",
		defaultSeconds: 600,
	},
	triage: {
		envKey: "MDW_TRIAGE_TIMEOUT_SECONDS",
		defaultSeconds: 300,
	},
	commit: {
		envKey: "MDW_COMMIT_TIMEOUT_SECONDS",
		defaultSeconds: 300,
	},
	worktree: {
		envKey: "MDW_WORKTREE_TIMEOUT_SECONDS",
		defaultSeconds: 300,
	},
} as const;

export type TimeoutRole = keyof typeof timeoutConfigs;

export function resolveTimeoutRole(
	workflow: string,
	role?: string,
): TimeoutRole {
	if (role === "implement" || workflow === "implement" || workflow === "auto") {
		return "implement";
	}
	if (workflow === "review_fix" || (workflow === "review" && role === "fix")) {
		return "review_fix";
	}
	if (Object.hasOwn(timeoutConfigs, workflow)) {
		return workflow as TimeoutRole;
	}
	throw new Error(
		`不明なタイムアウト役割です: ${workflow}${role ? `:${role}` : ""}`,
	);
}

function parseTimeoutSeconds(key: string, raw: string) {
	const trimmed = raw.trim();
	if (!/^\+?\d+$/.test(trimmed)) {
		throw new Error(
			`${key} は 1 以上 ${maxTimeoutSeconds} 以下の正の整数を指定してください。`,
		);
	}
	const value = Number(trimmed);
	if (!Number.isSafeInteger(value) || value < 1 || value > maxTimeoutSeconds) {
		throw new Error(
			`${key} は 1 以上 ${maxTimeoutSeconds} 以下の正の整数を指定してください。`,
		);
	}
	return value;
}

export function timeoutSeconds(
	role: TimeoutRole = "review",
	env: NodeJS.ProcessEnv = process.env,
) {
	if (!Object.hasOwn(timeoutConfigs, role)) {
		throw new Error(`不明なタイムアウト役割です: ${String(role)}`);
	}
	const { envKey, defaultSeconds } = timeoutConfigs[role];
	for (const key of [envKey, "MDW_DEFAULT_TIMEOUT_SECONDS"]) {
		const raw = env[key];
		if (typeof raw === "string" && raw.trim() !== "") {
			return parseTimeoutSeconds(key, raw);
		}
	}
	return defaultSeconds;
}
const maxDeniedActionItems = 5;
const maxDeniedFieldLength = 160;
const allowedDeniedMetadataKeys = new Set([
	"code",
	"error_code",
	"errorcode",
	"type",
	"kind",
	"category",
	"status",
	"decision",
	"source",
]);
const subcommandExecutables = new Set([
	"git",
	"gh",
	"mise",
	"npm",
	"pnpm",
	"yarn",
	"npx",
	"docker",
	"kubectl",
	"cargo",
	"go",
	"uv",
	"pip",
	"brew",
	"apt",
	"systemctl",
]);
const deniedCommandSecretPrefixPattern =
	/^(?:sk|pk|rk|gh[pousr]|glpat|xox[baprs]|akia|asia)[-_]/i;
const deniedPathTargetKeys = [
	"path",
	"file_path",
	"filePath",
	"target_path",
	"targetPath",
	"target",
	"file",
	"Path",
	"TargetFile",
] as const;
const deniedCommandTargetKeys = ["command", "cmd", "CommandLine"] as const;
const deniedUrlTargetKeys = ["url", "uri", "Url"] as const;
const deniedPolicyTargetKeys = ["permission", "rule"] as const;

function sanitizeDeniedText(value: unknown, maxLen = maxDeniedFieldLength) {
	if (typeof value !== "string") return "";
	let normalized = "";
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		normalized += code <= 0x1f || code === 0x7f ? " " : value[index];
	}
	const trimmed = normalized.replace(/\s+/g, " ").trim();
	if (!trimmed) return "";
	return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

function sanitizeDeniedUrl(raw: unknown) {
	if (typeof raw !== "string") return "";
	const trimmed = sanitizeDeniedText(raw, 2048);
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		if (parsed.host) {
			return sanitizeDeniedText(`${parsed.protocol}//${parsed.host}`);
		}
		return sanitizeDeniedText(`${parsed.protocol}[redacted]`);
	} catch {
		return "[redacted-url]";
	}
}

function sanitizeDeniedPathTarget(value: unknown) {
	const text = sanitizeDeniedText(value);
	if (!text) return "";
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
		return sanitizeDeniedUrl(value);
	}
	return text;
}

function sanitizeDeniedCommand(raw: unknown) {
	if (typeof raw !== "string") return "";
	const normalized = sanitizeDeniedText(raw, 2048);
	if (!normalized) return "";
	let rest = normalized;
	let hadLeadingEnv = false;
	while (rest) {
		const envMatch =
			/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+)(?:\s+|$)/.exec(
				rest,
			);
		if (!envMatch) break;
		hadLeadingEnv = true;
		rest = rest.slice(envMatch[0].length);
	}
	if (!rest) return "[redacted-command]";
	const tokens = rest.split(/\s+/).filter(Boolean);
	const firstToken = tokens[0];
	if (!firstToken || !/^[A-Za-z0-9._/+~-]+$/.test(firstToken)) {
		return "[redacted-command]";
	}
	const execName = firstToken.includes("/")
		? path.posix.basename(firstToken)
		: firstToken;
	if (
		!/^[a-z][a-z0-9.+-]{0,31}$/.test(execName) ||
		deniedCommandSecretPrefixPattern.test(execName)
	) {
		return "[redacted-command]";
	}
	if (subcommandExecutables.has(execName) && tokens.length >= 2) {
		const subcommand = tokens[1];
		if (
			/^[a-z][a-z0-9:-]{0,31}$/.test(subcommand) &&
			!deniedCommandSecretPrefixPattern.test(subcommand)
		) {
			return tokens.length > 2 || hadLeadingEnv
				? `${execName} ${subcommand} …`
				: `${execName} ${subcommand}`;
		}
	}
	return tokens.length > 1 || hadLeadingEnv ? `${execName} …` : execName;
}

function firstStringField(
	record: Record<string, unknown> | null | undefined,
	keys: readonly string[],
) {
	if (!record || typeof record !== "object") return "";
	for (const key of keys) {
		const text = sanitizeDeniedText(record[key]);
		if (text) return text;
	}
	return "";
}

function firstMappedField(
	record: Record<string, unknown> | null | undefined,
	keys: readonly string[],
	mapper: (value: unknown) => string,
) {
	if (!record || typeof record !== "object") return "";
	for (const key of keys) {
		const text = mapper(record[key]);
		if (text) return text;
	}
	return "";
}

function parseNestedRecord(candidate: unknown): Record<string, unknown> | null {
	if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
		return candidate as Record<string, unknown>;
	}
	if (typeof candidate === "string" && candidate.trim().startsWith("{")) {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {}
	}
	return null;
}

function redactDeniedObject(record: Record<string, unknown>) {
	const summary: Record<string, string | number | boolean> = {};
	for (const [key, value] of Object.entries(record)) {
		if (!allowedDeniedMetadataKeys.has(key.toLowerCase())) continue;
		if (typeof value === "number" || typeof value === "boolean") {
			summary[key] = value;
		} else if (typeof value === "string") {
			const text = sanitizeDeniedText(value, 64);
			if (text) summary[key] = text;
		}
	}
	if (Object.keys(summary).length > 0) {
		return sanitizeDeniedText(JSON.stringify(summary));
	}
	const keys = Object.keys(record)
		.map((key) => sanitizeDeniedText(key, 40))
		.filter(Boolean);
	if (keys.length === 0) return "";
	const shownKeys = keys.slice(0, maxDeniedActionItems);
	const suffix =
		keys.length > shownKeys.length
			? `, …+${keys.length - shownKeys.length}`
			: "";
	return sanitizeDeniedText(`redacted(keys: ${shownKeys.join(", ")}${suffix})`);
}

function formatSingleDeniedAction(item: unknown) {
	if (typeof item === "string") return sanitizeDeniedText(item) || "unknown";
	if (!item || typeof item !== "object" || Array.isArray(item)) {
		return sanitizeDeniedText(String(item)) || "unknown";
	}
	const record = item as Record<string, unknown>;
	const primaryTool = firstStringField(record, [
		"action",
		"tool_name",
		"toolName",
		"tool",
		"name",
	]);
	const displayName = firstStringField(record, ["display_name", "displayName"]);
	const toolLabel =
		primaryTool &&
		displayName &&
		primaryTool.toLowerCase() !== displayName.toLowerCase()
			? `${primaryTool} (${displayName})`
			: primaryTool || displayName;

	let nestedInput: Record<string, unknown> | null = null;
	for (const candidate of [
		record.tool_input,
		record.input,
		record.args,
		record.arguments,
		record.params,
	]) {
		nestedInput = parseNestedRecord(candidate);
		if (nestedInput) break;
	}

	const target =
		firstMappedField(record, deniedPathTargetKeys, sanitizeDeniedPathTarget) ||
		firstMappedField(
			nestedInput,
			deniedPathTargetKeys,
			sanitizeDeniedPathTarget,
		) ||
		firstMappedField(record, deniedCommandTargetKeys, sanitizeDeniedCommand) ||
		firstMappedField(
			nestedInput,
			deniedCommandTargetKeys,
			sanitizeDeniedCommand,
		) ||
		firstMappedField(record, deniedUrlTargetKeys, sanitizeDeniedUrl) ||
		firstMappedField(nestedInput, deniedUrlTargetKeys, sanitizeDeniedUrl) ||
		firstStringField(record, deniedPolicyTargetKeys);

	const reason = firstStringField(record, [
		"reason",
		"message",
		"detail",
		"description",
		"summary",
	]);

	if (toolLabel) {
		let formatted = target ? `${toolLabel}: ${target}` : toolLabel;
		if (
			reason &&
			reason !== target &&
			reason.toLowerCase() !== toolLabel.toLowerCase()
		) {
			formatted += target ? ` (${reason})` : `: ${reason}`;
		}
		return formatted;
	}
	if (target) {
		return reason && reason !== target ? `${target} (${reason})` : target;
	}
	if (reason) return reason;
	return redactDeniedObject(record) || "unknown";
}

export function formatDeniedActions(denials: unknown[]) {
	if (!Array.isArray(denials) || denials.length === 0) return "";
	const shown = denials
		.slice(0, maxDeniedActionItems)
		.map((item) => formatSingleDeniedAction(item));
	const remaining = denials.length - shown.length;
	return remaining > 0
		? `${shown.join(", ")} 他 ${remaining} 件`
		: shown.join(", ");
}

// 一つの実行環境を保持し、認証確認と AI CLI の呼び出しに同じ設定を使う。
export class AgentClient {
	readonly cwd: string;
	readonly workflow: string;
	readonly tier: ModelTier | null;
	#environment;
	#run;
	#interactive;

	constructor({
		cwd = process.env.MISE_ORIGINAL_CWD || process.cwd(),
		environment = process.env,
		run = runCommand,
		interactive = runInteractiveCommand,
		workflow = "review",
		tier = null,
	}: {
		cwd?: string;
		environment?: NodeJS.ProcessEnv;
		run?: typeof runCommand;
		interactive?: typeof runInteractiveCommand;
		workflow?: string;
		tier?: ModelTier | string | null;
	} = {}) {
		this.cwd = path.resolve(cwd);
		this.#environment = { ...environment };
		this.#run = run;
		this.#interactive = interactive;
		this.workflow = workflow;
		this.tier = normalizeTier(tier);
	}

	config(role?: string, { tier }: { tier?: ModelTier | string | null } = {}) {
		const effectiveTier = tier !== undefined ? normalizeTier(tier) : this.tier;
		return config(
			this.workflow,
			role,
			this.#environment,
			this.cwd,
			effectiveTier,
		);
	}

	timeoutSeconds(role?: string) {
		return timeoutSeconds(
			resolveTimeoutRole(this.workflow, role),
			this.#environment,
		);
	}

	async check(
		reviewers = this.workflow === "review" ? Object.keys(roles) : [undefined],
		{ log = console.log } = {},
	) {
		if (!["interview", "issue"].includes(this.workflow)) {
			const timeoutRoles = new Set(
				reviewers.map((role) => resolveTimeoutRole(this.workflow, role)),
			);
			for (const timeoutRole of timeoutRoles) {
				timeoutSeconds(timeoutRole, this.#environment);
			}
		}
		for (const role of reviewers) {
			const { provider, billing, executable } = this.config(role);
			const env = childEnvironment(provider, billing, this.#environment);
			if (provider === "codex") {
				const result = await this.#run([executable, "login", "status"], {
					env,
					cwd: this.cwd,
					timeout: 30,
				});
				if (
					!(result.stdout.toString() + result.stderr.toString()).includes(
						"Logged in using ChatGPT",
					)
				)
					throw new Error("CodexのChatGPT認証を確認できません。");
			} else if (provider === "claude") {
				const result = await this.#run([executable, "auth", "status"], {
					env,
					cwd: this.cwd,
					timeout: 30,
				});
				let status: { authMethod?: string };
				try {
					status = JSON.parse(result.stdout.toString("utf8"));
				} catch {
					throw new Error("Claudeの認証状態を読み取れません。");
				}
				if (
					status?.authMethod !== (billing === "api" ? "api_key" : "claude.ai")
				)
					throw new Error(
						"Claudeの認証方式が指定した " + billing + " と一致しません。",
					);
			} else {
				const result = await this.#run([executable, "models"], {
					env,
					cwd: this.cwd,
					timeout: 30,
				});
				if (!result.stdout.toString("utf8").trim())
					throw new Error(
						"agy の利用可能なモデルを確認できません。agy にログインしているか確認してください。",
					);
				log(
					`${role ?? this.workflow}: agy の設定と利用可能なモデルを確認しました（課金先・アカウントは agy CLI のログイン設定に従います）。`,
				);
				continue;
			}
			log(`${role ?? this.workflow}: ${provider} の設定と認証を確認しました。`);
		}
	}

	interactiveCommand(settings, prompt) {
		const { provider, model, effort, billing, executable } = settings;
		if (provider === "agy") {
			return {
				executable,
				args: [
					...agyEffortArgs(model, effort),
					...(model ? ["--model", model] : []),
					`--prompt-interactive=${prompt}`,
				],
				env: childEnvironment(provider, billing, this.#environment),
			};
		}
		const args =
			provider === "codex"
				? [
						"--sandbox",
						"workspace-write",
						"--ask-for-approval",
						"on-request",
						"-c",
						`model_reasoning_effort=${JSON.stringify(effort)}`,
					]
				: ["--effort", effort];
		return {
			executable,
			args: [...args, ...(model ? ["--model", model] : []), prompt],
			env: childEnvironment(provider, billing, this.#environment),
		};
	}

	async runInteractive(settings, prompt) {
		return await this.#interactive(
			this.interactiveCommand(settings, prompt),
			this.cwd,
		);
	}

	async #executeStructured(
		settings,
		prompt,
		schema,
		{
			codexSandbox,
			claudeTools,
			claudePermissionMode,
			claudeExtraArgs = [],
			agySettings,
			agyInput,
			stripSecrets = false,
			role,
		},
	) {
		const { provider, model, effort, billing, executable } = settings;
		const opts = { stripSecrets };
		const env = childEnvironment(provider, billing, this.#environment, opts);
		const timeout = this.timeoutSeconds(role);
		let data: ReturnType<typeof readJson>;
		let permissionDenials = 0;
		if (provider === "codex") {
			const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-review-"));
			try {
				const schemaFile = path.join(temporary, "schema.json"),
					resultFile = path.join(temporary, "response.json");
				fs.writeFileSync(schemaFile, JSON.stringify(schema), "utf8");
				await this.#run(
					[
						executable,
						"exec",
						"--ignore-user-config",
						"-c",
						'model_provider="openai"',
						"-c",
						"model_reasoning_effort=" + JSON.stringify(effort),
						"--sandbox",
						codexSandbox,
						"--ephemeral",
						...(model ? ["--model", model] : []),
						"--output-schema",
						schemaFile,
						"-o",
						resultFile,
						"-",
					],
					{ cwd: this.cwd, env, input: prompt, timeout },
				);
				data = readJson(resultFile);
			} finally {
				fs.rmSync(temporary, { recursive: true, force: true });
			}
		} else if (provider === "claude") {
			const result = await this.#run(
				[
					executable,
					"-p",
					...(model ? ["--model", model] : []),
					"--effort",
					effort,
					"--tools",
					claudeTools,
					"--permission-mode",
					claudePermissionMode,
					...claudeExtraArgs,
					"--strict-mcp-config",
					"--no-chrome",
					"--no-session-persistence",
					"--output-format",
					"json",
					"--json-schema",
					JSON.stringify(schema),
				],
				{ cwd: this.cwd, env, input: prompt, timeout },
			);
			let envelope: {
				is_error?: boolean;
				structured_output: ReturnType<typeof readJson>;
				permission_denials?: unknown[];
			};
			try {
				envelope = JSON.parse(result.stdout.toString("utf8"));
			} catch {
				throw new Error("Claudeの出力が不正なJSONです。");
			}
			if (
				!envelope ||
				envelope.is_error ||
				!("structured_output" in envelope) ||
				envelope.structured_output === null
			) {
				if (
					Array.isArray(envelope?.permission_denials) &&
					envelope.permission_denials.length
				) {
					const details = formatDeniedActions(envelope.permission_denials);
					throw new Error(
						`Claudeのツール使用が拒否されたため、構造化出力を取得できませんでした（${details}）。`,
					);
				}
				throw new Error("Claudeの構造化出力がありません。");
			}
			data = envelope.structured_output;
			permissionDenials = envelope.permission_denials?.length ?? 0;
		} else {
			const result = await this.#run(
				[
					executable,
					"--input-format",
					"text",
					"--sandbox",
					"--disable-slash-commands",
					"--settings",
					agySettings,
					"--output-format",
					"json",
					"--json-schema",
					JSON.stringify(schema),
					"--print-timeout",
					`${timeout}s`,
					...agyEffortArgs(model, effort),
					...(model ? ["--model", model] : []),
				],
				{
					cwd: this.cwd,
					env,
					input: agyInput,
					timeout,
				},
			);
			let envelope: {
				status?: string;
				structured_output: ReturnType<typeof readJson>;
				denied_actions?: unknown[];
			};
			try {
				envelope = JSON.parse(result.stdout.toString("utf8"));
			} catch {
				throw new Error("agyの出力が不正なJSONです。");
			}
			if (
				envelope?.status !== "SUCCESS" ||
				!("structured_output" in envelope) ||
				envelope.structured_output === null
			) {
				if (
					Array.isArray(envelope?.denied_actions) &&
					envelope.denied_actions.length
				) {
					const details = formatDeniedActions(envelope.denied_actions);
					throw new Error(
						`agyのツール使用が拒否されたため、構造化出力を取得できませんでした（${details}）。`,
					);
				}
				throw new Error("agyの構造化出力がありません。");
			}
			data = envelope.structured_output;
			permissionDenials = envelope.denied_actions?.length ?? 0;
		}
		return { data, permissionDenials };
	}

	async runStructured(
		settings,
		prompt,
		schema,
		{
			tools = "Read,Grep,Glob,Bash",
			role,
		}: { tools?: string; role?: string } = {},
	) {
		return await this.#executeStructured(settings, prompt, schema, {
			codexSandbox: "read-only",
			claudeTools: tools,
			claudePermissionMode: "plan",
			agySettings: agyReadOnlySettings(tools),
			agyInput: agyStructuredPrompt(prompt, tools),
			role,
		});
	}

	assertWritableProvider(
		settings,
		role?: string,
		{ allowSandboxCommands = false }: { allowSandboxCommands?: boolean } = {},
	) {
		const envKeyPrefix = `MDW_${this.workflow.toUpperCase()}${role ? `_${role.toUpperCase()}` : ""}`;
		if (settings?.provider === "codex") {
			const envKey = `${envKeyPrefix}_PROVIDER`;
			const reason = allowSandboxCommands
				? "保護対象パスへの書き込み禁止をプロバイダー側で指定できないため"
				: "シェル実行を禁止できないため";
			throw new Error(
				`書き込みを伴う構造化実行では${reason} codex は使用できません。${envKey} に agy または claude を指定してください。`,
			);
		}
		if (
			allowSandboxCommands &&
			settings?.provider === "claude" &&
			settings?.billing === "api"
		) {
			throw new Error(
				`サンドボックス内コマンド実行を許可する工程では ANTHROPIC_API_KEY のシェル露出を防ぐため claude の api 課金は使用できません。${envKeyPrefix}_BILLING=subscription または ${envKeyPrefix}_PROVIDER=agy を指定してください。`,
			);
		}
	}

	async runWritableStructured(
		settings,
		prompt,
		schema,
		{
			allowWritePaths = [],
			denyWritePaths = [],
			allowSandboxCommands = false,
			role,
		}: {
			allowWritePaths?: string[];
			denyWritePaths?: string[];
			allowSandboxCommands?: boolean;
			role?: string;
		} = {},
	) {
		this.assertWritableProvider(settings, role, { allowSandboxCommands });
		return await this.#executeStructured(settings, prompt, schema, {
			codexSandbox: "workspace-write",
			claudeTools: allowSandboxCommands
				? "Read,Grep,Glob,Edit,Write,Bash"
				: "Read,Grep,Glob,Edit,Write",
			claudePermissionMode: "acceptEdits",
			claudeExtraArgs: [
				"--setting-sources",
				"",
				"--settings",
				claudeWritableSettings(denyWritePaths, { allowSandboxCommands }),
			],
			agySettings: agyWritableSettings(this.cwd, {
				allowWritePaths,
				denyWritePaths,
				allowSandboxCommands,
			}),
			agyInput: prompt,
			stripSecrets: allowSandboxCommands,
			role,
		});
	}
}

export async function check(reviewers = Object.keys(roles)) {
	await new AgentClient().check(reviewers);
}
