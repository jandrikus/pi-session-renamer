/**
 * Name a session from its first exchange.
 *
 * A name set by /name or --name always wins. The extension makes one small
 * model request after the first answer settles, then calls pi.setSessionName().
 * A custom entry records the attempt, so a resumed session pays at most once.
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MARKER = "session-renamer";
export const PROVIDER = "deepseek";
export const MODEL = "deepseek-flash";
export const MAX_TITLE_LENGTH = 60;
const MAX_SOURCE_LENGTH = 1_500;

type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
type Entry = Branch[number];

type ContentBlock = {
	type?: string;
	text?: string;
};

export function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const raw of content) {
		if (!raw || typeof raw !== "object") continue;
		const block = raw as ContentBlock;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

function firstMessageText(branch: Branch, role: "user" | "assistant"): string | undefined {
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		if (entry.message.role !== role) continue;
		const text = extractText(entry.message.content).trim();
		if (text) return text;
	}
	return undefined;
}

export function firstUserText(branch: Branch): string | undefined {
	return firstMessageText(branch, "user");
}

export function firstAssistantText(branch: Branch): string | undefined {
	return firstMessageText(branch, "assistant");
}

export function hasAttempted(branch: Branch): boolean {
	return branch.some(
		(entry: Entry) => entry.type === "custom" && entry.customType === MARKER,
	);
}

export function normalizeTitle(raw: string): string | undefined {
	let title = raw.replace(/\s+/g, " ").trim();
	title = title.replace(/^(?:session\s+)?(?:title|name)\s*:\s*/i, "");
	title = title.replace(/^["'`*_#\s]+/, "").replace(/["'`*_#\s]+$/, "");
	title = title.replace(/[.!?]+$/, "").trim();
	if (!title) return undefined;
	if (title.length > MAX_TITLE_LENGTH) {
		title = title.slice(0, MAX_TITLE_LENGTH);
		const lastSpace = title.lastIndexOf(" ");
		if (lastSpace > MAX_TITLE_LENGTH / 2) title = title.slice(0, lastSpace);
		title = title.replace(/[\s,;:.-]+$/, "");
	}
	return title || undefined;
}

export function buildPrompt(user: string, assistant: string): string {
	const clip = (text: string) =>
		text.length > MAX_SOURCE_LENGTH ? `${text.slice(0, MAX_SOURCE_LENGTH)}…` : text;
	return [
		"Name this coding session. Reply with only a title of 3 to 6 words, at most 60 characters.",
		"No quotes, no trailing period, no prefix such as 'Title:'.",
		"Use the language of the user message.",
		"",
		"User:",
		clip(user),
		"",
		"Assistant:",
		clip(assistant),
	].join("\n");
}

function assistantText(content: unknown): string {
	return extractText(content).trim();
}

function isChildSession(): boolean {
	return Boolean(
		process.env.PI_TASKFORCE_AGENT_ID ||
			process.env.PI_TASKFORCE_PARENT_ID ||
			process.env.PI_SUBAGENT_IDENTITY_FILE,
	);
}

export async function renameFromFirstExchange(
	pi: Pick<ExtensionAPI, "getSessionName" | "setSessionName" | "appendEntry">,
	ctx: Pick<
		ExtensionContext,
		"sessionManager" | "modelRegistry" | "model" | "ui"
	>,
): Promise<string | undefined> {
	if (isChildSession()) return undefined;
	if (pi.getSessionName()) return undefined;

	const branch = ctx.sessionManager.getBranch();
	if (hasAttempted(branch)) return undefined;

	const user = firstUserText(branch);
	const assistant = firstAssistantText(branch);
	if (!user || !assistant) return undefined;

	pi.appendEntry(MARKER, { attemptedAt: Date.now() });

	const preferred = ctx.modelRegistry.find(PROVIDER, MODEL);
	const model =
		preferred && ctx.modelRegistry.hasConfiguredAuth(preferred) ? preferred : ctx.model;
	if (!model) {
		ctx.ui.notify("Session renamer: no model available", "warning");
		return undefined;
	}

	try {
		const response = await ctx.modelRegistry.complete(
			model,
			{
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: buildPrompt(user, assistant) }],
						timestamp: Date.now(),
					},
				],
			},
			{
				reasoningEffort: "minimal",
				maxTokens: 512,
				temperature: 0.2,
				cacheRetention: "none",
				sessionId: uuidv7(),
			},
		);

		const title = normalizeTitle(assistantText(response.content));
		if (!title) return undefined;
		// The user may have run /name while the request was in flight.
		if (pi.getSessionName()) return undefined;
		pi.setSessionName(title);
		return title;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Session renamer failed: ${message}`, "warning");
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("agent_settled", async (_event, ctx) => {
		await renameFromFirstExchange(pi, ctx);
	});
}
