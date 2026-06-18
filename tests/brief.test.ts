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
