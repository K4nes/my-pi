import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	builtinDefinitions,
	deleteAgentDefinition,
	loadAgentRegistry,
	parseAgentDefinition,
	serializeAgentDefinition,
	validAgentName,
	writeAgentDefinition,
} from "../extensions/subagent/registry.ts";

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
	assert.equal(builtins.find((agent) => agent.name === "scout")?.writes, false);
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

test("registry: a closing fence without a trailing newline never becomes the prompt", () => {
	const fenced = "---\nname: echo-agent\ndescription: Echo\ntools: [read]\nwrites: false\n---";
	const empty = parseAgentDefinition(fenced, "/tmp/bare.md");
	assert.equal(empty.agent, undefined);
	assert.match(empty.error ?? "", /empty system prompt/);

	const withBody = parseAgentDefinition(`${fenced}\nYou echo.`, "/tmp/body.md");
	assert.equal(withBody.agent?.body, "You echo.");
	assert.doesNotMatch(withBody.agent?.body ?? "", /name:/);
});

test("registry: a mid-line fence is prompt text, not frontmatter", () => {
	const inline = parseAgentDefinition("--- extra\nname: echo-agent\n---\nYou echo.", "/tmp/x.md");
	assert.match(inline.error ?? "", /missing name/);
	const noFence = parseAgentDefinition("name: echo-agent\ndescription: Echo\n---\nYou echo.", "/tmp/x.md");
	assert.match(noFence.error ?? "", /missing name/);
	const unclosed = parseAgentDefinition("---\nname: echo-agent\ndescription: Echo", "/tmp/x.md");
	assert.match(unclosed.error ?? "", /missing name/);
});

test("registry: write booleans parse regardless of case", () => {
	assert.equal(parseAgentDefinition(definition({ writes: "True" }), "/tmp/x.md").agent?.writes, true);
	assert.equal(parseAgentDefinition(definition({ writes: "TRUE" }), "/tmp/x.md").agent?.writes, true);
	assert.equal(parseAgentDefinition(definition({ writes: "FALSE" }), "/tmp/x.md").agent?.writes, false);
	assert.equal(parseAgentDefinition(definition({ writes: "False" }), "/tmp/x.md").agent?.writes, false);
	assert.equal(parseAgentDefinition(definition({ diff: "TRUE" }), "/tmp/x.md").agent?.diff, true);
});

test("registry: an agent whose file name differs from its name still deletes", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	writeFileSync(join(dir, "custom-file.md"), definition({ name: "renamed" }));
	const loaded = loadAgentRegistry(dir).agents.find((agent) => agent.name === "renamed");
	assert.ok(loaded?.path?.endsWith("custom-file.md"));
	const removed = deleteAgentDefinition(dir, loaded!);
	assert.equal(removed, loaded!.path);
	assert.equal(existsSync(loaded!.path!), false);
	assert.equal(loadAgentRegistry(dir).agents.some((agent) => agent.name === "renamed"), false);
});

test("registry: deletion refuses a path outside the agents directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	const outside = join(dir, "..", "escaped.md");
	writeFileSync(outside, definition());
	try {
		assert.throws(() => deleteAgentDefinition(dir, { name: "escaped", path: outside }), /not a user agent file/);
		assert.equal(existsSync(outside), true, "the guard leaves the file alone");
	} finally {
		rmSync(outside);
	}
});

test("registry: writing rejects an invalid name before touching the disk", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	const bad = {
		name: "Bad Name",
		description: "Nope",
		tools: ["read"] as const,
		writes: false,
		diff: false,
		body: "Nope.",
		source: "user" as const,
	};
	assert.throws(() => writeAgentDefinition(dir, { ...bad, tools: [...bad.tools] }), /Invalid agent name/);
	assert.equal(existsSync(join(dir, "Bad Name.md")), false);
	assert.equal(validAgentName("ok-name-2"), true);
	assert.equal(validAgentName("-leading-dash"), false);
	assert.equal(validAgentName("a".repeat(65)), false);
});

test("registry: deletion accepts a dotted file name inside the directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	writeFileSync(join(dir, "..hidden.md"), definition({ name: "hidden" }));
	const loaded = loadAgentRegistry(dir).agents.find((agent) => agent.name === "hidden");
	assert.ok(loaded);
	deleteAgentDefinition(dir, loaded!);
	assert.equal(loadAgentRegistry(dir).agents.some((agent) => agent.name === "hidden"), false);
});
