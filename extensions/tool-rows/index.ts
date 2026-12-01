import {
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	emptyResult,
	renderCompactCall,
	renderExpandedCall,
	renderExpandedResult,
	setCurrentTheme,
	toolDetailExpanded,
} from "./render.ts";

/**
 * One line per tool call, drawn through public renderers.
 *
 * The click-to-collapse behaviour for a thinking-only assistant message and for
 * tool detail lives in `compact-thinking.ts`, which patches Pi prototypes. That
 * file is loaded on demand: remove it and rows still draw, only the patches go
 * away. When the patches are absent, Pi's own expansion (ctrl+o) is used instead.
 */

let notice: string | undefined;
let restorePatches: (() => void) | undefined;
let ui: ExtensionContext["ui"] | undefined;

function detailExpanded(toolCallId: string, piExpanded: boolean): boolean {
	return toolDetailExpanded.get(toolCallId) === true || (!restorePatches && piExpanded);
}

export default async function toolRows(pi: ExtensionAPI): Promise<void> {
	pi.on("session_start", async (_event, ctx) => {
		ui = ctx.ui;
		setCurrentTheme(ctx.ui.theme);
		// Final answers and collapsed reasoning rows show no "Thinking..." label.
		ctx.ui.setHiddenThinkingLabel("");
		toolDetailExpanded.clear();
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
					if (detailExpanded(context.toolCallId, context.expanded)) {
						return renderExpandedCall(toolName, args, theme, context, base);
					}
					return renderCompactCall(toolName, args, theme, context);
				} catch {
					return base.renderCall?.(args, theme, context) ?? new Text("", context.outputPad, 0);
				}
			},
			renderResult(result, options, theme, context) {
				setCurrentTheme(theme);
				if (detailExpanded(context.toolCallId, context.expanded)) {
					return renderExpandedResult(result, options, theme, context, base);
				}
				return emptyResult(context);
			},
		};
	};

	pi.registerToolRenderer(resolver);

	let patch: typeof import("./compact-thinking.ts") | undefined;
	try {
		patch = await import("./compact-thinking.ts");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes("compact-thinking")) {
			notice = `tool rows: patch module failed to load. ${message}`;
		}
		return;
	}

	const problems = patch.probe();
	if (problems.length > 0) {
		notice = `tool rows off: Pi ${VERSION} is missing ${problems.map((problem) => problem.id).join(", ")}.`;
		return;
	}
	if (!patch.VALIDATED_VERSIONS.has(VERSION)) {
		notice = `tool rows unvalidated on Pi ${VERSION} (validated on ${[...patch.VALIDATED_VERSIONS].join(", ")}).`;
	}
	restorePatches = patch.install({
		onFallback: (detail) => {
			ui?.notify(`tool rows fell back to Pi's renderer: ${detail}`, "warning");
		},
	});
}
