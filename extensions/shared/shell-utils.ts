export type BashRisk = "safe" | "dangerous" | "catastrophic";

export interface ShellClassification {
	risk: BashRisk;
	reason?: string;
}

interface RiskRule {
	pattern: RegExp;
	reason: string;
}

const CATASTROPHIC_RULES: RiskRule[] = [
	{
		pattern:
			/\brm\s+(?:(?:-{1,2}[a-zA-Z-]*[rf][a-zA-Z-]*|--no-preserve-root|--)\s+)+["']?(?:\/\*?|~(?:\/\*?)?|\$\{?HOME\}?(?:\/\*?)?)["']?(?:\s|$)/,
		reason: "recursive/forced deletion targeting root or home directory",
	},
	{ pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/i, reason: "formats a filesystem" },
	{
		pattern: /\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|mmcblk)/i,
		reason: "raw block-device write via dd",
	},
	{ pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bomb" },
	{ pattern: /\bchmod\s+(?:-[a-zA-Z]+\s+)*777\s+\/(?:\s|$)/i, reason: "world-writable chmod on root" },
	{ pattern: /\b(?:Format-Volume|Clear-Disk)\b/i, reason: "formats or wipes a disk volume" },
];

const DANGEROUS_RULES: RiskRule[] = [
	{
		pattern: /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r|[rR])\b/i,
		reason: "recursive file deletion",
	},
	{ pattern: /\brm\s+--recursive\b/i, reason: "recursive file deletion" },
	{
		pattern: /\b(?:Remove-Item|ri|del|rd)\b[^\n]*-(?:Recurse|Force)\b/i,
		reason: "PowerShell recursive/forced file removal",
	},
	{ pattern: /\bsudo\b|\bdoas\b/i, reason: "elevated privileges (sudo/doas)" },
	{
		pattern:
			/\bgit\s+(?:push\b[^\n]*(?:--force(?:-with-lease)?|-f\b|\s\+[^\s]+)|reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*|checkout\s+(?:--\s+)?(?:\.|HEAD\s+--\s+\.)|restore\s+(?:--staged\s+)?(?:\.|:))/i,
		reason: "destructive git operation (force-push, hard reset, clean, or discard)",
	},
	{ pattern: /\bgit\s+branch\s+-[dD]\b/i, reason: "deletes a git branch" },
	{
		pattern: /\bgit\s+(?:update-ref|reflog\s+expire|filter-branch|filter-repo)\b/i,
		reason: "rewrites git refs or history",
	},
	{
		pattern: /\b(?:sed|perl)\b[^\n]*(?:\s-i\b|\s-pi\b|--in-place)/i,
		reason: "in-place file modification via sed/perl",
	},
	{
		pattern: /\bfind\b[^\n]*-(?:delete|exec|execdir|ok|okdir)\b/i,
		reason: "find with -delete or -exec",
	},
	{ pattern: /(?:^|[;&|]\s*)dd\s+/i, reason: "raw copy via dd" },
	{ pattern: /(?:^|[;&|]\s*)(?:truncate|shred)\s+/i, reason: "destructive file truncation/shredding" },
	{ pattern: /\bchmod\b[^\n]*(?:777|-R)/i, reason: "recursive or world-writable chmod" },
	{ pattern: /\bchown\s+-R\b/i, reason: "recursive ownership change" },
	{ pattern: /\bkill\s+-9\b/i, reason: "force-kills a process (SIGKILL)" },
	{
		pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|fi|da)?sh\b/i,
		reason: "pipes remote script directly into a shell",
	},
	{
		pattern: /\b(?:ba|z|fi|da)?sh\s+<\(\s*(?:curl|wget)\b/i,
		reason: "executes remote script via process substitution",
	},
	{
		pattern: /\b(?:Invoke-Expression|iex)\b[^\n]*(?:Invoke-WebRequest|iwr|irm|Invoke-RestMethod|curl|wget)/i,
		reason: "executes remote PowerShell script",
	},
	{
		pattern: /\b(?:npm|pnpm|yarn)\s+(?:install|i|add|remove|uninstall|publish|link|unlink)\b/i,
		reason: "modifies or publishes Node packages",
	},
	{ pattern: /\bpip3?\s+(?:install|uninstall)\b/i, reason: "modifies Python packages" },
	{
		pattern: /\b(?:apt|apt-get|dnf|yum|pacman|brew)\s+(?:install|remove|upgrade|update|purge)\b/i,
		reason: "modifies system packages",
	},
	{ pattern: /\bdocker\s+system\s+prune\b/i, reason: "prunes Docker images/containers/volumes" },
	{ pattern: /\bterraform\s+destroy\b/i, reason: "destroys Terraform infrastructure" },
	{ pattern: /\bkubectl\s+delete\b/i, reason: "deletes Kubernetes resources" },
	{ pattern: /\b(?:shutdown|reboot|poweroff|halt|Stop-Computer|Restart-Computer)\b/i, reason: "shuts down or reboots host" },
	{ pattern: /\bsystemctl\s+(?:start|stop|restart|disable|enable)\b/i, reason: "changes system services" },
	{ pattern: /\b(?:pkill|killall|Stop-Process)\b/i, reason: "terminates processes by pattern" },
];

