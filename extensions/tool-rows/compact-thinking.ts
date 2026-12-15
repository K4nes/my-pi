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
	detailExpanded,
	DETAIL_INDENT,
	MIN_FRAMED_WIDTH,
	oneLine,
	planDetail,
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
 * probe each patch's required prototype methods before patching it, fall back to
 * the untouched component on a throw, and say so once instead of failing silently.
 * Delete this file and the rows still draw; only the patches go away.
 */

const PATCH_SLOT = "__piDevToolRunsPatches";

export interface PatchProblem {
	id: string;
	detail: string;
}

export interface PatchTargets {
	skill: object;
	thinking: object;
	tool: object;
}

export type PatchName = keyof PatchTargets;

export interface ProbeResult {
	ok: boolean;
	problems: PatchProblem[];
}

export type PatchProbe = Record<PatchName, ProbeResult>;

export interface PatchOptions {
	/** Called at most once, after a patch throws and falls back. */
	onFallback(message: string): void;
}

export interface InstallOptions extends PatchOptions {
	targets?: Partial<PatchTargets>;
}

const PATCH_METHODS: Record<PatchName, string[]> = {
	skill: ["SkillInvocationMessageComponent.updateDisplay", "SkillInvocationMessageComponent.setExpanded"],
	thinking: [
		"AssistantMessageComponent.render",
		"AssistantMessageComponent.handleMouse",
		"AssistantMessageComponent.setHideThinkingBlock",
	],
	tool: [
		"ToolExecutionComponent.render",
		"ToolExecutionComponent.handleMouse",
		"ToolExecutionComponent.setExpanded",
	],
};

function defaultTargets(): PatchTargets {
	return {
		skill: SkillInvocationMessageComponent?.prototype as object,
		thinking: AssistantMessageComponent?.prototype as object,
		tool: ToolExecutionComponent?.prototype as object,
	};
}

function probeOne(proto: object | undefined, ids: readonly string[]): ProbeResult {
	const problems: PatchProblem[] = [];
	const record = proto as Record<string, unknown> | undefined;
	for (const id of ids) {
		const method = id.slice(id.lastIndexOf(".") + 1);
		if (typeof record?.[method] !== "function") problems.push({ id, detail: "method missing" });
	}
	return { ok: problems.length === 0, problems };
}

/** Probes each patch separately; a missing method disables only its own patch. */
export function probePatches(targets: Partial<PatchTargets> = {}): PatchProbe {
	const resolved = { ...defaultTargets(), ...targets };
	return {
		skill: probeOne(resolved.skill, PATCH_METHODS.skill),
		thinking: probeOne(resolved.thinking, PATCH_METHODS.thinking),
		tool: probeOne(resolved.tool, PATCH_METHODS.tool),
	};
}

