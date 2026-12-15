import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { saveAskDecision } from "../shared/session-state.ts";
import {
	QuestionPanel,
	buildQuestion,
	optionView,
	type PanelAnswer,
	type PanelQuestion,
	type PanelResult,
} from "./panel.ts";

const QuestionParams = Type.Object({
	id: Type.Optional(Type.String({ description: "Optional stable identifier for the answer" })),
	question: Type.String({ description: "A single, concrete question for the user" }),
	options: Type.Optional(
		Type.Array(Type.String(), {
			description: "Two to six short choices; omit for a free-text answer",
			maxItems: 6,
		}),
	),
	allowOther: Type.Optional(
		Type.Boolean({ description: "Append an Other… free-text choice when options are provided", default: true }),
	),
	allow_other: Type.Optional(
		Type.Boolean({ description: "Append an Other… free-text choice when options are provided", default: true }),
	),
});

const AskParams = Type.Object({
	question: Type.Optional(Type.String({ description: "A single, concrete question for the user" })),
	options: Type.Optional(
		Type.Array(Type.String(), {
			description: "Two to six short choices; omit for a free-text answer",
			maxItems: 6,
		}),
	),
	allow_other: Type.Optional(
		Type.Boolean({ description: "Append an Other… free-text choice when options are provided", default: true }),
	),
	questions: Type.Optional(
		Type.Array(QuestionParams, {
			description: "Multiple questions presented as a stepped form",
			minItems: 1,
			maxItems: 12,
		}),
	),
});

interface QuestionParamsShape {
	id?: string;
	question?: string;
	options?: string[];
	allowOther?: boolean;
	allow_other?: boolean;
}

interface AskParamsShape {
	question?: string;
	options?: string[];
	allow_other?: boolean;
	questions?: QuestionParamsShape[];
}

interface NormalizedQuestion {
	id?: string;
	question: string;
	options: string[];
	allowOther: boolean;
}

function cleanOptions(raw: readonly string[] | undefined): string[] {
	return (raw ?? [])
		.filter((option) => typeof option === "string" && optionView(option).label.length > 0)
		.map((option) => option.trim());
}

function normalizeQuestions(params: AskParamsShape): NormalizedQuestion[] {
	const form = Array.isArray(params.questions) && params.questions.length > 0 ? params.questions : undefined;
	const raw: NormalizedQuestion[] = form
		? form.map((item) => ({
				...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
				question: typeof item.question === "string" ? item.question.trim() : "",
				options: cleanOptions(item.options),
				allowOther: item.allowOther !== false && item.allow_other !== false,
			}))
		: typeof params.question === "string"
			? [
					{
						question: params.question.trim(),
						options: cleanOptions(params.options),
						allowOther: params.allow_other !== false,
					},
				]
			: [];
	return raw.filter((item) => item.question.length > 0);
}

function toPanelQuestion(question: NormalizedQuestion): PanelQuestion {
	return buildQuestion({
		...(question.id !== undefined ? { id: question.id } : {}),
		question: question.question,
		options: question.options,
		allowOther: question.allowOther,
	});
}

async function askSelect(
	ctx: ExtensionContext,
	question: string,
	views: PanelQuestion["options"],
): Promise<string | undefined> {
	const labels = views.map((view) => (view.description ? `${view.label} — ${view.description}` : view.label));
	const chosen = await ctx.ui.select(question, labels, { blockedKind: "question" });
	const index = chosen ? labels.indexOf(chosen) : -1;
	const picked = index >= 0 ? views[index] : undefined;
	if (!picked) return undefined;
	return picked.isOther ? ctx.ui.input(question, "Your answer") : picked.label;
}

async function askSequential(ctx: ExtensionContext, questions: NormalizedQuestion[]): Promise<PanelAnswer[] | undefined> {
	const answers: PanelAnswer[] = [];
	for (const question of questions) {
		const panelQuestion = toPanelQuestion(question);
		const raw =
			panelQuestion.options.length === 0
				? await ctx.ui.input(question.question, "Your answer")
				: await askSelect(ctx, question.question, panelQuestion.options);
		const answer = raw?.trim();
		if (!answer) return undefined;
		answers.push({
			...(question.id !== undefined ? { id: question.id } : {}),
			question: question.question,
			answer,
		});
	}
	return answers;
}

