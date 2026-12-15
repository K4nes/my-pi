import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import permissions, {
	PERMISSION_MODE_ENV,
	isPermissionMode,
	isSensitivePath,
	outsideWorkspace,
	readInitialPermissionMode,
} from "../extensions/permissions/index.ts";

const WORKSPACE = mkdtempSync(join(tmpdir(), "my-pi-permissions-"));

after(() => {
	rmSync(WORKSPACE, { recursive: true, force: true });
});

type Fire = (event: string, payload: unknown, ctx: unknown) => Promise<void>;
type ToolCall = (toolName: string, input: Record<string, unknown>, ctx: unknown) => Promise<unknown>;

function loadExtension(): { fire: Fire; toolCall: ToolCall } {
	const handlers = new Map<string, Array<(event: never, ctx: never) => Promise<unknown>>>();
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => Promise<unknown>) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand() {},
		appendEntry() {},
		events: { emit() {} },
	};
	permissions(pi as never);

	const fire: Fire = async (event, payload, ctx) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload as never, ctx as never);
	};
	const toolCall: ToolCall = async (toolName, input, ctx) => {
		const handler = handlers.get("tool_call")?.[0];
		assert.ok(handler, "tool_call handler is registered");
		return handler({ type: "tool_call", toolName, input } as never, ctx as never);
	};
	return { fire, toolCall };
}

interface ContextOptions {
	hasUI?: boolean;
	confirm?: () => Promise<boolean>;
	select?: () => Promise<string | undefined>;
	branch?: unknown[];
}

function fakeContext(options: ContextOptions = {}): unknown {
	return {
		cwd: WORKSPACE,
		hasUI: options.hasUI ?? true,
		mode: "rpc",
		sessionManager: { getBranch: () => options.branch ?? [] },
		ui: {
			confirm: options.confirm ?? (async () => false),
			select: options.select ?? (async () => "Block"),
			notify: () => {},
			custom: async () => undefined,
		},
	};
}

async function startSession(options: ContextOptions = {}) {
	const extension = loadExtension();
	const ctx = fakeContext(options);
	await extension.fire("session_start", {}, ctx);
	return { extension, ctx };
}

async function withEnvMode(mode: string | undefined, run: () => Promise<void>): Promise<void> {
	const previous = process.env[PERMISSION_MODE_ENV];
	if (mode === undefined) delete process.env[PERMISSION_MODE_ENV];
	else process.env[PERMISSION_MODE_ENV] = mode;
	try {
		await run();
	} finally {
		if (previous === undefined) delete process.env[PERMISSION_MODE_ENV];
		else process.env[PERMISSION_MODE_ENV] = previous;
	}
}

function blockReason(result: unknown): string | undefined {
	if (typeof result !== "object" || result === null) return undefined;
	const record = result as { block?: unknown; reason?: unknown };
	return record.block === true && typeof record.reason === "string" ? record.reason : undefined;
}

test("permissions: full mode allows protected writes with no prompts and no blocks", async () => {
	await withEnvMode(undefined, async () => {
		let prompts = 0;
		const deny = async (): Promise<boolean> => {
			prompts += 1;
			return false;
		};
		const { extension, ctx } = await startSession({ hasUI: false, confirm: deny, select: deny });

		assert.equal(await extension.toolCall("write", { path: "/etc/passwd" }, ctx), undefined);
		assert.equal(await extension.toolCall("edit", { path: ".env" }, ctx), undefined);
		assert.equal(await extension.toolCall("bash", { command: "echo SECRET=1 > .env" }, ctx), undefined);
		assert.equal(await extension.toolCall("bash", { command: "rm -rf ./build" }, ctx), undefined);
		assert.equal(prompts, 0);
	});
});

test("permissions: outsideWorkspace allows dotted names inside the workspace", () => {
	const cwd = resolve(WORKSPACE);
	assert.equal(outsideWorkspace(cwd, resolve(cwd, "..notes.md")), false);
	assert.equal(outsideWorkspace(cwd, resolve(cwd, "..dir/file.ts")), false);
	assert.equal(outsideWorkspace(cwd, resolve(cwd, "src/a..b.ts")), false);
	assert.equal(outsideWorkspace(cwd, cwd), false);
	assert.equal(outsideWorkspace(cwd, resolve(cwd, "../escape.ts")), true);
	assert.equal(outsideWorkspace(cwd, resolve(cwd, "..")), true);
	assert.equal(outsideWorkspace(cwd, resolve(cwd, "/etc/passwd")), true);
});

