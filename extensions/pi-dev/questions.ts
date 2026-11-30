import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const AskParams = Type.Object({
	question: Type.String({ description: "A single, concrete question for the user" }),
	options: Type.Optional(
		Type.Array(Type.String(), {
			description: "Two to six short choices; omit for a free-text answer",
			maxItems: 6,
		}),
	),
	allow_other: Type.Optional(
		Type.Boolean({ description: "Append an Other… free-text choice when options are provided", default: true }),
	),
});

export function registerQuestions(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "ask_user",
		label: "Ask user",
		description:
			"Ask the user one clarifying question. Use options for a quick choice, or omit options for free text. Returns the answer or a cancellation notice.",
		promptSnippet: "Ask one clarifying question with optional choices",
		promptGuidelines: [
			"Use ask_user only when a choice materially changes the implementation and the repository cannot answer it.",
			"Ask one question at a time; batch independent context into the question text.",
			"Do not ask for confirmation of an obvious next step; proceed with the safest reasonable assumption instead.",
		],
		parameters: AskParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const options = params.options?.map((option) => option.trim()).filter(Boolean) ?? [];
			const details = { question: params.question, options, answer: undefined as string | undefined };

			if (!ctx.hasUI) {
				return {
					content: [
						{
							type: "text",
							text: "No interactive UI is available. State your assumption explicitly and continue.",
						},
					],
					details,
				};
			}

			let answer: string | undefined;
			if (options.length > 0) {
				const choices = [...options];
				if (params.allow_other !== false) choices.push("Other…");
				const choice = await ctx.ui.select(params.question, choices, { blockedKind: "question" });
				answer = choice === "Other…" ? await ctx.ui.input(params.question, "Your answer") : choice;
			} else {
				answer = await ctx.ui.input(params.question, "Your answer");
			}

			if (!answer?.trim()) {
				return {
					content: [{ type: "text", text: "The user dismissed the question. Ask again only if it blocks progress." }],
					details,
				};
			}

			details.answer = answer.trim();
			return {
				content: [{ type: "text", text: `User answered: ${details.answer}` }],
				details,
			};
		},
	});
}
