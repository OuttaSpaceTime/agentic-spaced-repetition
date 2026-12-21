import Anthropic from "@anthropic-ai/sdk";
import { MAX_ANSWER_CHARS, splitCloze } from "../content/index.js";
import type { Exercise, ExerciseResult } from "../exercises/index.js";
import { callApi, describeApiError, FALLBACK_MODEL, GRADE_MODEL, type GradeCall } from "./grading.js";

/**
 * A hint on a code card (exercises.ts): the one thing the developer is missing,
 * from the Claude API, never what to do about it. The developer asked for it on 2026-12-07
 * and chose this over two alternatives: hints written on the card (free and the
 * same every time, but every existing card would have none until rewritten, and
 * the skills and the gate would need a field more), and showing a blank's
 * solution a piece at a time (no call at all, but it teaches spelling, which the
 * code-card strategy steers away from). A hint written now sees what the
 * developer typed and what running it gave, so it can speak to their mistake.
 *
 * The developer tightened both halves on 2026-12-21. A hint used to lead on,
 * each one "a step further" up to the shape of the answer, which did the
 * working-out for them; now it only names the gap, and a hint that says a word
 * of the hidden solution is asked for again (`givenAway`), since a prompt alone
 * can't promise "never". And a slip of syntax is not a gap in understanding:
 * each hint says which it is about, and only one about understanding lowers the
 * rating (`lowersRating`). FSRS has nothing between Good and Hard, so a syntax
 * hint costs nothing.
 *
 * The rule around it is exercises.ts's: a pass after a hint that lowers the
 * rating rates Hard (HINTED_PASS_RATING). When a hint may be asked for (after a failed check, as
 * giving up) is the app's, as giving up's is.
 *
 * The call is grading's (`callApi`, Haiku at effort low, Sonnet once on a
 * refusal): with the solution in the prompt, a hint is reading comprehension and
 * restraint, not research. About as cheap as a grade. Each hint is a fresh
 * request with the hints before it listed, so the next one says it another way,
 * or moves on to the next gap, instead of saying the same thing again.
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

/** What a hint is about: a slip in the writing, or something not yet understood. */
export const HINT_GAPS = ["syntax", "concept"] as const;
export type HintGap = (typeof HINT_GAPS)[number];

export interface ExerciseHint {
  hint: string;
  /** Whether a pass after it rates Hard: the caller says so to runExercise (`hinted`). */
  lowersRating: boolean;
}

/** The model's reply, before the rating rule is applied to it. */
export interface HintReply {
  hint: string;
  gap: HintGap;
}

export const HINT_SCHEMA = {
  type: "object",
  properties: {
    gap: {
      type: "string",
      enum: HINT_GAPS,
      description: "syntax: the idea is right and only the writing of it is off. concept: anything else, and whenever in doubt.",
    },
    hint: {
      type: "string",
      description: `At most ${MAX_ANSWER_CHARS} characters, addressed to "you". What is missing, never what to do: no code from a blank's solution and no value a prediction asks for.`,
    },
  },
  required: ["gap", "hint"],
  additionalProperties: false,
} as const;

