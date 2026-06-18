import { describe, expect, it } from "vitest";

import type { GrillBrief } from "../src/grill-protocol.js";
import {
  formatLockedBrief,
  LOCKED_BRIEF_END,
  LOCKED_BRIEF_START,
  upsertLockedBriefSection,
} from "../src/brief.js";

function makeBrief(overrides: Partial<GrillBrief> = {}): GrillBrief {
  return {
    type: "grill_brief",
    goal_id: "goal-123",
    why: "Reduce uncertainty.",
    what: "Create an agreed plan.",
    constraints: ["No new dependencies.", "Keep the brief readable."],
    decisions: [
      {
        question: "Where is state stored?",
        decision: "Under the goal key.",
        rationale: "It keeps state isolated.",
      },
    ],
    open_questions: ["Who reviews it?"],
    out_of_scope: ["Executing the plan."],
    ...overrides,
  };
}

const expectedSection = `${LOCKED_BRIEF_START}
## Locked brief

### Why
Reduce uncertainty.

### What
Create an agreed plan.

### Constraints
- No new dependencies.
- Keep the brief readable.

### Decisions
#### Where is state stored?
- Decision: Under the goal key.
- Rationale: It keeps state isolated.

### Open questions
- Who reviews it?

### Out of scope
- Executing the plan.
${LOCKED_BRIEF_END}`;

