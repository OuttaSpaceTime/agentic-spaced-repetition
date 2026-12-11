import Anthropic from "@anthropic-ai/sdk";
import { MAX_ANSWER_CHARS } from "../content/index.js";
import type { Exercise, ExerciseResult } from "../exercises/index.js";
import { callApi, describeApiError, FALLBACK_MODEL, GRADE_MODEL, type GradeCall } from "./grading.js";

/**
 * A hint on a code card (exercises.ts): one nudge from the Claude API towards
 * the solution, without the solution. The developer asked for it on 2026-12-07
 * and chose this over two alternatives: hints written on the card (free and the
 * same every time, but every existing card would have none until rewritten, and
 * the skills and the gate would need a field more), and showing a blank's
 * solution a piece at a time (no call at all, but it teaches spelling, which the
 * code-card strategy steers away from). A hint written now sees what the
 * developer typed and what running it gave, so it can speak to their mistake.
 *
 * The rule around it is exercises.ts's: a pass after a hint rates Hard
 * (HINTED_PASS_RATING). When a hint may be asked for (after a failed check, as
 * giving up) is the app's, as giving up's is.
 *
 * The call is grading's (`callApi`, Haiku at effort low, Sonnet once on a
 * refusal): with the solution in the prompt, a hint is reading comprehension and
 * restraint, not research. About as cheap as a grade. Each hint is a fresh
 * request with the hints before it listed, so the next one goes a step further
 * instead of saying the same thing again.
 */

export interface HintInput {
  exercise: Exercise;
  /** What the developer typed, one per blank (a prediction: one per case). */
  answers: string[];
  /** Those answers, run. */
  result: ExerciseResult;
  /** The hints already shown on this card, oldest first. */
  previous: string[];
}

export interface ExerciseHint {
  hint: string;
}

export const HINT_SCHEMA = {
  type: "object",
  properties: {
    hint: {
      type: "string",
      description: `At most ${MAX_ANSWER_CHARS} characters, addressed to "you". A nudge, never the solution: no code from a blank's solution and no value a prediction asks for.`,
    },
  },
  required: ["hint"],
  additionalProperties: false,
} as const;

const HINT_SYSTEM_PROMPT = `You give one hint on a code exercise a software developer is stuck on, in a spaced-repetition study app.

You get the exercise with its solution, what the developer typed, and what running it gave. In the source, each blank is written {{c1::solution}}; the developer sees only the code around it. A <setup> section, when there is one, ran before the source but is hidden from the developer: plumbing such as a database connection and tables. Don't point them to it; what they need is in the source. A "predict" exercise asks the developer to type what each case's expr evaluates to: its goals are the answers. A goal can be "error" (the case raises) or "type error" (TypeScript's compiler refuses the code) instead of a value; that word is the answer too, so never say whether the code raises or compiles. A "fill" or "compose" exercise asks them to fill the blanks so every expr equals its goal.

The hint must help the developer recall or work out the answer themselves:
- Never give the solution away. Do not write any code from a blank's solution, not even a method or keyword name that is the answer, and never a value a prediction asks for. Describe instead: what the missing piece has to do, the concept it rests on, where in the code to look.
- Start from their attempt: what their code does instead, or which part of it is the problem. If they left a blank empty, say where to begin.
- When earlier hints are listed, go one clear step further than the last one and do not repeat it: from where the problem is, to the idea that solves it, to the shape of the answer, still short of its text.
- One or two plain sentences, at most ${MAX_ANSWER_CHARS} characters, addressed to "you". No praise, no recap of what is right, no question back.`;

/** What one blank or case was answered, shown to the model as text. */
function answersBlock(ex: Exercise, answers: string[]): string {
  const label = ex.kind === "predict" ? "case" : "blank";
  return answers.map((a, i) => `${label} ${i + 1}: ${a.trim() === "" ? "(empty)" : a}`).join("\n");
}

/** What running it gave, as text. A prediction's real values are its goals, already shown. */
function resultBlock(result: ExerciseResult): string {
  const lines = [`status: ${result.status}`];
  if (result.error != null) lines.push(`error: ${result.error}`);
  result.cases.forEach((c, i) => {
    const got = c.error != null ? `raised ${c.error}` : `gave ${c.actual ?? "(hidden)"}`;
    lines.push(`case ${i + 1}: ${c.expr} ${got}, needs ${c.goal ?? "(see the case)"}${c.pass ? " (passes)" : ""}`);
  });
  if (result.output !== "") lines.push(`printed: ${result.output.slice(0, 2000)}`);
  return lines.join("\n");
}

export function buildHintPrompt(input: HintInput): string {
  const ex = input.exercise;
  const parts = [
    `<exercise kind="${ex.kind}" lang="${ex.lang}">`,
    `<brief>${ex.brief}</brief>`,
    // Hidden from the developer: a hint may lean on what it sets up, never quote it.
    ...(ex.setup ? ["<setup hidden_from_developer=\"true\">", ex.setup, "</setup>"] : []),
    "<source>",
    ex.source,
    "</source>",
    "<cases>",
    ex.cases.map((c) => `${c.expr}  =>  ${c.goal}`).join("\n"),
    "</cases>",
    `<why>${ex.explain}</why>`,
    "</exercise>",
    "<developer_answers>",
    answersBlock(ex, input.answers),
    "</developer_answers>",
    "<run>",
    resultBlock(input.result),
    "</run>",
  ];
  if (input.previous.length > 0) {
    parts.push("<earlier_hints>", input.previous.map((h, i) => `${i + 1}. ${h}`).join("\n"), "</earlier_hints>");
  }
  return parts.join("\n");
}

/** The request for one hint; grading's shape (gradeRequest), with its own prompt and schema. */
export function hintRequest(input: HintInput, model: string = GRADE_MODEL): Anthropic.Messages.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: 2048,
    system: [{ type: "text", text: HINT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: buildHintPrompt(input) }],
    output_config: { effort: "low", format: { type: "json_schema", schema: HINT_SCHEMA } },
  };
}

/** Reads the API's reply, as parseGradeMessage does. */
export function parseHintMessage(msg: Anthropic.Messages.Message): ExerciseHint {
  if (msg.stop_reason === "refusal") throw new Error("the hint was declined for this card");
  if (msg.stop_reason === "max_tokens") throw new Error("the hint was cut off");
  const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  let out: unknown;
  try {
    out = JSON.parse(text);
  } catch {
    throw new Error("the hint came back without JSON");
  }
  const hint = out != null && typeof out === "object" && typeof (out as { hint?: unknown }).hint === "string"
    ? (out as { hint: string }).hint.trim()
    : "";
  if (hint === "") throw new Error("the hint came back empty");
  return { hint };
}

/** One hint. `call` is injected in tests; `signal` ends one nobody waits for any more. */
export async function hintExercise(input: HintInput, signal: AbortSignal, call: GradeCall = callApi): Promise<ExerciseHint> {
  const aborted = (): boolean => signal.aborted;
  if (aborted()) throw new Error("hint cancelled");
  let msg: Anthropic.Messages.Message;
  try {
    msg = await call(hintRequest(input), signal);
    if (msg.stop_reason === "refusal") msg = await call(hintRequest(input, FALLBACK_MODEL), signal);
  } catch (err) {
    if (aborted() || err instanceof Anthropic.APIUserAbortError) throw new Error("hint cancelled");
    throw new Error(describeApiError(err, "the hint"));
  }
  return parseHintMessage(msg);
}
