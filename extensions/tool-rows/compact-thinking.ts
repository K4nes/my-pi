import {
	AssistantMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	keyText,
	type ParsedSkillBlock,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	MouseRegion,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	activeTheme,
	assistantContentSizes,
	assistantInternals,
	compactToolLines,
	decoratedDetail,
	detailExpanded,
	DETAIL_INDENT,
	oneLine,
	reasoningLines,
	rendererRow,
	resolveToolExpanded,
	toggleAssistantDetail,
	toggleToolDetail,
	toolDetailOverride,
	toolInternals,
} from "./render.ts";

/**
 * The fragile half of tool rows: three prototype patches Pi does not expose.
 *
 * Every patch reads private fields, so a Pi update can move them. The rules here:
 * probe every required prototype method before patching, fall back to the
 * untouched component on a throw, and say so once instead of failing silently.
 * Delete this file and the rows still draw; only the patches go away.
 */

const PATCH_SLOT = "__piDevToolRunsPatches";

export interface PatchProblem {
	id: string;
	detail: string;
}

export interface PatchOptions {
	/** Called at most once, after a patch throws and falls back. */
	onFallback(message: string): void;
}

/** Names every prototype method a patch needs. An empty list means safe to install. */
export function probe(): PatchProblem[] {
	const problems: PatchProblem[] = [];
	const need = (id: string, value: unknown) => {
		if (typeof value !== "function") problems.push({ id, detail: "method missing" });
	};
	need("AssistantMessageComponent.render", AssistantMessageComponent?.prototype?.render);
	need("AssistantMessageComponent.handleMouse", AssistantMessageComponent?.prototype?.handleMouse);
	need("AssistantMessageComponent.setHideThinkingBlock", AssistantMessageComponent?.prototype?.setHideThinkingBlock);
	need("ToolExecutionComponent.render", ToolExecutionComponent?.prototype?.render);
	need("ToolExecutionComponent.handleMouse", ToolExecutionComponent?.prototype?.handleMouse);
	need("ToolExecutionComponent.setExpanded", ToolExecutionComponent?.prototype?.setExpanded);
	need("SkillInvocationMessageComponent.updateDisplay", SkillInvocationMessageComponent?.prototype?.updateDisplay);
	need("SkillInvocationMessageComponent.setExpanded", SkillInvocationMessageComponent?.prototype?.setExpanded);
	return problems;
}

let reportFallback: ((message: string) => void) | undefined;
let fallbackReported = false;
let togglingSingleTool = false;

function report(where: string, error: unknown): void {
	if (fallbackReported || !reportFallback) return;
	fallbackReported = true;
	const detail = error instanceof Error ? error.message : String(error);
	// Renders cannot call notify directly, so defer to the next tick.
	setTimeout(() => reportFallback?.(`${where}: ${detail}`), 0);
}

/** Width-aware compact skill row that avoids hardcoding terminal width. */
class CompactSkillRow implements Component {
	private readonly block: ParsedSkillBlock;

	constructor(block: ParsedSkillBlock) {
		this.block = block;
	}

	invalidate(): void {}

	render(width: number): readonly string[] {
		const theme = activeTheme();
		const chars = this.block.content?.length ?? 0;
		const size = chars >= 1_000 ? `${(chars / 1_000).toFixed(1)}k chars` : `${chars} chars`;
		const args = this.block.userMessage?.trim();
		const name = stripTerminalSequences(this.block.name);
		const summary = args ? stripTerminalSequences(oneLine(args, 40)) : "";
		const plainMeta = [summary, size, `${keyText("app.tools.expand")} expand`]
			.filter((part) => part.length > 0)
			.join(" · ");
		const headWidth = visibleWidth(`◆ skill ${name} · `);
		const room = Math.max(8, width - headWidth);
		const meta = stripTerminalSequences(truncateToWidth(plainMeta, room, "…"));
		const label = theme ? theme.fg("customMessageLabel", theme.bold("◆ skill")) : "◆ skill";
		const shownName = theme ? theme.fg("customMessageLabel", name) : name;
		const line = `${label} ${shownName}${theme ? theme.fg("dim", ` · ${meta}`) : ` · ${meta}`}`;
		return [truncateToWidth(line, Math.max(1, width), "…")];
	}
}