const HINT_SYSTEM_PROMPT = `You give one hint on a code exercise a software developer is stuck on, in a spaced-repetition study app.

You get the exercise with its solution, what the developer typed, and what running it gave. In the source, each blank is written {{c1::solution}}; the developer sees only the code around it. A <setup> section, when there is one, ran before the source but is hidden from the developer: plumbing such as a database connection and tables. Don't point them to it; what they need is in the source. A "predict" exercise asks the developer to type what each case's expr evaluates to: its goals are the answers. A goal can be "error" (the case raises) or "type error" (TypeScript's compiler refuses the code) instead of a value; that word is the answer too, so never say whether the code raises or compiles. A "fill" or "compose" exercise asks them to fill the blanks so every expr equals its goal.

The goals are what the interpreter really gave for the solution. They are right: never contradict one, and check what you say about how the code behaves against them. An answer that differs from its goal is wrong, however plausible it looks.

The developer doesn't see the goals. In a "predict" exercise they see only which cases pass, so a hint never mentions "the goal" or "the expected value", or anything they would have to compare against it. Speak to them as "you", never of "the developer".

The hint names what the developer is missing right now. It never says what to do about it: working that out is the exercise.
- Start from their attempt as it stands: what it does or assumes, and why that isn't what the case needs, or which idea it hasn't taken into account yet.
- Never tell them what to write or do. No instructions ("use", "add", "call", "replace", "try", "wrap"). No method, keyword or construct that fills the gap, neither by name nor by a description that amounts to its name. No shape or steps of the solution. No code from a blank's solution, and never a value a prediction asks for.
- One gap only, in one failing case, the first that stands in their way. Say nothing about what comes after it.
- If they left a blank empty, say what that spot is responsible for, not how to fill it.
- When earlier hints are listed, they have not got it yet. If the same gap is still open, show it from another angle or more precisely, never closer to the text of the answer. If they have closed it, name the next one. Don't repeat a hint.
- One or two plain sentences, at most ${MAX_ANSWER_CHARS} characters, addressed to "you". No praise, no recap of what is right.

Also say which kind of gap it is, since only one of them counts against the card's rating:
- "syntax": they have the right idea and only the writing of it is off, such as a typo, a misspelled name they clearly meant, a missing or extra bracket, quote or comma, a wrong separator or casing.
- "concept": anything else. They don't know which method or construct it takes, misread what the code does, or left a blank empty. When in doubt, "concept".`;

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

/**
 * The failing cases of a prediction whose answer reads as the goal once quotes,
 * colons, arrows and spacing are gone: nearly there, and held up by the writing.
 * A hint used to miss it (Ruby's `{'a': 1}` has a symbol for a key, so it isn't
 * `{"a" => 1}`) and sent the developer back over what they already had right.
 */
