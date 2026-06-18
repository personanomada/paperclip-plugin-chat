import type { GrillBrief } from "./grill-protocol.js";

export type BriefStatus = "none" | "pending" | "locked";

export interface GoalBriefRecord {
  goalId: string;
  status: "pending" | "locked";
  brief: GrillBrief | null;
  lockedBy: string | null;
  lockedAt: string | null;
}

export function briefStateKey(goalId: string): string {
  return `brief:${goalId}`;
}

export function createPendingRecord(goalId: string): GoalBriefRecord {
  return {
    goalId,
    status: "pending",
    brief: null,
    lockedBy: null,
    lockedAt: null,
  };
}

export function createLockedRecord(
  goalId: string,
  brief: GrillBrief,
  lockedBy: string,
  lockedAt: string,
): GoalBriefRecord {
  if (brief.goal_id !== goalId) {
    throw new Error(
      `Brief goal ID ${brief.goal_id} does not match record goal ID ${goalId}`,
    );
  }

  const storedBrief: GrillBrief = {
    ...brief,
    constraints: [...brief.constraints],
    decisions: brief.decisions.map((decision) => ({ ...decision })),
    open_questions: [...brief.open_questions],
    out_of_scope: [...brief.out_of_scope],
  };

  return {
    goalId,
    status: "locked",
    brief: storedBrief,
    lockedBy,
    lockedAt,
  };
}

export function briefStatus(
  record: GoalBriefRecord | null | undefined,
): BriefStatus {
  return record?.status ?? "none";
}