describe("locked brief Markdown", () => {
  it("formats a deterministic, human-readable marked section", () => {
    expect(formatLockedBrief(makeBrief())).toBe(expectedSection);
  });

  it("uses None for every empty collection", () => {
    const result = formatLockedBrief(
      makeBrief({
        constraints: [],
        decisions: [],
        open_questions: [],
        out_of_scope: [],
      }),
    );

    expect(result).toContain("### Constraints\nNone");
    expect(result).toContain("### Decisions\nNone");
    expect(result).toContain("### Open questions\nNone");
    expect(result).toContain("### Out of scope\nNone");
  });

  it("appends to a description using two newlines and trims only trailing whitespace", () => {
    expect(upsertLockedBriefSection("  Original description.  \n \t", makeBrief())).toBe(
      `  Original description.\n\n${expectedSection}`,
    );
  });

  it.each([null, undefined, ""])("handles an empty description (%s)", (description) => {
    expect(upsertLockedBriefSection(description, makeBrief())).toBe(expectedSection);
  });

  it("replaces a generated section while preserving surrounding user content", () => {
    const description = `Before exactly.\n\n${LOCKED_BRIEF_START}\nold generated text\n${LOCKED_BRIEF_END}\n\nAfter exactly.`;

    expect(upsertLockedBriefSection(description, makeBrief())).toBe(
      `Before exactly.\n\n${expectedSection}\n\nAfter exactly.`,
    );
  });

  it("leaves user-authored Locked brief headings outside markers untouched", () => {
    const description = "## Locked brief\n\nThis heading belongs to the user.";

    expect(upsertLockedBriefSection(description, makeBrief())).toBe(
      `${description}\n\n${expectedSection}`,
    );
  });

  it.each([
    `User content\n\n${LOCKED_BRIEF_START}\nunfinished generated content`,
    `User content\n\n${LOCKED_BRIEF_END}\nmore user content`,
  ])("preserves malformed marker content and appends a complete section", (description) => {
    const result = upsertLockedBriefSection(description, makeBrief());

    expect(result).toBe(`${description}\n\n${expectedSection}`);
  });

  it.each([
    [
      "duplicate starts",
      `User content\n${LOCKED_BRIEF_START}\nfirst\n${LOCKED_BRIEF_START}\nsecond\n${LOCKED_BRIEF_END}`,
    ],
    [
      "duplicate ends",
      `User content\n${LOCKED_BRIEF_START}\ngenerated\n${LOCKED_BRIEF_END}\nstray\n${LOCKED_BRIEF_END}`,
    ],
    [
      "nested markers",
      `${LOCKED_BRIEF_START}\nouter\n${LOCKED_BRIEF_START}\ninner\n${LOCKED_BRIEF_END}\nouter\n${LOCKED_BRIEF_END}`,
    ],
    [
      "a reversed pair",
      `User content\n${LOCKED_BRIEF_END}\nmiddle\n${LOCKED_BRIEF_START}\nmore user content`,
    ],
    [
      "a stray end before an otherwise complete pair",
      `${LOCKED_BRIEF_END}\nUser content\n${LOCKED_BRIEF_START}\nold generated text\n${LOCKED_BRIEF_END}`,
    ],
    [
      "a stray start after an otherwise complete pair",
      `${LOCKED_BRIEF_START}\nold generated text\n${LOCKED_BRIEF_END}\nUser content\n${LOCKED_BRIEF_START}`,
    ],
  ])("preserves all content for malformed marker state: %s", (_name, description) => {
    expect(upsertLockedBriefSection(description, makeBrief())).toBe(
      `${description}\n\n${expectedSection}`,
    );
  });

  it.each([
    `User content\n${LOCKED_BRIEF_START}\nunfinished  \n \t`,
    `User content\n${LOCKED_BRIEF_END}\n  \n`,
    `${LOCKED_BRIEF_END}\nreversed\n${LOCKED_BRIEF_START}\n \t`,
  ])("preserves trailing whitespace in malformed marker content", (description) => {
    expect(upsertLockedBriefSection(description, makeBrief())).toBe(
      `${description}\n\n${expectedSection}`,
    );
  });

  it("neutralizes reserved markers in every rendered free-text field", () => {
    const markerText = `${LOCKED_BRIEF_START} and ${LOCKED_BRIEF_END}`;
    const result = formatLockedBrief(
      makeBrief({
        why: markerText,
        what: markerText,
        constraints: [markerText],
        decisions: [
          {
            question: markerText,
            decision: markerText,
            rationale: markerText,
          },
        ],
        open_questions: [markerText],
        out_of_scope: [markerText],
      }),
    );

    expect(result.split(LOCKED_BRIEF_START)).toHaveLength(2);
    expect(result.split(LOCKED_BRIEF_END)).toHaveLength(2);
    expect(result).toContain("&lt;!-- paperclip-chat:locked-brief:start --&gt;");
    expect(result).toContain("&lt;!-- paperclip-chat:locked-brief:end --&gt;");
  });

  it("keeps multiline values inside their intended Markdown fields", () => {
    const result = formatLockedBrief(
      makeBrief({
        why: "Why line one\n## injected why heading",
        what: "What line one\n- injected what item",
        constraints: ["Constraint line one\n## injected constraint heading"],
        decisions: [
          {
            question: "Question line one\n## injected question heading",
            decision: "Decision line one\n- injected decision item",
            rationale: "Rationale line one\n## injected rationale heading",
          },
        ],
        open_questions: ["Open line one\n- injected open item"],
        out_of_scope: ["Scope line one\n## injected scope heading"],
      }),
    );

    expect(result).toContain("Why line one<br>## injected why heading");
    expect(result).toContain("What line one<br>- injected what item");
    expect(result).toContain("- Constraint line one<br>## injected constraint heading");
    expect(result).toContain("#### Question line one<br>## injected question heading");
    expect(result).toContain("- Decision: Decision line one<br>- injected decision item");
    expect(result).toContain("- Rationale: Rationale line one<br>## injected rationale heading");
    expect(result).toContain("- Open line one<br>- injected open item");
    expect(result).toContain("- Scope line one<br>## injected scope heading");
    expect(result).not.toContain("\n## injected");
    expect(result).not.toContain("\n- injected");
  });

  it("replaces repeatedly without adding another complete marker pair", () => {
    const first = upsertLockedBriefSection("User content", makeBrief());
    const updated = makeBrief({ why: "Align everyone on the revised goal." });
    const second = upsertLockedBriefSection(first, updated);

    expect(second.match(new RegExp(LOCKED_BRIEF_START, "g"))).toHaveLength(1);
    expect(second.match(new RegExp(LOCKED_BRIEF_END, "g"))).toHaveLength(1);
    expect(second).toContain("Align everyone on the revised goal.");
    expect(second).not.toContain("Reduce uncertainty.");
  });
});
