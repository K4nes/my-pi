import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { installFooter } from "./footer.ts";
import { registerImagePaste } from "./image-paste.ts";
import { registerOpen } from "./open.ts";
import { registerPermissions } from "./permissions.ts";
import { registerQuestions } from "./questions.ts";
import { registerServers } from "./servers.ts";
import { registerToolRuns } from "./tool-runs.ts";
import { clearCompletedTodos, createState, refreshFooter, restoreState, saveTodos } from "./state.ts";
import { registerSubagent } from "./subagent.ts";
import { registerTodos, renderTodoWidget } from "./todos.ts";
import { registerWeb } from "./web.ts";
import { registerWorkbench } from "./workbench.ts";

export default function piDev(pi: ExtensionAPI): void {
	const state = createState();

	// Shared lifecycle handlers run before the feature modules register theirs.
	pi.on("session_start", async (_event, ctx) => {
		restoreState(ctx, state);
		// Sessions saved before auto-cleanup may still end with an all-done list.
		if (clearCompletedTodos(state)) saveTodos(pi, state);
		installFooter(ctx, state);
		renderTodoWidget(ctx, state);
		ctx.ui.setTitle(`π dev · ${basename(ctx.cwd) || ctx.cwd}`);
		refreshFooter(state);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreState(ctx, state);
		if (clearCompletedTodos(state)) saveTodos(pi, state);
		renderTodoWidget(ctx, state);
		refreshFooter(state);
	});

	pi.on("model_select", async () => refreshFooter(state));
	pi.on("thinking_level_select", async () => refreshFooter(state));
	pi.on("session_shutdown", async () => {
		state.refresh = undefined;
	});

	registerTodos(pi, state);
	registerImagePaste(pi);
	registerOpen(pi);
	registerServers(pi);
	registerPermissions(pi, state);
	registerQuestions(pi);
	registerToolRuns(pi);
	registerSubagent(pi);
	registerWeb(pi);
	registerWorkbench(pi, state);
}
