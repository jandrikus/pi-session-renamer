import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import extension, {
	MARKER,
	MAX_TITLE_LENGTH,
	buildPrompt,
	extractText,
	firstAssistantText,
	firstUserText,
	hasAttempted,
	normalizeTitle,
	renameFromFirstExchange,
} from "../extensions/index.ts";

let nextId = 0;

function message(role: "user" | "assistant", content: unknown): SessionEntry {
	const id = `m${nextId++}`;
	const timestamp = Date.now();
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role, content, timestamp },
	} as SessionEntry;
}

function branchWith(user: string, assistant: string) {
	return [
		{ type: "session" },
		message("user", [{ type: "text", text: user }]),
		message("assistant", [{ type: "text", text: assistant }]),
	];
}

type HarnessOptions = {
	branch?: any[];
	name?: string | undefined;
	response?: string;
	model?: any;
	fail?: boolean;
	findModel?: any;
	authenticated?: boolean;
};

function createHarness(options: HarnessOptions = {}) {
	const branch = options.branch ?? branchWith("Fix the flaky test", "The test failed because of a race.");
	const state = {
		name: options.name,
		names: [] as string[],
		entries: [] as any[],
		completeCalls: [] as any[],
		notifications: [] as string[],
	};
	const model = options.model ?? { provider: "test", id: "test-model" };

	const pi = {
		getSessionName: () => state.name,
		setSessionName: (name: string) => {
			state.name = name;
			state.names.push(name);
		},
		appendEntry: (customType: string, data?: unknown) => {
			const entry = { type: "custom", customType, data };
			state.entries.push(entry);
			branch.push(entry);
		},
	} as unknown as Pick<ExtensionAPI, "getSessionName" | "setSessionName" | "appendEntry">;

	const ctx = {
		sessionManager: { getBranch: () => branch },
		modelRegistry: {
			find: () => ("findModel" in options ? options.findModel : model),
			hasConfiguredAuth: () => options.authenticated ?? true,
			complete: async (usedModel: any, _context: any, requestOptions: any) => {
				state.completeCalls.push({ model: usedModel, requestOptions });
				if (options.fail) throw new Error("provider unavailable");
				return { content: [{ type: "text", text: options.response ?? "Fix flaky test race" }] };
			},
		},
		model,
		ui: {
			notify: (text: string) => {
				state.notifications.push(text);
			},
		},
	} as unknown as Pick<ExtensionContext, "sessionManager" | "modelRegistry" | "model" | "ui">;

	return { pi, ctx, state, branch };
}

afterEach(() => {
	delete process.env.PI_TASKFORCE_AGENT_ID;
	delete process.env.PI_TASKFORCE_PARENT_ID;
	delete process.env.PI_SUBAGENT_IDENTITY_FILE;
});

