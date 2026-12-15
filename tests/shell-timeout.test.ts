import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import shellTimeout, {
	applyDefaultShellTimeout,
	DEFAULT_SHELL_TIMEOUT_SECONDS,
	resolveDefaultShellTimeoutSeconds,
	SHELL_TIMEOUT_ENV,
} from "../extensions/shell-timeout/index.ts";
import { createDelegateShellTimeoutExtension } from "../extensions/subagent/inprocess.ts";
import {
	createIdleWatchdog,
	DEFAULT_SUBAGENT_IDLE_MS,
	formatIdleStallError,
	resolveSubagentIdleMs,
	SUBAGENT_IDLE_ENV,
} from "../extensions/subagent/watchdog.ts";

test("shell-timeout: resolveDefaultShellTimeoutSeconds parses defaults, overrides, clamp, and opt-outs", () => {
	assert.equal(resolveDefaultShellTimeoutSeconds({}), DEFAULT_SHELL_TIMEOUT_SECONDS);
	assert.equal(resolveDefaultShellTimeoutSeconds({ [SHELL_TIMEOUT_ENV]: "  " }), DEFAULT_SHELL_TIMEOUT_SECONDS);
	assert.equal(resolveDefaultShellTimeoutSeconds({ [SHELL_TIMEOUT_ENV]: "45" }), 45);
	assert.equal(resolveDefaultShellTimeoutSeconds({ [SHELL_TIMEOUT_ENV]: "999999999" }), 2_147_483);
	assert.equal(resolveDefaultShellTimeoutSeconds({ [SHELL_TIMEOUT_ENV]: "invalid" }), DEFAULT_SHELL_TIMEOUT_SECONDS);
	for (const off of ["0", "-5", "off", "OFF", "false", "none"]) {
		assert.equal(resolveDefaultShellTimeoutSeconds({ [SHELL_TIMEOUT_ENV]: off }), undefined);
	}
});

test("shell-timeout: applyDefaultShellTimeout patches omitted timeouts and preserves explicit ones", () => {
	const omitted: { timeout?: number } = {};
	assert.equal(applyDefaultShellTimeout(omitted, 120), true);
	assert.equal(omitted.timeout, 120);

	const explicit: { timeout?: number } = { timeout: 600 };
	assert.equal(applyDefaultShellTimeout(explicit, 120), false);
	assert.equal(explicit.timeout, 600);

	const disabled: { timeout?: number } = {};
	assert.equal(applyDefaultShellTimeout(disabled, undefined), false);
	assert.equal(disabled.timeout, undefined);
});

test("shell-timeout: extension patches bash and powershell tool_call inputs without touching other tools", () => {
	const handlers: Array<(event: unknown) => void> = [];
	const fakePi = {
		on(event: string, handler: (payload: unknown) => void) {
			if (event === "tool_call") handlers.push(handler);
		},
	};
	const previous = process.env[SHELL_TIMEOUT_ENV];
	process.env[SHELL_TIMEOUT_ENV] = "75";
	try {
		shellTimeout(fakePi as never);
		assert.equal(handlers.length, 1);

		const bashEvent = { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "npm test" } as { command: string; timeout?: number } };
		handlers[0](bashEvent);
		assert.equal(bashEvent.input.timeout, 75);

		const psEvent = { type: "tool_call", toolCallId: "2", toolName: "powershell", input: { command: "Get-ChildItem" } as { command: string; timeout?: number } };
		handlers[0](psEvent);
		assert.equal(psEvent.input.timeout, 75);

		const explicitBash = { type: "tool_call", toolCallId: "3", toolName: "bash", input: { command: "make", timeout: 900 } };
		handlers[0](explicitBash);
		assert.equal(explicitBash.input.timeout, 900);

		const readEvent = { type: "tool_call", toolCallId: "4", toolName: "read", input: { path: "README.md" } as Record<string, unknown> };
		handlers[0](readEvent);
		assert.equal(readEvent.input.timeout, undefined);
	} finally {
		if (previous === undefined) delete process.env[SHELL_TIMEOUT_ENV];
		else process.env[SHELL_TIMEOUT_ENV] = previous;
	}
});

test("subagent: inline shell-timeout extension loads under noExtensions:true and patches bash tool_call", async () => {
	const dir = mkdtempSync(join(tmpdir(), "my-pi-inline-timeout-"));
	try {
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [createDelegateShellTimeoutExtension(42)],
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		assert.equal(loaded.errors.length, 0);
		const ext = loaded.extensions.find((item) => item.path.includes("my-pi-subagent-shell-timeout"));
		assert.ok(ext, "inline shell timeout extension should be loaded even with noExtensions: true");
		const toolCallHandlers = ext.handlers.get("tool_call") ?? [];
		assert.equal(toolCallHandlers.length, 1);

		const bashEvent = { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "sleep 999" } as { command: string; timeout?: number } };
		await toolCallHandlers[0](bashEvent, {} as never);
		assert.equal(bashEvent.input.timeout, 42);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("subagent watchdog: resolveSubagentIdleMs and formatIdleStallError", () => {
	assert.equal(resolveSubagentIdleMs({}), DEFAULT_SUBAGENT_IDLE_MS);
	assert.equal(resolveSubagentIdleMs({ [SUBAGENT_IDLE_ENV]: "60000" }), 60_000);
	assert.equal(resolveSubagentIdleMs({ [SUBAGENT_IDLE_ENV]: "off" }), undefined);
	assert.equal(resolveSubagentIdleMs({ [SUBAGENT_IDLE_ENV]: "0" }), undefined);
	assert.equal(resolveSubagentIdleMs({ [SUBAGENT_IDLE_ENV]: "bad" }), DEFAULT_SUBAGENT_IDLE_MS);

	assert.equal(formatIdleStallError(180_000, "bash"), "Subagent stalled: no activity for 180s while running bash.");
	assert.equal(formatIdleStallError(180_000), "Subagent stalled: no activity for 180s.");
	assert.equal(formatIdleStallError(250, "read"), "Subagent stalled: no activity for 250ms while running read.");
});

test("subagent watchdog: createIdleWatchdog resets on touch(), fires once on stall, and cancels on stop()", async () => {
	let stalls = 0;
	const dog = createIdleWatchdog(40, () => {
		stalls += 1;
	});
	await new Promise((resolve) => setTimeout(resolve, 25));
	dog.touch();
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(stalls, 0, "touch() should defer stall timeout");
	await new Promise((resolve) => setTimeout(resolve, 35));
	assert.equal(stalls, 1, "watchdog should fire once after idle window expires");

	let stoppedStalls = 0;
	const stopped = createIdleWatchdog(25, () => {
		stoppedStalls += 1;
	});
	stopped.stop();
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(stoppedStalls, 0, "stop() must prevent stall firing");
});
