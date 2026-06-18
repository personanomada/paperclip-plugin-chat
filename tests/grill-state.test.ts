import { describe, expect, it } from "vitest";

import type { GrillBrief } from "../src/grill-protocol.js";
import {
  briefStateKey,
  briefStatus,
  createLockedRecord,
  createPendingRecord,
} from "../src/grill-state.js";

const brief: GrillBrief = {
  type: "grill_brief",
  goal_id: "goal-123",
  why: "Reduce uncertainty.",
  what: "Create an agreed plan.",
  constraints: ["No new dependencies."],
  decisions: [
    {
      question: "Where is state stored?",
      decision: "Under the goal key.",
      rationale: "It keeps state isolated.",
    },
  ],
  open_questions: ["Who reviews it?"],
  out_of_scope: ["Executing the plan."],
};

describe("goal brief state", () => {
  it("builds the goal-scoped state key", () => {
    expect(briefStateKey("goal-123")).toBe("brief:goal-123");
  });

  it("creates an exact pending record", () => {
    expect(createPendingRecord("goal-123")).toEqual({
      goalId: "goal-123",
      status: "pending",
      brief: null,
      lockedBy: null,
      lockedAt: null,
    });
  });

  it("creates an exact locked record without mutating the supplied brief", () => {
    const original = structuredClone(brief);

    expect(
      createLockedRecord(
        "goal-123",
        brief,
        "agent-7",
        "2026-06-18T08:00:00.000Z",
      ),
    ).toEqual({
      goalId: "goal-123",
      status: "locked",
      brief,
      lockedBy: "agent-7",
      lockedAt: "2026-06-18T08:00:00.000Z",
    });
    expect(brief).toEqual(original);
  });

  it("deeply snapshots the supplied brief against later caller mutation", () => {
    const supplied = structuredClone(brief);
    const original = structuredClone(supplied);
    const record = createLockedRecord(
      "goal-123",
      supplied,
      "agent-7",
      "2026-06-18T08:00:00.000Z",
    );

    supplied.why = "Changed why.";
    supplied.constraints.push("A new constraint.");
    supplied.decisions[0].question = "Changed question?";
    supplied.decisions[0].decision = "Changed decision.";
    supplied.decisions[0].rationale = "Changed rationale.";
    supplied.decisions.push({
      question: "Another question?",
      decision: "Another decision.",
      rationale: "Another rationale.",
    });
    supplied.open_questions.push("Another open question?");
    supplied.out_of_scope.push("Another exclusion.");

    expect(record.brief).toEqual(original);
    expect(record.brief).not.toBe(supplied);
    expect(record.brief?.constraints).not.toBe(supplied.constraints);
    expect(record.brief?.decisions).not.toBe(supplied.decisions);
    expect(record.brief?.decisions[0]).not.toBe(supplied.decisions[0]);
    expect(record.brief?.open_questions).not.toBe(supplied.open_questions);
    expect(record.brief?.out_of_scope).not.toBe(supplied.out_of_scope);
  });

  it("rejects a brief bound to a different goal", () => {
    expect(() =>
      createLockedRecord(
        "another-goal",
        brief,
        "agent-7",
        "2026-06-18T08:00:00.000Z",
      ),
    ).toThrow(/goal/i);
  });

  it("reports none, pending, and locked statuses", () => {
    expect(briefStatus(null)).toBe("none");
    expect(briefStatus(undefined)).toBe("none");
    expect(briefStatus(createPendingRecord("goal-123"))).toBe("pending");
    expect(
      briefStatus(
        createLockedRecord(
          "goal-123",
          brief,
          "agent-7",
          "2026-06-18T08:00:00.000Z",
        ),
      ),
    ).toBe("locked");
  });
});