describe("extractText", () => {
	test("reads strings and text blocks", () => {
		expect(extractText("hello")).toBe("hello");
		expect(extractText([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
	});

	test("ignores non-text content", () => {
		expect(extractText([{ type: "toolCall", name: "bash" }])).toBe("");
		expect(extractText(undefined)).toBe("");
	});
});

describe("normalizeTitle", () => {
	test("flattens lines and strips decoration", () => {
		expect(normalizeTitle('  "Fix the flaky test."  ')).toBe("Fix the flaky test");
		expect(normalizeTitle("Title: Rename sessions\nautomatically")).toBe("Rename sessions automatically");
		expect(normalizeTitle("**Investigate Syncthing conflicts**")).toBe("Investigate Syncthing conflicts");
	});

	test("rejects an empty result", () => {
		expect(normalizeTitle("   ")).toBeUndefined();
		expect(normalizeTitle('""')).toBeUndefined();
	});

	test("truncates at a word boundary", () => {
		const title = normalizeTitle("word ".repeat(40));
		expect(title).toBeDefined();
		expect(title!.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
		expect(title!.endsWith("word")).toBe(true);
	});
});

describe("branch reading", () => {
	test("takes the first non-empty message of each role", () => {
		const branch = [
			message("user", []),
			message("user", "first"),
			message("user", "second"),
			message("assistant", "reply"),
		];
		expect(firstUserText(branch)).toBe("first");
		expect(firstAssistantText(branch)).toBe("reply");
		expect(hasAttempted(branch)).toBe(false);
	});

	test("detects an earlier attempt", () => {
		expect(
			hasAttempted([
				{
					type: "custom" as const,
					id: "c1",
					parentId: null,
					timestamp: new Date().toISOString(),
					customType: MARKER,
					data: {},
				},
			]),
		).toBe(true);
	});
});

describe("buildPrompt", () => {
	test("clips long source text", () => {
		const prompt = buildPrompt("u".repeat(5_000), "a".repeat(5_000));
		expect(prompt.length).toBeLessThan(4_000);
		expect(prompt).toContain("…");
	});
});

describe("renameFromFirstExchange", () => {
	test("names the session and records the attempt", async () => {
		const { pi, ctx, state } = createHarness();
		const title = await renameFromFirstExchange(pi, ctx);
		expect(title).toBe("Fix flaky test race");
		expect(state.names).toEqual(["Fix flaky test race"]);
		expect(state.completeCalls).toHaveLength(1);
		expect(state.completeCalls[0].model).toEqual({ provider: "test", id: "test-model" });
		expect(state.entries[0].customType).toBe(MARKER);
	});

	test("does not overwrite a name set by the user", async () => {
		const { pi, ctx, state } = createHarness({ name: "Manual name" });
		expect(await renameFromFirstExchange(pi, ctx)).toBeUndefined();
		expect(state.completeCalls).toHaveLength(0);
		expect(state.names).toEqual([]);
	});

	test("runs at most once per session", async () => {
		const { pi, ctx, state } = createHarness();
		await renameFromFirstExchange(pi, ctx);
		await renameFromFirstExchange(pi, ctx);
		expect(state.completeCalls).toHaveLength(1);
	});

	test("waits for an assistant message", async () => {
		const { pi, ctx, state } = createHarness({
			branch: [message("user", "hello")],
		});
		expect(await renameFromFirstExchange(pi, ctx)).toBeUndefined();
		expect(state.completeCalls).toHaveLength(0);
		expect(state.entries).toHaveLength(0);
	});

	test("skips taskforce child sessions", async () => {
		process.env.PI_TASKFORCE_AGENT_ID = "child";
		const { pi, ctx, state } = createHarness();
		expect(await renameFromFirstExchange(pi, ctx)).toBeUndefined();
		expect(state.completeCalls).toHaveLength(0);
	});

	test("falls back to the session model", async () => {
		const fallback = { provider: "fallback", id: "fallback-model" };
		const { pi, ctx, state } = createHarness({ findModel: undefined, model: fallback });
		await renameFromFirstExchange(pi, ctx);
		expect(state.completeCalls[0].model).toBe(fallback);
	});

	test("falls back when the preferred model has no credentials", async () => {
		const fallback = { provider: "fallback", id: "fallback-model" };
		const preferred = { provider: "deepseek", id: "deepseek-flash" };
		const { pi, ctx, state } = createHarness({
			findModel: preferred,
			model: fallback,
			authenticated: false,
		});
		await renameFromFirstExchange(pi, ctx);
		expect(state.completeCalls[0].model).toBe(fallback);
	});

	test("reports a failed request and keeps the attempt marker", async () => {
		const { pi, ctx, state } = createHarness({ fail: true });
		expect(await renameFromFirstExchange(pi, ctx)).toBeUndefined();
		expect(state.names).toEqual([]);
		expect(state.notifications[0]).toContain("provider unavailable");
		expect(state.entries[0].customType).toBe(MARKER);
	});
});

describe("extension registration", () => {
	test("subscribes to agent_settled", () => {
		const events: string[] = [];
		const pi = { on: (event: string) => events.push(event) } as unknown as ExtensionAPI;
		extension(pi);
		expect(events).toEqual(["agent_settled"]);
	});
});
