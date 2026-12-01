export type BashRisk = "safe" | "dangerous" | "catastrophic";

const CATASTROPHIC_PATTERNS = [
	/\brm\s+(?:(?:-{1,2}[a-zA-Z-]*[rf][a-zA-Z-]*|--)\s+)+(?:\/|~|\$HOME)(?:\s|$)/,
	/\bmkfs(?:\.[a-z0-9]+)?\b/i,
	/\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|mmcblk)/i,
	/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
	/\bchmod\s+(?:-[a-zA-Z]+\s+)*777\s+\/(?:\s|$)/i,
];

const DANGEROUS_PATTERNS = [
	/\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r|[rR])\b/i,
	/\brm\s+--recursive\b/i,
	/\bsudo\b|\bdoas\b/i,
	/\bgit\s+(?:push\b[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*|checkout\s+(?:--\s+)?(?:\.|HEAD\s+--\s+\.)|restore\s+(?:--staged\s+)?(?:\.|:))/i,
	/\bgit\s+branch\s+-[dD]\b/i,
	/\bgit\s+(?:update-ref|reflog\s+expire|filter-branch|filter-repo)\b/i,
	/\b(?:sed|perl)\b[^\n]*(?:\s-i\b|\s-pi\b|--in-place)/i,
	/\bfind\b[^\n]*-(?:delete|exec|execdir|ok|okdir)\b/i,
	/(?:^|[;&|]\s*)dd\s+/i,
	/(?:^|[;&|]\s*)(?:truncate|shred)\s+/i,
	/\bchmod\b[^\n]*(?:777|-R)/i,
	/\bchown\s+-R\b/i,
	/\bkill\s+-9\b/i,
	/\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|fi|da)?sh\b/i,
	/\b(?:npm|pnpm|yarn)\s+(?:install|i|add|remove|uninstall|publish|link|unlink)\b/i,
	/\bpip3?\s+(?:install|uninstall)\b/i,
	/\b(?:apt|apt-get|dnf|yum|pacman|brew)\s+(?:install|remove|upgrade|update|purge)\b/i,
	/\bdocker\s+system\s+prune\b/i,
	/\bterraform\s+destroy\b/i,
	/\bkubectl\s+delete\b/i,
	/\b(?:shutdown|reboot|poweroff|halt)\b/i,
	/\bsystemctl\s+(?:start|stop|restart|disable|enable)\b/i,
	/\b(?:pkill|killall)\b/i,
];

export function classifyBashCommand(command: string): BashRisk {
	// Newlines separate commands. Collapsing them first let a second-line `dd` pass as safe.
	const lines = command
		.split("\n")
		.map((line) => line.replace(/[ \t]+/g, " ").trim())
		.filter(Boolean);
	const any = (patterns: RegExp[]) => lines.some((line) => patterns.some((pattern) => pattern.test(line)));
	if (any(CATASTROPHIC_PATTERNS)) return "catastrophic";
	if (any(DANGEROUS_PATTERNS)) return "dangerous";
	return "safe";
}
