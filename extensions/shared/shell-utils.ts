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

export function classifyBashCommandWithReason(command: string): ShellClassification {
	// Join backslash/backtick line continuations before splitting on newlines so
	// `rm \` + `\n -rf /` cannot bypass single-line checks.
	const joined = command.replace(/(?:\\|`)\r?\n/g, " ");
	const lines = joined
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