export function probe(targets: Partial<PatchTargets> = {}): PatchProblem[] {
	const probeResult = probePatches(targets);
	return [
		...probeResult.skill.problems,
		...probeResult.thinking.problems,
		...probeResult.tool.problems,
	];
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

/** Installs healthy patches and returns a restore function. */
export function install(options: InstallOptions): () => void {
	const globals = globalThis as unknown as { [PATCH_SLOT]?: { restore(): void } };
	globals[PATCH_SLOT]?.restore();
	reportFallback = options.onFallback;
	fallbackReported = false;

	const targets: PatchTargets = { ...defaultTargets(), ...(options.targets ?? {}) };
	const probeResult = probePatches(targets);
	const restorers: Array<() => void> = [];

	if (probeResult.skill.ok) {
		const skillProto = targets.skill as unknown as {
			updateDisplay(this: SkillInvocationMessageComponent & { expanded: boolean; skillBlock: ParsedSkillBlock }): void;
		};
		const originalSkillUpdate = skillProto.updateDisplay;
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
		restorers.push(() => {
			skillProto.updateDisplay = originalSkillUpdate;
		});
	}

	if (probeResult.thinking.ok) {
		const assistantProto = targets.thinking as unknown as {
			render(this: AssistantMessageComponent, width: number): readonly string[];
			handleMouse(this: AssistantMessageComponent, event: TuiMouseEvent): TuiMouseEventResult | undefined;
		};
		const originalAssistantRender = assistantProto.render;
		const originalAssistantHandleMouse = assistantProto.handleMouse;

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

		restorers.push(() => {
			assistantProto.render = originalAssistantRender;
			assistantProto.handleMouse = originalAssistantHandleMouse;
		});
	}

	if (probeResult.tool.ok) {
		const toolProto = targets.tool as unknown as {
			render(this: ToolExecutionComponent, width: number): readonly string[];
			handleMouse(this: ToolExecutionComponent, event: TuiMouseEvent): TuiMouseEventResult | undefined;
			setExpanded(this: ToolExecutionComponent, expanded: boolean): void;
		};
		const originalToolRender = toolProto.render;
		const originalToolHandleMouse = toolProto.handleMouse;
		const originalToolSetExpanded = toolProto.setExpanded;

		const compactToolRender = function (this: ToolExecutionComponent, width: number): readonly string[] {
			const tool = toolInternals(this);
			const row = rendererRow(tool);
			const expanded = resolveToolExpanded(tool.toolCallId, tool.expanded);
			if (expanded) {
				const header = row ? [...compactToolLines(row, width, tool.outputPad)] : [];
				if (header.length > 0) header[0] = header[0].replace("▸", "▾");
				const hasImages = tool.result?.content?.some((block) => block.type === "image") ?? false;
				const renderWidth =
					width >= MIN_FRAMED_WIDTH && !hasImages ? Math.max(1, width - DETAIL_INDENT) : Math.max(1, width);
				const content = originalToolRender.call(this, renderWidth);
				const layout = planDetail(content, width, {
					toolName: tool.toolName,
					theme: activeTheme(),
					hasHeader: header.length > 0,
					showAll: row?.showAll === true,
				});
				if (row) row.layout = layout;
				return [...header, ...layout.lines];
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
			const row = rendererRow(tool);
			const layout = row?.layout;
			const leftClick = event.type === "click" && event.button === "left";

			const setExpanded = (next: boolean) => {
				togglingSingleTool = true;
				try {
					originalToolSetExpanded.call(this, next);
				} finally {
					togglingSingleTool = false;
				}
				tool.ui.requestRender();
			};

			if (!expanded) {
				if (!leftClick) return undefined;
				setExpanded(toggleToolDetail(tool.toolCallId, expanded));
				return { handled: true };
			}

			if (!layout) {
				if (leftClick && event.y === 0) {
					setExpanded(toggleToolDetail(tool.toolCallId, expanded));
					return { handled: true };
				}
				return undefined;
			}

			const hit = layout.hitRows.find((entry) => entry.y === event.y);
			if (leftClick && hit?.kind === "header") {
				setExpanded(toggleToolDetail(tool.toolCallId, expanded));
				return { handled: true };
			}
			if (leftClick && (hit?.kind === "expand" || event.y === layout.expandRow)) {
				if (row) row.showAll = !row.showAll;
				tool.ui.requestRender();
				return { handled: true };
			}

			const innerBottom = layout.innerTop + layout.innerHeight;
			const inInner = event.y >= layout.innerTop && event.y < innerBottom;
			if (layout.framed && (event.y === layout.innerTop - 1 || event.y === innerBottom)) {
				return undefined;
			}
			if (event.type === "wheel" && layout.truncated && !row?.showAll && inInner) {
				if (row) row.showAll = true;
				tool.ui.requestRender();
				return { handled: true };
			}
			const inColumns = event.x >= layout.innerX && event.x < layout.innerX + layout.innerWidth;
			if (inInner && inColumns && hit?.kind === "content") {
				return originalToolHandleMouse.call(this, {
					...event,
					x: Math.max(0, event.x - layout.innerX),
					y: hit.innerY ?? event.y - layout.innerTop,
					width: Math.max(0, layout.innerWidth),
					height: Math.max(0, layout.innerHeight),
				});
			}
			return undefined;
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

		restorers.push(() => {
			toolProto.render = originalToolRender;
			toolProto.handleMouse = originalToolHandleMouse;
			toolProto.setExpanded = originalToolSetExpanded;
		});
	}

	const restore = () => {
		while (restorers.length > 0) restorers.pop()?.();
		reportFallback = undefined;
		if (globals[PATCH_SLOT]?.restore === restore) delete globals[PATCH_SLOT];
	};

	globals[PATCH_SLOT] = { restore };
	return restore;
}