function dismissedText(): string {
	return "The user dismissed the question. Ask again only if it blocks progress.";
}

function headlessText(): string {
	return "No interactive UI is available. State your assumption explicitly and continue.";
}

export default function askUser(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "ask_user",
		label: "Ask user",
		description:
			"Ask the user one or more clarifying questions. Use options for a quick choice, omit options for free text, or pass questions for a multi-question form.",
		promptSnippet: "Ask clarifying questions with optional choices or a multi-question form",
		promptGuidelines: [
			"Use ask_user only when a choice materially changes the implementation and the repository cannot answer it.",
			"Ask one question at a time; batch independent context into the question text.",
			"Do not ask for confirmation of an obvious next step; proceed with the safest reasonable assumption instead.",
		],
		parameters: AskParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const rawParams = params as AskParamsShape;
			const isForm = Array.isArray(rawParams.questions) && rawParams.questions.length > 0;
			const questions = normalizeQuestions(rawParams);
			if (questions.length === 0) {
				return {
					content: [{ type: "text", text: "ask_user requires a question or a non-empty questions list." }],
					details: { question: "", options: [], answer: undefined as string | undefined },
				};
			}

			const formDetails = questions.map((question) => ({
				...(question.id !== undefined ? { id: question.id } : {}),
				question: question.question,
				options: question.options,
				allowOther: question.allowOther,
			}));

			if (!ctx.hasUI) {
				return {
					content: [{ type: "text", text: headlessText() }],
					details: isForm
						? { questions: formDetails, answers: undefined as PanelAnswer[] | undefined }
						: { question: questions[0].question, options: questions[0].options, answer: undefined as string | undefined },
				};
			}

			let answers: PanelAnswer[] | undefined;
			const singleFreeText = !isForm && questions.length === 1 && questions[0].options.length === 0;
			if (singleFreeText) {
				const raw = await ctx.ui.input(questions[0].question, "Your answer");
				const answer = raw?.trim();
				answers = answer ? [{ question: questions[0].question, answer }] : undefined;
			} else if (ctx.mode === "tui") {
				const panelQuestions = questions.map(toPanelQuestion);
				const result = await ctx.ui.custom<PanelResult | undefined>(
					(tui, theme, _keybindings, done) => new QuestionPanel(tui, theme, panelQuestions, done),
					{ blocked: { kind: "question", message: panelQuestions.map((question) => question.question).join("\n\n") } },
				);
				answers = result?.answers;
			} else {
				answers = await askSequential(ctx, questions);
			}

			const completed = (answers ?? [])
				.map((item) => ({
					...(item.id !== undefined ? { id: item.id } : {}),
					question: item.question,
					answer: item.answer.trim(),
				}))
				.filter((item) => item.answer.length > 0);

			if (completed.length !== questions.length) {
				return {
					content: [{ type: "text", text: dismissedText() }],
					details: isForm
						? { questions: formDetails, answers: undefined as PanelAnswer[] | undefined }
						: { question: questions[0].question, options: questions[0].options, answer: undefined as string | undefined },
				};
			}

			for (const item of completed) {
				saveAskDecision(pi, { question: item.question, answer: item.answer });
			}

			if (!isForm) {
				const answer = completed[0].answer;
				return {
					content: [{ type: "text", text: `User answered: ${answer}` }],
					details: { question: questions[0].question, options: questions[0].options, answer },
				};
			}

			const text = `User answered:\n${completed
				.map((item, index) => `${index + 1}. ${item.question} → ${item.answer}`)
				.join("\n")}`;
			return {
				content: [{ type: "text", text }],
				details: { questions: formDetails, answers: completed },
			};
		},
	});
}
