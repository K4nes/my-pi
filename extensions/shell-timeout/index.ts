import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import {
	applyDefaultShellTimeout,
	DEFAULT_SHELL_TIMEOUT_SECONDS,
	resolveDefaultShellTimeoutSeconds,
	SHELL_TIMEOUT_ENV,
} from "../shared/shell-utils.ts";

export {
	applyDefaultShellTimeout,
	DEFAULT_SHELL_TIMEOUT_SECONDS,
	resolveDefaultShellTimeoutSeconds,
	SHELL_TIMEOUT_ENV,
};

/**
 * Applies a default timeout to bash/powershell tool calls that omit `timeout`,
 * letting Pi's native process-tree killer stop hung commands instead of blocking forever.
 * Override with `PI_SHELL_DEFAULT_TIMEOUT_S` (seconds; `0`/`off` disables).
 */
export default function shellTimeout(pi: ExtensionAPI): void {
	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event) && !isToolCallEventType("powershell", event)) return;
		applyDefaultShellTimeout(event.input, resolveDefaultShellTimeoutSeconds());
	});
}
