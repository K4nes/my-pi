import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	builtinDefinitions,
	deleteAgentDefinition,
	loadAgentRegistry,
	parseAgentDefinition,
	serializeAgentDefinition,
	writeAgentDefinition,
} from "../extensions/subagent/registry.ts";
import { childArgs, webExtensionPaths } from "../extensions/subagent/runner.ts";
import type { Profile } from "../extensions/subagent/config.ts";

function definition(overrides: Record<string, string> = {}): string {
	const meta = {
		name: "echo-agent",
		description: "Echo a task",
		tools: "[read, grep]",
		writes: "false",
		...overrides,
	};
	return `---\n${Object.entries(meta)
		.filter(([, value]) => value !== "")
		.map(([key, value]) => `${key}: ${value}`)
		.join("\n")}\n---\n\nYou are an echo agent.\n`;
}

test("registry: builtins come from the four profiles", () => {
	const builtins = builtinDefinitions();
	assert.deepEqual(
		builtins.map((agent) => agent.name),
		["scout", "planner", "worker", "reviewer"],
	);
	assert.equal(builtins.find((agent) => agent.name === "reviewer")?.diff, true);
	assert.equal(builtins.find((agent) => agent.name === "worker")?.writes, true);
	const scout = builtins.find((agent) => agent.name === "scout");
	assert.equal(scout?.writes, false);
	assert.deepEqual(scout?.tools, ["read", "grep", "find", "ls", "web_search", "web_fetch"]);
});

test("registry: accepts web tools on user agents", () => {
	const parsed = parseAgentDefinition(definition({ tools: "[read, web_search, web_fetch]" }), "/tmp/x.md");
	assert.deepEqual(parsed.agent?.tools, ["read", "web_search", "web_fetch"]);
});

test("subagent: child process loads the web extension only when the profile lists web tools", () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "subagent-web-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const webPath = join(dir, "extensions", "web", "index.ts");
		const profile = (tools: string[]): Profile => ({
			description: "test",
			tools,
			writes: false,
			systemPrompt: "test",
		});
		assert.deepEqual(webExtensionPaths(profile(["read", "web_search"])), []);
		mkdirSync(join(dir, "extensions", "web"), { recursive: true });
		writeFileSync(webPath, "export default function web() {}\n");
		assert.deepEqual(webExtensionPaths(profile(["read", "web_search"])), [webPath]);
		assert.deepEqual(webExtensionPaths(profile(["read", "grep"])), []);

		const withWeb = childArgs(profile(["read", "web_fetch"]), "prompt", undefined, undefined);
		const flag = withWeb.indexOf("--extension");
		assert.ok(flag >= 0);
		assert.equal(withWeb[flag + 1], webPath);
		assert.equal(withWeb.includes("read,web_fetch"), true);

		const withoutWeb = childArgs(profile(["read", "grep"]), "prompt", undefined, undefined);
		assert.equal(withoutWeb.includes("--extension"), false);
	} finally {
		process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("registry: parses a user agent", () => {
	const parsed = parseAgentDefinition(definition(), "/tmp/echo-agent.md");
	assert.equal(parsed.agent?.name, "echo-agent");
	assert.deepEqual(parsed.agent?.tools, ["read", "grep"]);
	assert.equal(parsed.agent?.writes, false);
	assert.match(parsed.agent?.body ?? "", /echo agent/);
});

test("registry: rejects bad definitions", () => {
	assert.match(parseAgentDefinition(definition({ name: "Echo Agent" }), "/tmp/x.md").error ?? "", /invalid name/);
	assert.match(parseAgentDefinition(definition({ description: "" }), "/tmp/x.md").error ?? "", /missing description/);
	assert.match(parseAgentDefinition(definition({ tools: "[read, teleport]" }), "/tmp/x.md").error ?? "", /unknown tools/);
	assert.match(parseAgentDefinition(definition({ tools: "[read, edit]" }), "/tmp/x.md").error ?? "", /writes: true/);
});

test("registry: edit implies writes", () => {
	const parsed = parseAgentDefinition(definition({ tools: "[read, edit]", writes: "" }), "/tmp/x.md");
	assert.equal(parsed.agent?.writes, true);
});

test("registry: loads user agents and ignores duplicates", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	writeFileSync(join(dir, "echo-agent.md"), definition());
	writeFileSync(join(dir, "scout.md"), definition({ name: "scout", description: "shadow the builtin" }));
	const loaded = loadAgentRegistry(dir);
	assert.equal(loaded.agents.length, 5);
	assert.ok(loaded.agents.some((agent) => agent.name === "echo-agent" && agent.source === "user"));
	assert.equal(loaded.warnings.length, 1);
	assert.match(loaded.warnings[0] ?? "", /duplicate agent "scout"/);
});

test("registry: write, read back, and delete a user agent", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	const path = writeAgentDefinition(dir, {
		name: "probe",
		description: "Probe things",
		tools: ["read", "ls"],
		writes: false,
		diff: false,
		body: "You probe.",
		source: "user",
	});
	assert.match(readFileSync(path, "utf8"), /name: probe/);
	assert.equal(loadAgentRegistry(dir).agents.some((agent) => agent.name === "probe"), true);
	deleteAgentDefinition(dir, "probe");
	assert.equal(loadAgentRegistry(dir).agents.some((agent) => agent.name === "probe"), false);
});

test("registry: serialization round-trips", () => {
	const agent = {
		name: "round-trip",
		description: "Round trips",
		tools: ["read", "bash"] as const,
		writes: true,
		diff: true,
		model: "provider/model",
		thinking: "high",
		body: "Body text.",
		source: "user" as const,
	};
	const parsed = parseAgentDefinition(serializeAgentDefinition({ ...agent, tools: [...agent.tools] }), "/tmp/x.md");
	assert.equal(parsed.agent?.name, "round-trip");
	assert.equal(parsed.agent?.diff, true);
	assert.equal(parsed.agent?.model, "provider/model");
	assert.equal(parsed.agent?.thinking, "high");
});
