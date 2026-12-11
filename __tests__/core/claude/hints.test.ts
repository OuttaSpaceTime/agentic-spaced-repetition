import { describe, it, expect } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { buildHintPrompt, hintExercise, hintRequest, parseHintMessage, HINT_SCHEMA, type HintInput } from "../../../src/core/claude/hints.js";
import { MAX_ANSWER_CHARS } from "../../../src/core/content/content-rules.js";
import type { GradeCall } from "../../../src/core/claude/grading.js";
import type { ExerciseResult } from "../../../src/core/exercises/exercises.js";

type Message = Anthropic.Messages.Message;

function reply(out: unknown, extra: Partial<Message> = {}): Message {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }],
    stop_reason: "end_turn",
    ...extra,
  } as Message;
}

const result: ExerciseResult = {
  status: "wrong",
  cases: [{ expr: "[1, 2].map { |x| x * 2 }", pass: false, actual: "[1, 2]", goal: "[2, 4]", error: null }],
  output: "",
  stderr: "",
  error: null,
  durationMs: 50,
  rating: null,
  explain: null,
  picture: null,
};

const input = (over: Partial<HintInput> = {}): HintInput => ({
  exercise: {
    kind: "fill",
    lang: "ruby",
    brief: "Double each.",
    source: "[1, 2].{{c1::map}} { |x| x * 2 }",
    cases: [{ expr: "[1, 2].map { |x| x * 2 }", goal: "[2, 4]" }],
    explain: "map collects the block's values.",
  },
  answers: ["each"],
  result,
  previous: [],
  ...over,
});

describe("code card hints", () => {
  it("asks Haiku at low effort with no tools, for one hint as structured output", () => {
    const req = hintRequest(input());
    expect(req.model).toBe("claude-haiku-5-5");
    expect(req.tools).toBeUndefined();
    expect(req.output_config).toEqual({ effort: "low", format: { type: "json_schema", schema: HINT_SCHEMA } });
    const system = req.system as Anthropic.Messages.TextBlockParam[];
    expect(system[0].text).toMatch(/Never give the solution away/);
    expect(system[0].text).toContain(`at most ${MAX_ANSWER_CHARS} characters`);
  });

  it("puts the solution, the answers, the run and the hints before in the prompt", () => {
    const prompt = buildHintPrompt(input({ previous: ["Think about what each returns.", "Another method collects."] }));
    expect(prompt).toContain("[1, 2].{{c1::map}} { |x| x * 2 }");
    expect(prompt).toContain("blank 1: each");
    expect(prompt).toContain("status: wrong");
    expect(prompt).toContain("gave [1, 2], needs [2, 4]");
    expect(prompt).toContain("<earlier_hints>\n1. Think about what each returns.\n2. Another method collects.\n</earlier_hints>");
  });

  it("says a blank was left empty, and calls a prediction's answers cases", () => {
    expect(buildHintPrompt(input({ answers: [" "] }))).toContain("blank 1: (empty)");
    const predict = input({ exercise: { ...input().exercise, kind: "predict", source: "r = 1" }, answers: ["2"] });
    expect(buildHintPrompt(predict)).toContain("case 1: 2");
    expect(buildHintPrompt(input())).not.toContain("<earlier_hints>");
  });

  it("gives Claude the hidden setup, marked hidden, and only when there is one", () => {
    const withSetup = input({ exercise: { ...input().exercise, setup: "LIST = [1, 2]" } });
    expect(buildHintPrompt(withSetup)).toContain('<setup hidden_from_developer="true">\nLIST = [1, 2]\n</setup>');
    expect(buildHintPrompt(input())).not.toContain("<setup");
  });

  it("parses the hint and refuses an empty or broken one", () => {
    expect(parseHintMessage(reply({ hint: " Which method keeps the block's values? " }))).toEqual({
      hint: "Which method keeps the block's values?",
    });
    expect(() => parseHintMessage(reply({ hint: "" }))).toThrow(/empty/);
    expect(() => parseHintMessage(reply("nope"))).toThrow(/JSON/);
    expect(() => parseHintMessage(reply("", { stop_reason: "max_tokens" }))).toThrow(/cut off/);
  });

  it("asks Sonnet once when Haiku declines", async () => {
    const models: string[] = [];
    const call: GradeCall = async (body) => {
      models.push(body.model);
      return body.model === "claude-haiku-5-5" ? reply("", { stop_reason: "refusal" }) : reply({ hint: "Look at the return value." });
    };
    expect(await hintExercise(input(), new AbortController().signal, call)).toEqual({ hint: "Look at the return value." });
    expect(models).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
  });

  it("says what went wrong in its own name, and says nothing more of a cancelled one", async () => {
    const failing: GradeCall = () => Promise.reject(new Anthropic.APIConnectionError({ message: "down" }));
    await expect(hintExercise(input(), new AbortController().signal, failing)).rejects.toThrow("the hint could not reach the Claude API");
    const stopped = new AbortController();
    stopped.abort();
    await expect(hintExercise(input(), stopped.signal, failing)).rejects.toThrow("hint cancelled");
  });
});
