import type { GrillBrief } from "./grill-protocol.js";

export const LOCKED_BRIEF_START =
  "<!-- paperclip-chat:locked-brief:start -->";
export const LOCKED_BRIEF_END = "<!-- paperclip-chat:locked-brief:end -->";

const ESCAPED_LOCKED_BRIEF_START =
  "&lt;!-- paperclip-chat:locked-brief:start --&gt;";
const ESCAPED_LOCKED_BRIEF_END =
  "&lt;!-- paperclip-chat:locked-brief:end --&gt;";

function formatBriefText(value: string): string {
  return value
    .split(LOCKED_BRIEF_START)
    .join(ESCAPED_LOCKED_BRIEF_START)
    .split(LOCKED_BRIEF_END)
    .join(ESCAPED_LOCKED_BRIEF_END)
    .replace(/\r\n|\r|\n/g, "<br>");
}

function formatList(items: string[]): string {
  return items.length === 0
    ? "None"
    : items.map((item) => `- ${formatBriefText(item)}`).join("\n");
}

function formatDecisions(brief: GrillBrief): string {
  if (brief.decisions.length === 0) return "None";

  return brief.decisions
    .map(
      ({ question, decision, rationale }) =>
        `#### ${formatBriefText(question)}\n- Decision: ${formatBriefText(decision)}\n- Rationale: ${formatBriefText(rationale)}`,
    )
    .join("\n\n");
}

export function formatLockedBrief(brief: GrillBrief): string {
  return `${LOCKED_BRIEF_START}
## Locked brief

### Why
${formatBriefText(brief.why)}

### What
${formatBriefText(brief.what)}

### Constraints
${formatList(brief.constraints)}

### Decisions
${formatDecisions(brief)}

### Open questions
${formatList(brief.open_questions)}

### Out of scope
${formatList(brief.out_of_scope)}
${LOCKED_BRIEF_END}`;
}

export function upsertLockedBriefSection(
  description: string | null | undefined,
  brief: GrillBrief,
): string {
  const current = description ?? "";
  const section = formatLockedBrief(brief);
  const startIndex = current.indexOf(LOCKED_BRIEF_START);
  const endIndex = current.indexOf(LOCKED_BRIEF_END);
  const startCount = current.split(LOCKED_BRIEF_START).length - 1;
  const endCount = current.split(LOCKED_BRIEF_END).length - 1;

  if (startCount === 1 && endCount === 1 && startIndex < endIndex) {
    return (
      current.slice(0, startIndex) +
      section +
      current.slice(endIndex + LOCKED_BRIEF_END.length)
    );
  }

  if (startCount > 0 || endCount > 0) {
    return `${current}\n\n${section}`;
  }

  const trimmed = current.replace(/\s+$/, "");
  return trimmed.length === 0 ? section : `${trimmed}\n\n${section}`;
}
