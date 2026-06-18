export type GrillQuestionKind =
  | "single_choice"
  | "multi_choice"
  | "free_text";

export interface GrillQuestion {
  id: string;
  question: string;
  recommendation: string;
  kind: GrillQuestionKind;
  options?: string[];
}

export interface GrillQuestionBatch {
  type: "grill_questions";
  layer: number;
  rationale: string;
  questions: GrillQuestion[];
  layers_remaining_estimate: number;
}

export interface GrillAnswer {
  id: string;
  answer: string | string[];
  note?: string;
}

export interface GrillAnswers {
  type: "grill_answers";
  layer: number;
  answers: GrillAnswer[];
}

export interface GrillAnswerValidation {
  valid: boolean;
  missingIds: string[];
  invalidIds: string[];
}

export interface GrillBriefDecision {
  question: string;
  decision: string;
  rationale: string;
}

export interface GrillBrief {
  type: "grill_brief";
  goal_id: string;
  why: string;
  what: string;
  constraints: string[];
  decisions: GrillBriefDecision[];
  open_questions: string[];
  out_of_scope: string[];
}

export type GrillPayload = GrillQuestionBatch | GrillBrief;

export const GRILL_PROMPT = `You are running an alignment session. Interview the human relentlessly about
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
questions, and out of scope. Do not emit any other JSON types.`;

const QUESTION_KINDS = new Set<GrillQuestionKind>([
  "single_choice",
  "multi_choice",
  "free_text",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function isQuestion(value: unknown): value is GrillQuestion {
  if (!isRecord(value)) return false;

  const { id, question, recommendation, kind, options } = value;
  if (
    !isNonEmptyString(id) ||
    !isNonEmptyString(question) ||
    !isNonEmptyString(recommendation) ||
    !isNonEmptyString(kind) ||
    !QUESTION_KINDS.has(kind as GrillQuestionKind)
  ) {
    return false;
  }

  if (kind === "single_choice" || kind === "multi_choice") {
    return (
      hasExactKeys(value, [
        "id",
        "question",
        "recommendation",
        "kind",
        "options",
      ]) &&
      isStringArray(options) &&
      options.length > 0
    );
  }

  return (
    options === undefined &&
    hasExactKeys(value, ["id", "question", "recommendation", "kind"])
  );
}

function isQuestionBatch(value: unknown): value is GrillQuestionBatch {
  if (!isRecord(value) || value.type !== "grill_questions") return false;

  const { layer, rationale, questions, layers_remaining_estimate: remaining } =
    value;
  if (
    !hasExactKeys(value, [
      "type",
      "layer",
      "rationale",
      "questions",
      "layers_remaining_estimate",
    ]) ||
    !Number.isInteger(layer) ||
    (layer as number) <= 0 ||
    !isNonEmptyString(rationale) ||
    !Array.isArray(questions) ||
    questions.length === 0 ||
    !questions.every(isQuestion) ||
    !Number.isInteger(remaining) ||
    (remaining as number) < 0
  ) {
    return false;
  }

  const ids = questions.map((question) => question.id);
  return new Set(ids).size === ids.length;
}

function isBriefDecision(value: unknown): value is GrillBriefDecision {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["question", "decision", "rationale"]) &&
    isNonEmptyString(value.question) &&
    isNonEmptyString(value.decision) &&
    isNonEmptyString(value.rationale)
  );
}

function isBrief(value: unknown): value is GrillBrief {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "type",
      "goal_id",
      "why",
      "what",
      "constraints",
      "decisions",
      "open_questions",
      "out_of_scope",
    ]) &&
    value.type === "grill_brief" &&
    isNonEmptyString(value.goal_id) &&
    isNonEmptyString(value.why) &&
    isNonEmptyString(value.what) &&
    isStringArray(value.constraints) &&
    Array.isArray(value.decisions) &&
    value.decisions.every(isBriefDecision) &&
    isStringArray(value.open_questions) &&
    isStringArray(value.out_of_scope)
  );
}

export function validateGrillBrief(value: unknown): GrillBrief | null {
  return isBrief(value) ? value : null;
}

interface GrillPayloadBlock {
  payload: GrillPayload;
  start: number;
  end: number;
}

function scanGrillPayloadBlocks(text: string): GrillPayloadBlock[] {
  const blocks: GrillPayloadBlock[] = [];
  const openingFence = /^[\t ]*```json[\t ]*$/;
  const closingFence = /^[\t ]*```[\t ]*$/;
  let blockLines: string[] | null = null;
  let blockStart = 0;
  let offset = 0;

  for (const lineWithEnding of text.match(/[^\r\n]*(?:\r\n|\n|$)/g) ?? []) {
    if (lineWithEnding.length === 0) continue;
    const line = lineWithEnding.replace(/\r?\n$/, "");
    if (openingFence.test(line)) {
      blockLines = [];
      blockStart = offset;
      offset += lineWithEnding.length;
      continue;
    }

    if (blockLines === null) {
      offset += lineWithEnding.length;
      continue;
    }
    if (!closingFence.test(line)) {
      blockLines.push(line);
      offset += lineWithEnding.length;
      continue;
    }

    try {
      const value: unknown = JSON.parse(blockLines.join("\n"));
      if (isQuestionBatch(value)) {
        blocks.push({ payload: value, start: blockStart, end: offset + line.length });
      } else {
        const brief = validateGrillBrief(value);
        if (brief) blocks.push({ payload: brief, start: blockStart, end: offset + line.length });
      }
    } catch {
      // Malformed protocol blocks remain ordinary assistant text.
    }

    blockLines = null;
    offset += lineWithEnding.length;
  }

  return blocks;
}

