import { describe, expect, it } from "vitest";

import {
  GRILL_PROMPT,
  buildGrillAnswers,
  parseGrillPayloads,
  prependGrillPrompt,
  recommendedAnswers,
  grillBriefsEqual,
  stripGrillPayloadBlocks,
  validateAnswers,
  validateGrillBrief,
  type GrillQuestionBatch,
} from "../src/grill-protocol.js";

function fenced(payload: unknown): string {
  return `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
}

const questionBatch = {
  type: "grill_questions",
  layer: 1,
  rationale: "Resolve the release strategy first.",
  questions: [
    {
      id: "release",
      question: "Which release strategy should we use?",
      recommendation: "Use a staged rollout.",
      kind: "single_choice",
      options: ["Staged rollout", "Immediate rollout"],
    },
  ],
  layers_remaining_estimate: 2,
};

const brief = {
  type: "grill_brief",
  goal_id: "goal-1",
  why: "Reduce release risk.",
  what: "Ship the feature through a staged rollout.",
  constraints: ["No downtime"],
  decisions: [
    {
      question: "How should we release?",
      decision: "Use a staged rollout.",
      rationale: "It limits the impact of regressions.",
    },
  ],
  open_questions: ["Which cohort goes first?"],
  out_of_scope: ["Redesigning the deployment platform"],
};

describe("Grill-Me protocol", () => {
  it("builds recommended answers for every question kind without mutating input", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions",
      layer: 2,
      rationale: "Choose defaults.",
      questions: [
        { id: "release", question: "Release?", recommendation: "Commit to ship, given roadmap", kind: "single_choice", options: ["Wait", "Ship", "Commit to ship"] },
        { id: "scope", question: "Scope?", recommendation: "Include API and web, but not mobile", kind: "multi_choice", options: ["Web", "API", "Mobile"] },
        { id: "reason", question: "Why?", recommendation: "Reduce operational risk.", kind: "free_text" },
      ],
      layers_remaining_estimate: 1,
    };
    const snapshot = structuredClone(batch);

    expect(recommendedAnswers(batch)).toEqual([
      { id: "release", answer: "Commit to ship" },
      { id: "reason", answer: "Reduce operational risk." },
    ]);
    expect(batch).toEqual(snapshot);
  });

  it("leaves choice answers empty when recommendations mention no option", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Fallbacks", layers_remaining_estimate: 0,
      questions: [
        { id: "one", question: "One?", recommendation: "Decide later", kind: "single_choice", options: ["Alpha", "Beta"] },
        { id: "many", question: "Many?", recommendation: "Decide later", kind: "multi_choice", options: ["First", "Second"] },
      ],
    };
    expect(recommendedAnswers(batch)).toEqual([]);
  });

  it("matches option phrases on boundaries and rejects ambiguous single choices", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Boundaries", layers_remaining_estimate: 0,
      questions: [
        { id: "short", question: "Short?", recommendation: "Nobody should forgo review", kind: "single_choice", options: ["No", "Go"] },
        { id: "ambiguous", question: "Ambiguous?", recommendation: "Use web and API", kind: "single_choice", options: ["Web", "API"] },
      ],
    };
    expect(recommendedAnswers(batch)).toEqual([]);
  });

  it("prefers a single option that starts the recommendation", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Start", layers_remaining_estimate: 0,
      questions: [{ id: "start", question: "Start?", recommendation: "Ship now, but consider waiting later", kind: "single_choice", options: ["Wait", "Ship"] }],
    };
    expect(recommendedAnswers(batch)).toEqual([{ id: "start", answer: "Ship" }]);
  });

  it("fails closed for multi-choice recommendations containing negation", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Scope", layers_remaining_estimate: 0,
      questions: [{ id: "scope", question: "Scope?", recommendation: "Include API and web, but not mobile and without CLI", kind: "multi_choice", options: ["Web", "API", "Mobile", "CLI"] }],
    };
    expect(recommendedAnswers(batch)).toEqual([]);
  });

  it.each([
    "not", "no", "never", "without", "avoid", "exclude", "excluding", "omit", "omitting",
    "leave out", "do not", "don't", "cannot", "can't", "is not recommended",
  ])("fails closed for choice recommendations containing the cue %s", (cue) => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Safety", layers_remaining_estimate: 0,
      questions: [{ id: "safe", question: "Safe?", recommendation: `Ship, ${cue} wait`, kind: "single_choice", options: ["Ship", "Wait"] }],
    };
    expect(recommendedAnswers(batch)).toEqual([]);
  });

  it("does not treat cue substrings inside positive words as negation", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Positive", layers_remaining_estimate: 0,
      questions: [{ id: "positive", question: "Positive?", recommendation: "Go with canonical, notable, unavoidable behavior", kind: "single_choice", options: ["Go", "Stop"] }],
    };
    expect(recommendedAnswers(batch)).toEqual([{ id: "positive", answer: "Go" }]);
  });

  it("keeps negative free-text recommendations exact", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Text", layers_remaining_estimate: 0,
      questions: [{ id: "text", question: "Text?", recommendation: "Do not ship without review.", kind: "free_text" }],
    };
    expect(recommendedAnswers(batch)).toEqual([{ id: "text", answer: "Do not ship without review." }]);
  });

  it("validates one complete answer per unique question", () => {
    const batch = questionBatch as GrillQuestionBatch;
    expect(validateAnswers(batch, [{ id: "release", answer: "Staged rollout", note: " Safer " }])).toEqual({ valid: true, missingIds: [], invalidIds: [] });
    expect(validateAnswers(batch, [])).toEqual({ valid: false, missingIds: ["release"], invalidIds: [] });
  });

  it("rejects unknown, duplicate, malformed, and out-of-options answers", () => {
    const batch: GrillQuestionBatch = {
      type: "grill_questions", layer: 1, rationale: "Validate", layers_remaining_estimate: 0,
      questions: [
        { id: "single", question: "Single?", recommendation: "A", kind: "single_choice", options: ["A", "B"] },
        { id: "multi", question: "Multi?", recommendation: "A", kind: "multi_choice", options: ["A", "B"] },
        { id: "text", question: "Text?", recommendation: "Words", kind: "free_text" },
      ],
    };
    expect(validateAnswers(batch, [
      { id: "single", answer: "C" },
      { id: "multi", answer: ["A", "A"] },
      { id: "text", answer: "   ", note: 42 as unknown as string },
      { id: "single", answer: "A" },
      { id: "unknown", answer: "A" },
    ])).toEqual({ valid: false, missingIds: [], invalidIds: ["single", "multi", "text", "unknown"] });
  });

  it("strictly validates GrillBrief values outside fenced parsing", () => {
    expect(validateGrillBrief(brief)).toEqual(brief);
    expect(validateGrillBrief({ ...brief, why: " " })).toBeNull();
    expect(validateGrillBrief({ ...brief, unexpected: true })).toBeNull();
  });

  it("parses a valid fenced grill_questions payload", () => {
    expect(parseGrillPayloads(`Before\n${fenced(questionBatch)}\nAfter`)).toEqual([
      questionBatch,
    ]);
  });

  it("parses a complete grill_brief payload", () => {
    expect(parseGrillPayloads(fenced(brief))).toEqual([brief]);
  });

  it("strips only valid recognized Grill blocks while preserving prose", () => {
    const text = `Before\n${fenced(questionBatch)}\nBetween\n${fenced(brief)}\nAfter`;
    expect(stripGrillPayloadBlocks(text)).toBe("Before\n\nBetween\n\nAfter");
  });

  it("leaves malformed and schema-invalid Grill-looking blocks visible", () => {
    const malformed = "```json\n{\"type\":\"grill_questions\"\n```";
    const invalid = fenced({ ...questionBatch, questions: [] });
    const text = `${malformed}\n${invalid}`;
    expect(stripGrillPayloadBlocks(text)).toBe(text);
  });

  it("compares briefs by their full structured content", () => {
    expect(grillBriefsEqual(brief, structuredClone(brief))).toBe(true);
    expect(grillBriefsEqual(brief, { ...brief, decisions: [{ ...brief.decisions[0], decision: "Ship now." }] })).toBe(false);
  });

  it("ignores malformed JSON and schema-invalid payloads", () => {
    const malformed = "```json\n{not valid json}\n```";
    const incomplete = fenced({
      type: "grill_brief",
      goal_id: "goal-1",
      why: "Why",
    });

    expect(parseGrillPayloads(`${malformed}\n${incomplete}`)).toEqual([]);
  });

  it("rejects duplicate question IDs", () => {
    const duplicate = {
      ...questionBatch,
      questions: [questionBatch.questions[0], questionBatch.questions[0]],
    };

    expect(parseGrillPayloads(fenced(duplicate))).toEqual([]);
  });

  it("rejects empty question batches", () => {
    expect(
      parseGrillPayloads(fenced({ ...questionBatch, questions: [] })),
    ).toEqual([]);
  });

  it.each(["single_choice", "multi_choice"])(
    "rejects %s questions without options",
    (kind) => {
      const choiceWithoutOptions = {
        ...questionBatch,
        questions: [{ ...questionBatch.questions[0], kind, options: undefined }],
      };

      expect(parseGrillPayloads(fenced(choiceWithoutOptions))).toEqual([]);
    },
  );

  it.each(["single_choice", "multi_choice"])(
    "rejects %s questions with empty options",
    (kind) => {
      const choiceWithEmptyOptions = {
        ...questionBatch,
        questions: [{ ...questionBatch.questions[0], kind, options: [] }],
      };

      expect(parseGrillPayloads(fenced(choiceWithEmptyOptions))).toEqual([]);
    },
  );

  it("rejects free_text questions with options", () => {
    const freeTextWithOptions = {
      ...questionBatch,
      questions: [
        {
          ...questionBatch.questions[0],
          kind: "free_text",
          options: ["Unexpected choice"],
        },
      ],
    };

    expect(parseGrillPayloads(fenced(freeTextWithOptions))).toEqual([]);
  });

  it("rejects unsupported question kinds", () => {
    const unsupported = {
      ...questionBatch,
      questions: [{ ...questionBatch.questions[0], kind: "ranking" }],
    };

    expect(parseGrillPayloads(fenced(unsupported))).toEqual([]);
  });

  it.each([0, -1, 1.5])("rejects non-positive or non-integer layer %s", (layer) => {
    expect(parseGrillPayloads(fenced({ ...questionBatch, layer }))).toEqual([]);
  });

  it.each([-1, 1.5])(
    "rejects invalid layers_remaining_estimate %s",
    (layersRemainingEstimate) => {
      expect(
        parseGrillPayloads(
          fenced({
            ...questionBatch,
            layers_remaining_estimate: layersRemainingEstimate,
          }),
        ),
      ).toEqual([]);
    },
  );

  it.each([
    [
      "question ID",
      {
        ...questionBatch,
        questions: [{ ...questionBatch.questions[0], id: " \t" }],
      },
    ],
    ["brief why", { ...brief, why: "   " }],
  ])("rejects whitespace-only %s strings", (_field, payload) => {
    expect(parseGrillPayloads(fenced(payload))).toEqual([]);
  });

  it.each([
    ["constraints", { ...brief, constraints: [42] }],
    ["decisions", { ...brief, decisions: ["invalid"] }],
    ["open_questions", { ...brief, open_questions: [false] }],
    ["out_of_scope", { ...brief, out_of_scope: [null] }],
  ])("rejects malformed %s array members", (_field, payload) => {
    expect(parseGrillPayloads(fenced(payload))).toEqual([]);
  });

  it("returns only recognized valid fenced JSON blocks", () => {
    const unknown = fenced({ type: "grill_answers", layer: 1, answers: [] });

    expect(
      parseGrillPayloads(`${unknown}\n${fenced(questionBatch)}\n${fenced(brief)}`),
    ).toEqual([questionBatch, brief]);
  });

  it.each([
    ["question batch", { ...questionBatch, unexpected: true }],
    [
      "question",
      {
        ...questionBatch,
        questions: [{ ...questionBatch.questions[0], unexpected: true }],
      },
    ],
    ["brief", { ...brief, unexpected: true }],
    [
      "brief decision",
      {
        ...brief,
        decisions: [{ ...brief.decisions[0], unexpected: true }],
      },
    ],
  ])("rejects unknown properties on a %s", (_description, payload) => {
    expect(parseGrillPayloads(fenced(payload))).toEqual([]);
  });

  it.each([
    ["opening", `Prefix ${fenced(questionBatch)}`],
    ["closing", `${fenced(questionBatch)} suffix`],
  ])("ignores JSON fences whose %s fence is embedded mid-line", (_kind, text) => {
    expect(parseGrillPayloads(text)).toEqual([]);
  });

  it("accepts fences on whitespace-only lines with CRLF endings", () => {
    const text = ` \t\`\`\`json \t\r\n${JSON.stringify(questionBatch)}\r\n \t\`\`\` \t`;

    expect(parseGrillPayloads(text)).toEqual([questionBatch]);
  });

  it("recovers from many unterminated openers and parses the next complete block", () => {
    const text = `${"```json\n".repeat(5_000)}${fenced(questionBatch)}`;

    expect(parseGrillPayloads(text)).toEqual([questionBatch]);
  });

  it("builds one complete grill_answers payload", () => {
    expect(
      buildGrillAnswers(2, [
        { id: "release", answer: "Staged rollout" },
        {
          id: "cohorts",
          answer: ["Internal", "Beta"],
          note: "Start small.",
        },
      ]),
    ).toEqual({
      type: "grill_answers",
      layer: 2,
      answers: [
        { id: "release", answer: "Staged rollout" },
        {
          id: "cohorts",
          answer: ["Internal", "Beta"],
          note: "Start small.",
        },
      ],
    });
  });

  it("injects the exact prompt, bound goal ID, and human message", () => {
    expect(prependGrillPrompt("Discuss scope", "goal-1")).toBe(
      `${GRILL_PROMPT}\n\nBound goal ID: goal-1\n\nHuman message:\nDiscuss scope`,
    );
  });

  it("ships the exact approved Grill-Me prompt", () => {
    expect(GRILL_PROMPT).toBe(`You are running an alignment session. Interview the human relentlessly about
every aspect of this plan until you reach shared understanding. Walk down each
branch of the design decision tree, resolving dependencies between decisions.

Batch your questions by dependency layer. Ask every *independent* question for
the current layer together in one batch. Do not ask a dependent question until
the answers it depends on are resolved. Do not ask strictly one at a time.

For every question, provide your recommended answer. If a question can be
answered by exploring the codebase, explore the codebase and answer it yourself
instead of asking.

If an approach looks wrong, say so clearly with specific reasons. Keep pushing
as long as you have a valid technical, product, or strategic concern. Concede
only when the human explicitly overrules you. Do not be contrarian for its own
sake.

Emit questions ONLY as a fenced json block of type \`grill_questions\` using the
agreed schema. When you have reached shared understanding, stop interviewing
and emit a single fenced json block of type \`grill_brief\` summarizing the
agreed contract: why, what, constraints, decisions with rationale, open
questions, and out of scope. Do not emit any other JSON types.`);
  });
});