test("permissions: isSensitivePath flags agent config and terraform state, not public keys", () => {
	for (const path of [
		".env",
		".envrc",
		".aws/credentials",
		".aws/config",
		".docker/config.json",
		".kube/config",
		"prod.tfvars",
		"terraform.tfstate",
		"terraform.tfstate.backup",
		"id_ed25519",
		"id_rsa",
		"server.pem",
	]) {
		assert.equal(isSensitivePath(path), true, `expected ${path} to be sensitive`);
	}
	for (const path of ["id_ed25519.pub", "id_rsa.pub", "README.md", "src/app.ts", ".env.example"]) {
		assert.equal(isSensitivePath(path), false, `expected ${path} to be writable`);
	}
});

test("permissions: readInitialPermissionMode prefers persisted state over the env var", () => {
	assert.equal(isPermissionMode("strict"), true);
	assert.equal(isPermissionMode("nope"), false);
	assert.equal(readInitialPermissionMode(undefined, "strict"), "strict");
	assert.equal(readInitialPermissionMode(undefined, " ask "), "ask");
	assert.equal(readInitialPermissionMode("auto", "strict"), "auto");
	assert.equal(readInitialPermissionMode(undefined, undefined), "full");
	assert.equal(readInitialPermissionMode(undefined, "bogus"), "full");
});

test("permissions: ask mode gates shell writes to protected paths", async () => {
	await withEnvMode("ask", async () => {
		const { extension, ctx } = await startSession({ confirm: async () => false });

		for (const command of [
			"echo SECRET=1 > .env",
			"cat x | tee .envrc",
			"cp a .aws/credentials",
			"sed -i 's/a/b/' .env",
		]) {
			const reason = blockReason(await extension.toolCall("bash", { command }, ctx));
			assert.match(reason ?? "", /denied write to protected path/, `expected block for: ${command}`);
		}
	});
});

test("permissions: ask mode allows a confirmed protected write and a dotted in-workspace name", async () => {
	await withEnvMode("ask", async () => {
		const confirmed = await startSession({ confirm: async () => true });
		assert.equal(
			await confirmed.extension.toolCall("bash", { command: "echo SECRET=1 > .env" }, confirmed.ctx),
			undefined,
		);
		assert.equal(
			await confirmed.extension.toolCall("write", { path: "..notes.md" }, confirmed.ctx),
			undefined,
		);

		const denied = await startSession({ confirm: async () => false });
		const reason = blockReason(await denied.extension.toolCall("write", { path: "../escape.ts" }, denied.ctx));
		assert.match(reason ?? "", /denied write outside the workspace/);
	});
});

test("permissions: auto and strict block shell writes to protected paths without prompting", async () => {
	for (const mode of ["auto", "strict"]) {
		await withEnvMode(mode, async () => {
			let prompts = 0;
			const prompt = async (): Promise<boolean> => {
				prompts += 1;
				return true;
			};
			const { extension, ctx } = await startSession({ confirm: prompt, select: prompt });

			for (const command of [
				"echo SECRET=1 > .env",
				"cat x | tee .envrc",
				"cp a .aws/credentials",
				"sed -i 's/a/b/' .env",
			]) {
				const reason = blockReason(await extension.toolCall("bash", { command }, ctx));
				assert.match(reason ?? "", /cannot be written in/, `expected ${mode} block for: ${command}`);
			}
			assert.equal(prompts, 0, `${mode} mode must not prompt for protected writes`);
		});
	}
});

test("permissions: headless ask mode fails closed on protected shell writes", async () => {
	await withEnvMode("ask", async () => {
		const { extension, ctx } = await startSession({ hasUI: false });
		const reason = blockReason(
			await extension.toolCall("bash", { command: "echo SECRET=1 > .env" }, ctx),
		);
		assert.match(reason ?? "", /denied write to protected path/);
	});
});

test("permissions: PI_DEV_PERMISSION_MODE seeds the mode until a branch entry exists", async () => {
	await withEnvMode("strict", async () => {
		const fresh = await startSession();
		const blocked = blockReason(await fresh.extension.toolCall("write", { path: ".env" }, fresh.ctx));
		assert.match(blocked ?? "", /cannot be written in strict mode/);

		for (const customType of ["pi-permissions", "pi-dev-permissions"]) {
			const resumed = await startSession({
				branch: [{ type: "custom", customType, data: { mode: "ask" } }],
			});
			const reason = blockReason(await resumed.extension.toolCall("write", { path: ".env" }, resumed.ctx));
			assert.match(reason ?? "", /denied write to protected path/, `resume must honour ${customType}`);
		}
	});

	await withEnvMode("auto", async () => {
		const { extension, ctx } = await startSession();
		assert.equal(
			await extension.toolCall("bash", { command: "git push --force origin main" }, ctx),
			undefined,
		);
	});
});