function nearMisses(input: HintInput): number[] {
  if (input.exercise.kind !== "predict") return [];
  const bare = (text: string): string => text.replace(/=>|['":\s]/g, "");
  return input.exercise.cases.flatMap((c, i) =>
    input.result.cases[i]?.pass === false && bare(input.answers[i] ?? "") === bare(c.goal) ? [i + 1] : []
  );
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
  for (const n of nearMisses(input)) {
    parts.push(
      `<near_miss case="${n}">Their answer has the right content and differs only in quotes, colons, arrows or spacing, which makes it another value. Say that the content is right and which part of the writing means something else here, not how to write it. This comes before any other gap.</near_miss>`
    );
  }
  if (input.previous.length > 0) {
    parts.push("<earlier_hints>", input.previous.map((h, i) => `${i + 1}. ${h}`).join("\n"), "</earlier_hints>");
  }
  return parts.join("\n");
}

/**
 * Keywords that English can't do without: a hint saying "not" hasn't given the
 * solution away. Other collisions ("each", "first") cost one rewrite.
 */
const PLAIN_WORDS = new Set(["and", "not", "for", "the", "end", "new"]);

/** The words in code or text, lower-cased, a Ruby `?` or `!` kept. */
function wordsIn(text: string): string[] {
  return text.toLowerCase().match(/[a-z_][a-z0-9_]*[?!]?/g) ?? [];
}

/** `word` on its own in `text`, not as part of a longer word or number. */
function says(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Only an end that is a word's needs a boundary: `["a"]` may follow anything.
  const before = /^[A-Za-z0-9_]/.test(word) ? "(?<![A-Za-z0-9_])" : "";
  const after = /[A-Za-z0-9_]$/.test(word) ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(before + escaped + after, "i").test(text);
}

/** A value as written, whichever quotes and spacing it was written with. */
function plainValue(text: string): string {
  // A space between two words or numbers stays, or "to 3" would read as "to3".
  return text.replace(/'/g, '"').replace(/(?<![A-Za-z0-9_])\s+|\s+(?![A-Za-z0-9_])/g, "");
}

/**
 * What of the hidden answer a hint says: a word of a blank's solution, or a
 * value a prediction asks for, that the developer can't already see in the
 * exercise or in what they typed. Null for a hint that says none. It can't
 * catch a solution put in other words; the prompt holds that line.
 */
export function givenAway(input: HintInput, hint: string): string | null {
  const ex = input.exercise;
  const parts = ex.kind === "predict" ? [{ text: ex.source }] : splitCloze(ex.source);
  const seen = [
    ex.brief,
    ...parts.flatMap((p) => ("hidden" in p ? [] : [p.text])),
    ...ex.cases.flatMap((c) => (ex.kind === "predict" ? [c.expr] : [c.expr, c.goal])),
    ...input.answers,
  ].join("\n");
  const visible = new Set(wordsIn(seen));
  const secrets =
    ex.kind === "predict"
      ? // "error" and "type error" are words a hint needs; the prompt guards those.
        ex.cases.map((c) => c.goal.trim()).filter((g) => !/^(type +)?error$/i.test(g) && !says(seen, g))
      : parts
          .flatMap((p) => ("hidden" in p ? wordsIn(p.hidden) : []))
          .filter((w) => w.length > 2 && !PLAIN_WORDS.has(w) && !visible.has(w));
  // A hint writes ['a'] for a goal of ["a"]: values are compared without that.
  const said = ex.kind === "predict" ? plainValue(hint) : hint;
  return secrets.find((s) => says(said, ex.kind === "predict" ? plainValue(s) : s)) ?? null;
}

/**
 * The request for one hint; grading's shape (gradeRequest), with its own prompt and
 * schema. `rejected` is a hint that said part of the answer, to be written again.
 */
export function hintRequest(
  input: HintInput,
  model: string = GRADE_MODEL,
  rejected?: { hint: string; word: string }
): Anthropic.Messages.MessageCreateParamsNonStreaming {
  const prompt = buildHintPrompt(input);
  const again = rejected
    ? `\n<rejected_hint>${rejected.hint}</rejected_hint>\nThat hint said "${rejected.word}", which is part of the answer. Write it again without giving that away.`
    : "";
  return {
    model,
    max_tokens: 2048,
    system: [{ type: "text", text: HINT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: prompt + again }],
    output_config: { effort: "low", format: { type: "json_schema", schema: HINT_SCHEMA } },
  };
}

/** Reads the API's reply, as parseGradeMessage does. */
export function parseHintMessage(msg: Anthropic.Messages.Message): HintReply {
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
  // Anything but a plain "syntax" counts, as "concept" is the prompt's default too.
  const gap = (out as { gap?: unknown }).gap === "syntax" ? "syntax" : "concept";
  return { hint, gap };
}

/** One hint. `call` is injected in tests; `signal` ends one nobody waits for any more. */
export async function hintExercise(input: HintInput, signal: AbortSignal, call: GradeCall = callApi): Promise<ExerciseHint> {
  const aborted = (): boolean => signal.aborted;
  if (aborted()) throw new Error("hint cancelled");
  const ask = async (rejected?: { hint: string; word: string }): Promise<HintReply> => {
    let msg: Anthropic.Messages.Message;
    try {
      msg = await call(hintRequest(input, GRADE_MODEL, rejected), signal);
      if (msg.stop_reason === "refusal") msg = await call(hintRequest(input, FALLBACK_MODEL, rejected), signal);
    } catch (err) {
      if (aborted() || err instanceof Anthropic.APIUserAbortError) throw new Error("hint cancelled");
      throw new Error(describeApiError(err, "the hint"));
    }
    return parseHintMessage(msg);
  };
  let reply = await ask();
  const word = givenAway(input, reply.hint);
  if (word !== null) {
    reply = await ask({ hint: reply.hint, word });
    // Better none than one that answers the card.
    if (givenAway(input, reply.hint) !== null) throw new Error("the hint would have given the answer away; ask again");
  }
  // An empty blank is being blocked, whatever the model called it.
  const blocked = input.answers.some((a) => a.trim() === "");
  return { hint: reply.hint, lowersRating: blocked || reply.gap !== "syntax" };
}
