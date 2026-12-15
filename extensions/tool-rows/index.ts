import {
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	renderCompactCall,
	renderCompactResult,
	renderExpandedCall,
	renderExpandedResult,
	resolveToolExpanded,
	setCurrentTheme,
	toolDetailOverride,
} from "./render.ts";

/**
 * One line per tool call, drawn through public renderers.
 *
 * The click-to-collapse behaviour for a thinking-only assistant message and for
 * tool detail lives in `compact-thinking.ts`, which patches Pi prototypes. That
 * file is loaded on demand: remove it and rows still draw, only the patches go
 * away. Both per-row clicks and global `ctrl+o` work seamlessly.
 */

let notice: string | undefined;
let restorePatches: (() => void) | undefined;
let patchModule: typeof import("./compact-thinking.ts") | undefined;
let ui: ExtensionContext["ui"] | undefined;

const PATCH_NAMES = ["skill", "thinking", "tool"] as const;

function ensurePatchesInstalled(): void {
	if (restorePatches || !patchModule) return;
	const probe = patchModule.probePatches();
	const failed = PATCH_NAMES.filter((name) => !probe[name].ok);
	const problems = failed.flatMap((name) => probe[name].problems.map((problem) => problem.id));
	if (failed.length === PATCH_NAMES.length) {
		notice = `tool rows off: Pi ${VERSION} is missing ${problems.join(", ")}.`;
		return;
	}
	if (failed.length > 0) {
		notice = `tool rows: Pi ${VERSION} skipped ${failed.join(", ")} patch${failed.length === 1 ? "" : "es"} (missing ${problems.join(", ")}).`;
	}
	restorePatches = patchModule.install({
		onFallback: (detail) => {
			ui?.notify(`tool rows fell back to Pi's renderer: ${detail}`, "warning");
		},
	});
}

export default async function toolRows(pi: ExtensionAPI): Promise<void> {
	pi.on("session_start", async (_event, ctx) => {
		ui = ctx.ui;
		setCurrentTheme(ctx.ui.theme);
		ensurePatchesInstalled();
		// Final answers and collapsed reasoning rows show no "Thinking..." label.
		ctx.ui.setHiddenThinkingLabel("");
		toolDetailOverride.clear();
		if (!notice) return;
		const message = notice;
		notice = undefined;
		ctx.ui.notify(message, "warning");
	});

	pi.on("session_shutdown", async () => {
		restorePatches?.();
		restorePatches = undefined;
	});

	const resolver: ToolRendererResolver = (toolName, next) => {
		const base = next();
		return {
			renderShell: "default",
			renderCall(args, theme, context) {
				setCurrentTheme(theme);
				try {
					if (resolveToolExpanded(context.toolCallId, context.expanded)) {
						return renderExpandedCall(toolName, args, theme, context, base);
					}
					return renderCompactCall(toolName, args, theme, context);
				} catch {
					return base.renderCall?.(args, theme, context) ?? new Text("", context.outputPad, 0);
				}
			},
			renderResult(result, options, theme, context) {
				setCurrentTheme(theme);
				if (resolveToolExpanded(context.toolCallId, context.expanded)) {
					return renderExpandedResult(result, options, theme, context, base);
				}
				return renderCompactResult(toolName, result, options, theme, context);
			},
		};
	};

	pi.registerToolRenderer(resolver);

	try {
		patchModule = await import("./compact-thinking.ts");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes("compact-thinking")) {
			notice = `tool rows: patch module failed to load. ${message}`;
		}
		return;
	}

	ensurePatchesInstalled();
}