export function parseGrillPayloads(text: string): GrillPayload[] {
  return scanGrillPayloadBlocks(text).map((block) => block.payload);
}

export function stripGrillPayloadBlocks(text: string): string {
  const blocks = scanGrillPayloadBlocks(text);
  let cleaned = text;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    cleaned = cleaned.slice(0, block.start) + cleaned.slice(block.end);
  }
  return cleaned;
}

export function grillBriefsEqual(left: GrillBrief, right: GrillBrief): boolean {
  return left.type === right.type && left.goal_id === right.goal_id && left.why === right.why && left.what === right.what &&
    left.constraints.length === right.constraints.length && left.constraints.every((value, index) => value === right.constraints[index]) &&
    left.decisions.length === right.decisions.length && left.decisions.every((value, index) => {
      const other = right.decisions[index];
      return other !== undefined && value.question === other.question && value.decision === other.decision && value.rationale === other.rationale;
    }) &&
    left.open_questions.length === right.open_questions.length && left.open_questions.every((value, index) => value === right.open_questions[index]) &&
    left.out_of_scope.length === right.out_of_scope.length && left.out_of_scope.every((value, index) => value === right.out_of_scope[index]);
}

export function buildGrillAnswers(
  layer: number,
  answers: GrillAnswer[],
): GrillAnswers {
  return { type: "grill_answers", layer, answers };
}

export function recommendedAnswers(batch: GrillQuestionBatch): GrillAnswer[] {
  return batch.questions.flatMap((question): GrillAnswer[] => {
    if (question.kind === "free_text") {
      return [{ id: question.id, answer: question.recommendation }];
    }

    const options = question.options ?? [];
    const recommendation = question.recommendation;
    const exclusionCue = /(?:\b(?:not|no|never|without|avoid|exclude|excluding|omit|omitting|cannot)\b|\bleave\s+out\b|\bdo\s+not\b|\bdon['’]t\b|\bcan['’]t\b|\bis\s+not\s+recommended\b)/iu;
    if (exclusionCue.test(recommendation)) return [];
    const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentions = options.flatMap((option) => {
      const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])(${escapePattern(option)})(?=$|[^\\p{L}\\p{N}_])`, "giu");
      const matches: Array<{ option: string; start: number; end: number }> = [];
      for (const match of recommendation.matchAll(pattern)) {
        const prefix = match[1] ?? "";
        const start = (match.index ?? 0) + prefix.length;
        matches.push({ option, start, end: start + option.length });
      }
      return matches;
    });
    const positive = mentions.filter((mention) => !mentions.some((other) =>
      other !== mention && other.start <= mention.start && other.end >= mention.end &&
      (other.end - other.start) > (mention.end - mention.start),
    ));

    if (question.kind === "multi_choice") {
      const selected = options.filter((option) => positive.some((mention) => mention.option === option));
      return selected.length > 0 ? [{ id: question.id, answer: selected }] : [];
    }

    const starts = positive.filter((mention) => recommendation.slice(0, mention.start).trim().length === 0)
      .sort((left, right) => right.option.length - left.option.length);
    if (starts[0]) return [{ id: question.id, answer: starts[0].option }];
    const mentionedOptions = options.filter((option) => positive.some((mention) => mention.option === option));
    return mentionedOptions.length === 1 ? [{ id: question.id, answer: mentionedOptions[0]! }] : [];
  });
}

export function validateAnswers(
  batch: GrillQuestionBatch,
  answers: GrillAnswer[],
): GrillAnswerValidation {
  const questions = new Map(batch.questions.map((question) => [question.id, question]));
  const counts = new Map<string, number>();
  const invalid = new Set<string>();

  for (const answer of answers) {
    counts.set(answer.id, (counts.get(answer.id) ?? 0) + 1);
    const question = questions.get(answer.id);
    if (!question || (answer.note !== undefined && typeof answer.note !== "string")) {
      invalid.add(answer.id);
      continue;
    }

    if (question.kind === "free_text") {
      if (typeof answer.answer !== "string" || answer.answer.trim().length === 0) invalid.add(answer.id);
      continue;
    }

    const options = question.options ?? [];
    if (question.kind === "single_choice") {
      if (typeof answer.answer !== "string" || answer.answer.trim().length === 0 || !options.includes(answer.answer)) {
        invalid.add(answer.id);
      }
      continue;
    }

    if (
      !Array.isArray(answer.answer) ||
      answer.answer.length === 0 ||
      new Set(answer.answer).size !== answer.answer.length ||
      answer.answer.some((value) => typeof value !== "string" || !options.includes(value))
    ) {
      invalid.add(answer.id);
    }
  }

  for (const [id, count] of counts) {
    if (count > 1) invalid.add(id);
  }
  const missingIds = batch.questions
    .filter((question) => !counts.has(question.id))
    .map((question) => question.id);
  const invalidIds = [...invalid];
  return { valid: missingIds.length === 0 && invalidIds.length === 0, missingIds, invalidIds };
}

export function prependGrillPrompt(message: string, goalId: string): string {
  return `${GRILL_PROMPT}\n\nBound goal ID: ${goalId}\n\nHuman message:\n${message}`;
}