/** Join backslash/backtick line continuations before line- or separator-based checks. */
function joinContinuations(command: string): string {
	return command.replace(/(?:\\|`)\r?\n/g, " ");
}

export function classifyBashCommandWithReason(command: string): ShellClassification {
	const lines = joinContinuations(command)
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+/g, " ").trim())
		.filter(Boolean);

	for (const line of lines) {
		for (const rule of CATASTROPHIC_RULES) {
			if (rule.pattern.test(line)) return { risk: "catastrophic", reason: rule.reason };
		}
	}
	for (const line of lines) {
		for (const rule of DANGEROUS_RULES) {
			if (rule.pattern.test(line)) return { risk: "dangerous", reason: rule.reason };
		}
	}
	return { risk: "safe" };
}

export function classifyBashCommand(command: string): BashRisk {
	return classifyBashCommandWithReason(command).risk;
}

interface ShellRedirection {
	target?: string;
	/** The operator ended the token, so the target is the next word. */
	consumesNext: boolean;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | null = null;
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index];
		if (quote) {
			current += char;
			if (char === quote) quote = null;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			continue;
		}
		if (char === "\\" && index + 1 < command.length) {
			current += char + command[index + 1];
			index += 1;
			continue;
		}
		if (char === "\n" || char === ";") {
			segments.push(current);
			current = "";
			continue;
		}
		if (char === "|" && command[index - 1] !== ">") {
			segments.push(current);
			current = "";
			if (command[index + 1] === "|") index += 1;
			continue;
		}
		if (char === "&" && command[index + 1] === "&") {
			segments.push(current);
			current = "";
			index += 1;
			continue;
		}
		current += char;
	}
	segments.push(current);
	return segments.map((segment) => segment.trim()).filter(Boolean);
}

/** Split one command segment on whitespace, keeping quotes so callers can tell data from operators. */
function tokenizeSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let started = false;
	let quote: string | null = null;
	const flush = (): void => {
		if (!started) return;
		tokens.push(current);
		current = "";
		started = false;
	};
	for (let index = 0; index < segment.length; index += 1) {
		const char = segment[index];
		if (quote) {
			current += char;
			if (char === quote) quote = null;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			started = true;
			continue;
		}
		if (char === "\\" && index + 1 < segment.length) {
			current += char + segment[index + 1];
			index += 1;
			started = true;
			continue;
		}
		if (/\s/.test(char)) {
			flush();
			continue;
		}
		current += char;
		started = true;
	}
	flush();
	return tokens;
}

function unquote(raw: string): string {
	if (raw.length < 2) return raw;
	const first = raw[0];
	if ((first === "'" || first === '"') && raw[raw.length - 1] === first) return raw.slice(1, -1);
	return raw;
}

function findUnquotedGt(raw: string): number {
	let quote: string | null = null;
	for (let index = 0; index < raw.length; index += 1) {
		const char = raw[index];
		if (quote) {
			if (char === quote) quote = null;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\") {
			index += 1;
			continue;
		}
		if (char === ">") return index;
	}
	return -1;
}

/** Read one `>`, `>>`, `>|`, `N>`, or `&>` operator from a token; file-descriptor dupes yield no target. */
function readRedirection(raw: string, next: string | undefined): ShellRedirection | undefined {
	const index = findUnquotedGt(raw);
	if (index === -1) return undefined;
	let cursor = index + 1;
	if (raw[cursor] === ">") cursor += 1;
	if (raw[cursor] === "|") cursor += 1;
	const rest = raw.slice(cursor);
	if (rest.startsWith("&")) return { consumesNext: false };
	if (rest) return { target: unquote(rest), consumesNext: false };
	const following = next === undefined ? undefined : unquote(next);
	if (!following || following.startsWith("&")) return { consumesNext: next !== undefined };
	return { target: following, consumesNext: true };
}

function downloadTargets(command: string, args: string[]): string[] {
	const flags = command === "wget" ? ["-o", "-O"] : ["-o"];
	const targets: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		const inline = /^--output=(.+)$/.exec(arg);
		if (inline) {
			targets.push(inline[1]);
			continue;
		}
		if (arg !== "--output" && !flags.includes(arg)) continue;
		const next = args[index + 1];
		if (next && !next.startsWith("-")) {
			targets.push(next);
			index += 1;
		}
	}
	return targets;
}

function sedInPlaceTargets(args: string[]): string[] {
	const flagIndex = args.findIndex((arg) => /^-[a-zA-Z]*i/.test(arg) || /^--in-place(=|$)/.test(arg));
	if (flagIndex === -1) return [];
	const hasScriptFlag = args
		.slice(0, flagIndex)
		.some((arg) => arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file");
	const rest = args.slice(flagIndex + 1).filter((arg) => !arg.startsWith("-"));
	return hasScriptFlag ? rest : rest.slice(1);
}

function segmentWriteTargets(segment: string): string[] {
	const raw = tokenizeSegment(segment);
	const targets: string[] = [];
	for (let index = 0; index < raw.length; index += 1) {
		const redirection = readRedirection(raw[index], raw[index + 1]);
		if (!redirection) continue;
		if (redirection.target) targets.push(redirection.target);
		if (redirection.consumesNext) index += 1;
	}

	const words = raw.map(unquote);
	const commandIndex = words.findIndex((word) => !ASSIGNMENT.test(word));
	if (commandIndex === -1) return targets;
	const command = words[commandIndex].slice(words[commandIndex].lastIndexOf("/") + 1);
	const args = words.slice(commandIndex + 1);
	const positional = args.filter((arg) => !arg.startsWith("-"));

	if (command === "tee") targets.push(...positional);
	else if (command === "cp" || command === "mv") {
		if (positional.length >= 2) targets.push(positional[positional.length - 1]);
	} else if (command === "curl" || command === "wget") targets.push(...downloadTargets(command, args));
	else if (command === "sed") targets.push(...sedInPlaceTargets(args));
	return targets;
}

/**
 * Best-effort write targets in a shell command: redirections, tee, cp/mv destinations,
 * downloader output flags, and sed in-place files. Not a shell parser; input is data.
 */
export function extractShellWriteTargets(command: string): string[] {
	const targets: string[] = [];
	for (const segment of splitShellSegments(joinContinuations(command))) {
		targets.push(...segmentWriteTargets(segment));
	}
	return [...new Set(targets)].filter((target) => target.length > 0 && target !== "/dev/null");
}

export const DEFAULT_SHELL_TIMEOUT_SECONDS = 180;
export const SHELL_TIMEOUT_ENV = "PI_SHELL_DEFAULT_TIMEOUT_S";
const MAX_SHELL_TIMEOUT_SECONDS = 2_147_483;

export function resolveDefaultShellTimeoutSeconds(
	env: Record<string, string | undefined> = process.env,
): number | undefined {
	const raw = env[SHELL_TIMEOUT_ENV]?.trim();
	if (!raw) return DEFAULT_SHELL_TIMEOUT_SECONDS;
	const lower = raw.toLowerCase();
	if (lower === "0" || lower === "off" || lower === "false" || lower === "none") return undefined;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return DEFAULT_SHELL_TIMEOUT_SECONDS;
	if (parsed <= 0) return undefined;
	return Math.min(parsed, MAX_SHELL_TIMEOUT_SECONDS);
}

/** Mutates `input.timeout` in place when omitted, preserving explicit caller timeouts. */
export function applyDefaultShellTimeout(
	input: { timeout?: number },
	timeoutSeconds: number | undefined,
): boolean {
	if (input.timeout !== undefined) return false;
	if (timeoutSeconds === undefined || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return false;
	input.timeout = timeoutSeconds;
	return true;
}