/** Installs the patches and returns a restore function. */
export function install(options: PatchOptions): () => void {
	const globals = globalThis as unknown as { [PATCH_SLOT]?: { restore(): void } };
	globals[PATCH_SLOT]?.restore();
	reportFallback = options.onFallback;
	fallbackReported = false;

	const assistantProto = AssistantMessageComponent.prototype as unknown as {
		render(this: AssistantMessageComponent, width: number): readonly string[];
		handleMouse(this: AssistantMessageComponent, event: TuiMouseEvent): TuiMouseEventResult | undefined;
	};
	const toolProto = ToolExecutionComponent.prototype as unknown as {
		render(this: ToolExecutionComponent, width: number): readonly string[];
		handleMouse(this: ToolExecutionComponent, event: TuiMouseEvent): TuiMouseEventResult | undefined;
		setExpanded(this: ToolExecutionComponent, expanded: boolean): void;
	};
	const skillProto = SkillInvocationMessageComponent.prototype as unknown as {
		updateDisplay(this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock }): void;
	};

	const originalSkillUpdate = skillProto.updateDisplay;
	const originalAssistantRender = assistantProto.render;
	const originalAssistantHandleMouse = assistantProto.handleMouse;
	const originalToolRender = toolProto.render;
	const originalToolHandleMouse = toolProto.handleMouse;
	const originalToolSetExpanded = toolProto.setExpanded;

	const compactSkillDisplay = function (
		this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock },
	): void {
		if (this.expanded) return originalSkillUpdate.call(this);
		this.clear();
		this.addChild(
			new MouseRegion(new CompactSkillRow(this.skillBlock), (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.setExpanded(!this.expanded);
				return { handled: true };
			}),
		);
	};

	skillProto.updateDisplay = function (
		this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock },
	): void {
		try {
			compactSkillDisplay.call(this);
		} catch (error) {
			report("skill row", error);
			originalSkillUpdate.call(this);
		}
	};

	const compactAssistantRender = function (
		this: AssistantMessageComponent,
		width: number,
	): readonly string[] {
		const assistant = assistantInternals(this);
		if (!assistant.hasToolCalls) return originalAssistantRender.call(this, width);
		const sizes = assistantContentSizes(assistant);
		// Unreadable content is not a reason to hide the message.
		if (!sizes) return originalAssistantRender.call(this, width);
		// Assistant text is the answer. A tool call in the same message must not
		// collapse it; only a thinking-only message becomes one compact row.
		if (sizes.text > 0) return originalAssistantRender.call(this, width);
		const expanded = detailExpanded.get(this) === true;
		const lines: string[] = [
			...reasoningLines(
				this,
				{ total: sizes.thinking, label: "thinking" },
				expanded,
				width,
				assistant.outputPad + 2,
			),
		];
		if (expanded) lines.push(...originalAssistantRender.call(this, width));
		return lines;
	};

	const compactAssistantMouse = function (
		this: AssistantMessageComponent,
		event: TuiMouseEvent,
	): TuiMouseEventResult | undefined {
		const assistant = assistantInternals(this);
		const sizes = assistant.hasToolCalls ? assistantContentSizes(assistant) : undefined;
		if (!sizes || sizes.text > 0) {
			return originalAssistantHandleMouse.call(this, event);
		}
		const click = event.type === "click" && event.button === "left";
		if (click && event.y === 0) {
			toggleAssistantDetail(this);
			return { handled: true };
		}
		if (detailExpanded.get(this) === true) {
			return originalAssistantHandleMouse.call(this, {
				...event,
				y: event.y - 1,
				height: Math.max(0, event.height - 1),
			});
		}
		return undefined;
	};

	const compactToolRender = function (this: ToolExecutionComponent, width: number): readonly string[] {
		const tool = toolInternals(this);
		const row = rendererRow(tool);
		const expanded = resolveToolExpanded(tool.toolCallId, tool.expanded);
		if (expanded) {
			const header = row ? [...compactToolLines(row, width, tool.outputPad)] : [];
			if (header.length > 0) header[0] = header[0].replace("▸", "▾");
			const content = originalToolRender.call(this, Math.max(1, width - DETAIL_INDENT));
			return [...header, ...decoratedDetail(content, width, tool.toolName)];
		}
		if (!row) return originalToolRender.call(this, width);
		const lines = compactToolLines(row, width, tool.outputPad);
		return lines.length > 0 ? lines : originalToolRender.call(this, width);
	};

	const compactToolMouse = function (
		this: ToolExecutionComponent,
		event: TuiMouseEvent,
	): TuiMouseEventResult | undefined {
		const tool = toolInternals(this);
		const expanded = resolveToolExpanded(tool.toolCallId, tool.expanded);
		const leftClick = event.type === "click" && event.button === "left";

		// When expanded, only clicking the header row (y === 0) collapses the tool;
		// events inside the output box are forwarded to the inner component, and clicks
		// on the decorative frame borders are ignored.
		if (expanded && event.y > 0) {
			const headerRows = rendererRow(tool) ? 1 : 0;
			const innerTop = headerRows + 1;
			const innerBottom = event.height - 1;
			if (event.y < innerTop || event.y >= innerBottom) return undefined;
			return originalToolHandleMouse.call(this, {
				...event,
				x: Math.max(0, event.x - DETAIL_INDENT),
				y: event.y - innerTop,
				width: Math.max(0, event.width - DETAIL_INDENT),
				height: Math.max(0, innerBottom - innerTop),
			});
		}

		if (!leftClick) return undefined;
		const next = toggleToolDetail(tool.toolCallId, expanded);
		togglingSingleTool = true;
		try {
			originalToolSetExpanded.call(this, next);
		} finally {
			togglingSingleTool = false;
		}
		tool.ui.requestRender();
		return { handled: true };
	};

	// Global ctrl+o calls setExpanded on every tool component. Clear per-row click
	// overrides so ctrl+o expands/collapses every row cleanly in unison.
	toolProto.setExpanded = function (this: ToolExecutionComponent, expanded: boolean) {
		if (!togglingSingleTool) {
			const tool = toolInternals(this);
			toolDetailOverride.delete(tool.toolCallId);
		}
		return originalToolSetExpanded.call(this, expanded);
	};

	assistantProto.render = function (this: AssistantMessageComponent, width: number) {
		try {
			return compactAssistantRender.call(this, width);
		} catch (error) {
			report("assistant row", error);
			return originalAssistantRender.call(this, width);
		}
	};

	assistantProto.handleMouse = function (this: AssistantMessageComponent, event: TuiMouseEvent) {
		try {
			return compactAssistantMouse.call(this, event);
		} catch (error) {
			report("assistant click", error);
			return originalAssistantHandleMouse.call(this, event);
		}
	};

	toolProto.render = function (this: ToolExecutionComponent, width: number) {
		try {
			return compactToolRender.call(this, width);
		} catch (error) {
			report("tool row", error);
			return originalToolRender.call(this, width);
		}
	};

	toolProto.handleMouse = function (this: ToolExecutionComponent, event: TuiMouseEvent) {
		try {
			return compactToolMouse.call(this, event);
		} catch (error) {
			report("tool click", error);
			return originalToolHandleMouse.call(this, event);
		}
	};

	const restore = () => {
		skillProto.updateDisplay = originalSkillUpdate;
		assistantProto.render = originalAssistantRender;
		assistantProto.handleMouse = originalAssistantHandleMouse;
		toolProto.render = originalToolRender;
		toolProto.handleMouse = originalToolHandleMouse;
		toolProto.setExpanded = originalToolSetExpanded;
		reportFallback = undefined;
	};

	globals[PATCH_SLOT] = { restore };
	return restore;
}
