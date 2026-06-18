# Grill-Me Planning Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add goal-bound Grill-Me interviews, locked briefs, fan-out status signaling, configurable triggers, commands, planning-agent selection, and human-input notifications to the chat plugin.

**Architecture:** Pure protocol, brief, state, command, and agent-selection logic lives in focused TypeScript modules. The existing worker remains the host integration boundary, while the existing React page adds goal binding, batch forms, brief review, and lock controls using current Tailwind conventions. Plugin state is authoritative for gate status; goal descriptions contain the human-readable locked brief.

**Tech Stack:** TypeScript, React 19, Paperclip Plugin SDK, Vitest, esbuild

---

## File Map

- Create `src/grill-protocol.ts`: protocol types, fixed prompt, fenced JSON parser, validation, answer construction.
- Create `src/grill-state.ts`: brief-record types, keys, state transition helpers.
- Create `src/brief.ts`: Markdown rendering and idempotent goal-description update.
- Create `src/agent-selection.ts`: planning-agent compatibility and fallback order.
- Create `src/commands.ts`: built-in/custom command normalization and action allow-list.
- Create `tests/grill-protocol.test.ts`: F1/F2 protocol and prompt tests.
- Create `tests/grill-state.test.ts`: F3/F4 state transition tests.
- Create `tests/brief.test.ts`: locked brief formatting and preservation tests.
- Create `tests/agent-selection.test.ts`: F6 fallback tests.
- Create `tests/commands.test.ts`: F7 prompt/action command tests.
- Create `tests/worker.test.ts`: SDK harness tests for worker actions, tools, triggers, and notifications.
- Modify `src/types.ts`: thread mode, goal binding, structured message metadata, config/UI types.
- Modify `src/manifest.ts`: capabilities, tool declaration, and instance config.
- Modify `src/worker.ts`: config/data/actions/events/tool integration and prompt injection.
- Modify `src/ui/index.tsx`: Grill-Me entry points, forms, brief review, commands, and locked state.
- Modify `package.json`: Vitest test script and dependency.
- Modify `README.md`: features, configuration, commands, build caveat, agent-rule wiring.
- Create `changelog/2026-06-18-grill-me-planning-mode.md`: release note and VERIFY report.
- Create `docs/grill-me-acceptance-checklist.md`: Section 8 evidence and manual checks.

### Task 1: Establish the Test Runner and Grill Protocol

**Files:**
- Modify: `package.json`
- Create: `src/grill-protocol.ts`
- Create: `tests/grill-protocol.test.ts`

- [ ] **Step 1: Add the test command and Vitest development dependency**

Add these exact entries while retaining existing scripts and dependencies:

```json
{
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "devDependencies": {
    "vitest": "^3.2.4"
  }
}
```

- [ ] **Step 2: Bootstrap the unpublished SDK for local development**

In a clean temporary checkout of `paperclipai/paperclip`, run:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @paperclipai/shared build
corepack pnpm --filter @paperclipai/plugin-sdk build
corepack pnpm --filter @paperclipai/shared pack --pack-destination $env:TEMP\paperclip-packs
corepack pnpm --filter @paperclipai/plugin-sdk pack --pack-destination $env:TEMP\paperclip-packs
```

Then install both tarballs in this plugin worktree without persisting local paths:

```powershell
npm install --no-save --package-lock=false $env:TEMP\paperclip-packs\paperclipai-shared-*.tgz $env:TEMP\paperclip-packs\paperclipai-plugin-sdk-*.tgz
```

Expected: `node_modules/@paperclipai/shared` and `node_modules/@paperclipai/plugin-sdk` exist, and the plugin `package.json` still declares `@paperclipai/plugin-sdk: ^1.0.0`.

- [ ] **Step 3: Write failing protocol tests**

Create tests that import the wished-for API and assert all three core outcomes:

```ts
import { describe, expect, it } from "vitest";
import {
  GRILL_PROMPT,
  buildGrillAnswers,
  parseGrillPayloads,
  prependGrillPrompt,
} from "../src/grill-protocol.js";

describe("Grill-Me protocol", () => {
  it("parses one dependency-layer question batch from fenced JSON", () => {
    const text = '```json\n{"type":"grill_questions","layer":1,"rationale":"Start here","questions":[{"id":"q1","question":"Ship?","recommendation":"Ship","kind":"single_choice","options":["Ship","Explore"]}],"layers_remaining_estimate":2}\n```';
    expect(parseGrillPayloads(text)).toMatchObject([{ type: "grill_questions", layer: 1 }]);
  });

  it("leaves invalid payloads unparsed", () => {
    expect(parseGrillPayloads('```json\n{"type":"grill_questions","layer":1,"questions":[]}\n```')).toEqual([]);
  });

  it("builds one complete answers payload for a layer", () => {
    expect(buildGrillAnswers(1, [{ id: "q1", answer: "Ship" }])).toEqual({
      type: "grill_answers",
      layer: 1,
      answers: [{ id: "q1", answer: "Ship" }],
    });
  });

  it("prepends the shipped prompt and bound goal", () => {
    const result = prependGrillPrompt("Discuss scope", "goal-1");
    expect(result).toContain(GRILL_PROMPT);
    expect(result).toContain("Bound goal ID: goal-1");
    expect(result.endsWith("Discuss scope")).toBe(true);
  });
});
```

- [ ] **Step 4: Run the tests and verify RED**

Run: `npm test -- tests/grill-protocol.test.ts`

Expected: FAIL because `src/grill-protocol.ts` does not exist.

- [ ] **Step 5: Implement the protocol module**

Define and export these exact public types and functions:

```ts
export type GrillQuestionKind = "single_choice" | "multi_choice" | "free_text";
export interface GrillQuestion { id: string; question: string; recommendation: string; kind: GrillQuestionKind; options?: string[] }
export interface GrillQuestionBatch { type: "grill_questions"; layer: number; rationale: string; questions: GrillQuestion[]; layers_remaining_estimate: number }
export interface GrillAnswer { id: string; answer: string | string[]; note?: string }
export interface GrillAnswers { type: "grill_answers"; layer: number; answers: GrillAnswer[] }
export interface GrillBriefDecision { question: string; decision: string; rationale: string }
export interface GrillBrief { type: "grill_brief"; goal_id: string; why: string; what: string; constraints: string[]; decisions: GrillBriefDecision[]; open_questions: string[]; out_of_scope: string[] }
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

export function parseGrillPayloads(text: string): GrillPayload[];
export function buildGrillAnswers(layer: number, answers: GrillAnswer[]): GrillAnswers;
export function prependGrillPrompt(message: string, goalId: string): string;
```

Validation must reject duplicate IDs, empty batches, unsupported kinds, missing choice options, non-positive layers, and incomplete brief fields. `parseGrillPayloads` catches JSON errors and returns only recognized valid blocks. `prependGrillPrompt` returns `${GRILL_PROMPT}\n\nBound goal ID: ${goalId}\n\nHuman message:\n${message}`.

- [ ] **Step 6: Run the protocol tests and verify GREEN**

Run: `npm test -- tests/grill-protocol.test.ts`

Expected: PASS with four tests.

- [ ] **Step 7: Commit the protocol slice**

```powershell
git add package.json package-lock.json src/grill-protocol.ts tests/grill-protocol.test.ts
git commit -m "feat: add Grill-Me protocol"
```

### Task 2: Add Goal Brief State and Goal Description Persistence

**Files:**
- Create: `src/grill-state.ts`
- Create: `src/brief.ts`
- Create: `tests/grill-state.test.ts`
- Create: `tests/brief.test.ts`

- [ ] **Step 1: Write failing state and brief tests**

Test the transition model and idempotent description replacement:

```ts
import { describe, expect, it } from "vitest";
import { createLockedRecord, createPendingRecord, briefStatus } from "../src/grill-state.js";
import { upsertLockedBriefSection } from "../src/brief.js";

describe("goal brief state", () => {
  it("distinguishes none, pending, and locked", () => {
    expect(briefStatus(null)).toBe("none");
    expect(briefStatus(createPendingRecord("goal-1"))).toBe("pending");
    expect(briefStatus(createLockedRecord("goal-1", { type: "grill_brief", goal_id: "goal-1", why: "Why", what: "What", constraints: [], decisions: [], open_questions: [], out_of_scope: [] }, "user-1", "2026-06-18T08:00:00.000Z"))).toBe("locked");
  });
});

describe("locked brief section", () => {
  const brief = { type: "grill_brief" as const, goal_id: "goal-1", why: "Why", what: "What", constraints: ["Small"], decisions: [], open_questions: [], out_of_scope: [] };

  it("preserves existing goal text", () => {
    expect(upsertLockedBriefSection("Original", brief)).toContain("Original\n\n## Locked brief");
  });

  it("replaces an existing generated section", () => {
    const once = upsertLockedBriefSection("Original", brief);
    const twice = upsertLockedBriefSection(once, { ...brief, what: "Changed" });
    expect(twice.match(/## Locked brief/g)).toHaveLength(1);
    expect(twice).toContain("Changed");
  });
});
```

- [ ] **Step 2: Verify RED**

Run: `npm test -- tests/grill-state.test.ts tests/brief.test.ts`

Expected: FAIL because both modules are missing.

- [ ] **Step 3: Implement state and Markdown helpers**

Export this state API:

```ts
export type BriefStatus = "none" | "pending" | "locked";
export interface GoalBriefRecord { goalId: string; status: Exclude<BriefStatus, "none">; brief: GrillBrief | null; lockedBy: string | null; lockedAt: string | null }
export const briefStateKey = (goalId: string) => `brief:${goalId}`;
export const createPendingRecord = (goalId: string): GoalBriefRecord => ({ goalId, status: "pending", brief: null, lockedBy: null, lockedAt: null });
export function createLockedRecord(goalId: string, brief: GrillBrief, lockedBy: string, lockedAt: string): GoalBriefRecord;
export const briefStatus = (record: GoalBriefRecord | null): BriefStatus => record?.status ?? "none";
```

`src/brief.ts` must export `formatLockedBrief(brief)` and `upsertLockedBriefSection(description, brief)`. Use `<!-- paperclip-chat:locked-brief:start -->` and `<!-- paperclip-chat:locked-brief:end -->` markers around the generated section so replacement cannot delete user-authored headings.

- [ ] **Step 4: Verify GREEN**

Run: `npm test -- tests/grill-state.test.ts tests/brief.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit state and persistence helpers**

```powershell
git add src/grill-state.ts src/brief.ts tests/grill-state.test.ts tests/brief.test.ts
git commit -m "feat: add locked brief state"
```

### Task 3: Add Configurable Agent Selection and Commands

**Files:**
- Create: `src/agent-selection.ts`
- Create: `src/commands.ts`
- Create: `tests/agent-selection.test.ts`
- Create: `tests/commands.test.ts`
- Modify: `src/manifest.ts`

- [ ] **Step 1: Write failing selection and command tests**

Use small agent fixtures and assert this exact order: configured ID, configured role, `Chat Assistant`, `general`, first compatible. Also assert prompt commands return `{ kind: "prompt", prompt: value }`, action commands accept only `grill` and `require_alignment`, and duplicate custom names override built-ins only after normalization.

```ts
expect(selectPlanningAgent(agents, "claude_local", { planningAgentId: "planner" })?.id).toBe("planner");
expect(resolveCommand({ name: "align", description: "Align", type: "action", value: "grill" })).toEqual({ kind: "action", action: "grill" });
expect(() => resolveCommand({ name: "bad", description: "Bad", type: "action", value: "deleteThread" })).toThrow("Unsupported custom action");
```

- [ ] **Step 2: Verify RED**

Run: `npm test -- tests/agent-selection.test.ts tests/commands.test.ts`

Expected: FAIL because the modules are missing.

- [ ] **Step 3: Implement both pure modules**

Use these public contracts:

```ts
export interface PlanningAgentConfig { planningAgentId?: string; planningAgentRole?: string }
export function selectPlanningAgent(agents: Agent[], adapterType: string, config: PlanningAgentConfig): Agent | null;

export interface CustomSlashCommand { name: string; description: string; type: "prompt" | "action"; value: string }
export type ResolvedCommand = { kind: "prompt"; prompt: string } | { kind: "action"; action: "grill" | "require_alignment" };
export function resolveCommand(command: CustomSlashCommand): ResolvedCommand;
export function mergeCommands(builtIns: CustomSlashCommand[], custom: CustomSlashCommand[]): CustomSlashCommand[];
```

Filter terminated and adapter-incompatible agents before applying selection order. Normalize command names to lowercase alphanumeric, underscore, and hyphen characters.

- [ ] **Step 4: Extend the manifest**

Add capabilities `events.subscribe`, `events.emit`, `goals.read`, `goals.update`, `issues.read`, and `agent.tools.register`. Declare `check_brief_status` with an object schema requiring a string `goalId`. Add config properties for `planningAgentId`, `planningAgentRole`, `alignmentLabelId`, and a `customCommands` array whose item schema requires `name`, `description`, `type`, and `value` and restricts `type` to `prompt | action`.

- [ ] **Step 5: Verify GREEN and typecheck**

Run: `npm test -- tests/agent-selection.test.ts tests/commands.test.ts`

Run: `npm run typecheck`

Expected: both commands exit 0.

- [ ] **Step 6: Commit config and selection**

```powershell
git add src/agent-selection.ts src/commands.ts src/manifest.ts tests/agent-selection.test.ts tests/commands.test.ts
git commit -m "feat: configure planning agent and commands"
```

### Task 4: Integrate Thread Mode, Prompt Injection, Parsing, and Notifications

**Files:**
- Modify: `src/types.ts`
- Modify: `src/worker.ts`
- Create: `tests/worker.test.ts`

- [ ] **Step 1: Extend shared types in the tests' wished-for shape**

The worker tests must expect threads to contain:

```ts
mode: "chat" | "grill";
goalId: string | null;
```

Extend assistant metadata with optional `grillPayloads: GrillPayload[]`, and add UI data types `GoalOption`, `PluginChatConfig`, and `GoalBriefRecord` imports rather than duplicating protocol types.

- [ ] **Step 2: Write failing SDK harness tests**

Using `createTestHarness({ manifest, config })`, call `await plugin.setup(harness.ctx)`, seed a goal and agents, then assert:

```ts
const thread = await harness.performAction<ChatThread>("createThread", { companyId, adapterType: "claude_local", mode: "grill", goalId });
expect(thread).toMatchObject({ mode: "grill", goalId });
expect(harness.activity.some((entry) => entry.entityId === goalId)).toBe(true);
```

Simulate a session stdout event containing a valid fenced question batch followed by `done`; then assert persisted assistant metadata contains the parsed batch and one `grill.awaiting_human` event was emitted. Capture sent session prompts through the harness and assert the fixed prompt is present for grill threads and absent for chat threads.

Before invoking actions, subscribe a test callback with `harness.ctx.events.on("plugin.paperclip-chat.grill.awaiting_human", ...)` and collect received payloads because the harness dispatches emitted plugin events rather than exposing a separate event log.

- [ ] **Step 3: Verify RED**

Run: `npm test -- tests/worker.test.ts`

Expected: FAIL because worker actions do not support mode, goal binding, or parsed payload metadata.

- [ ] **Step 4: Implement worker integration**

Add helpers in `worker.ts` for `getBriefRecord`, `saveBriefRecord`, `requireAlignment`, and `notifyAwaitingHuman`. Register data handlers:

```ts
ctx.data.register("goals", async ({ companyId }) => ctx.goals.list({ companyId: String(companyId), limit: 200 }));
ctx.data.register("pluginConfig", async () => normalizePluginConfig(await ctx.config.get()));
ctx.data.register("briefStatus", async ({ companyId, goalId }) => getBriefRecord(ctx, String(companyId), String(goalId)));
```

Update `createThread` to validate a Grill-Me goal through `ctx.goals.get`, persist mode/goal ID, and mark the goal pending. In `sendMessage`, call `prependGrillPrompt` only when `thread.mode === "grill"`; keep answer JSON as the displayed user message while sending the enriched prompt to the agent. After the full assistant response is assembled, parse it once, persist payloads in metadata, and notify only for a newly observed `(threadId, layer)`.

- [ ] **Step 5: Verify GREEN**

Run: `npm test -- tests/worker.test.ts`

Expected: prompt, parsing, pending, and notification tests pass.

- [ ] **Step 6: Commit the grill loop**

```powershell
git add src/types.ts src/worker.ts tests/worker.test.ts
git commit -m "feat: integrate Grill-Me thread loop"
```

### Task 5: Implement Locked Brief Actions and Fan-Out Tool

**Files:**
- Modify: `src/worker.ts`
- Modify: `tests/worker.test.ts`

- [ ] **Step 1: Add failing lock-order and tool tests**

Test `check_brief_status` before pending, after pending, and after lock for two different goal IDs. Test `lockBrief` with an authenticated user actor and assert the updated goal description, state metadata, activity entry, and emitted event. Add a failure test where `goals.update` rejects and assert the state remains pending.

```ts
expect(await harness.executeTool("check_brief_status", { goalId }, { companyId })).toMatchObject({ data: { status: "pending", lockedAt: null } });
await harness.performAction("lockBrief", { companyId, goalId, brief }, { actor: { type: "user", id: "user-1" } });
expect(await harness.executeTool("check_brief_status", { goalId }, { companyId })).toMatchObject({ data: { status: "locked" } });
```

- [ ] **Step 2: Verify RED**

Run: `npm test -- tests/worker.test.ts -t "locked brief|check_brief_status"`

Expected: FAIL because the action and tool are not registered.

- [ ] **Step 3: Implement strict lock ordering**

Register `lockBrief` and validate the payload with the protocol validator. Require `brief.goal_id === goalId`. Read the goal, call `ctx.goals.update` with `upsertLockedBriefSection`, then write the locked state record, then emit `brief.locked`, then log activity. Use the action context's authenticated actor ID for `lockedBy` and reject system/unknown actors because locking requires explicit human confirmation.

Register the tool:

```ts
ctx.tools.register("check_brief_status", {
  displayName: "Check brief status",
  description: "Check whether a goal's required alignment brief is locked before decomposing or delegating it.",
  parametersSchema: { type: "object", required: ["goalId"], properties: { goalId: { type: "string" } }, additionalProperties: false },
}, async (params, runCtx) => {
  const goalId = (params as { goalId: string }).goalId;
  const record = await getBriefRecord(ctx, runCtx.companyId, goalId);
  return { data: { status: briefStatus(record), lockedAt: record?.lockedAt ?? null }, content: JSON.stringify({ status: briefStatus(record), lockedAt: record?.lockedAt ?? null }) };
});
```

- [ ] **Step 4: Verify GREEN**

Run: `npm test -- tests/worker.test.ts -t "locked brief|check_brief_status"`

Expected: PASS.

- [ ] **Step 5: Commit the gate signal**

```powershell
git add src/worker.ts tests/worker.test.ts
git commit -m "feat: lock goal briefs and expose gate status"
```

### Task 6: Implement Label, Button, Slash, and Custom Command Triggers

**Files:**
- Modify: `src/worker.ts`
- Modify: `tests/worker.test.ts`

- [ ] **Step 1: Add failing trigger tests**

Assert `requireAlignment` marks a selected goal pending, `/grill <goalId>` uses the same action path, an `issue.updated` event with the configured `alignmentLabelId` and a goal-bound issue marks the goal pending once, prompt commands send their configured value, and action commands dispatch only `grill` or `require_alignment`.

- [ ] **Step 2: Verify RED**

Run: `npm test -- tests/worker.test.ts -t "alignment trigger|custom command"`

Expected: FAIL because these registrations are missing.

- [ ] **Step 3: Register trigger actions and label subscription**

Add `requireAlignment`, `enableGrill`, and `executeCustomCommand` actions. `enableGrill` validates goal existence and refuses to retarget a thread that already contains messages. `executeCustomCommand` resolves the configured command by name; prompt commands return `{ kind: "prompt", prompt }` for the UI to send through `sendMessage`, and action commands invoke the same internal handlers used by the first-party buttons.

Register one `issue.updated` subscription during setup. On each event, read current config, return immediately when `alignmentLabelId` is absent, fetch the issue using payload issue ID and event company ID, and call `requireAlignment` only when `issue.labelIds` includes the configured ID and `issue.goalId` is non-null.

- [ ] **Step 4: Verify GREEN**

Run: `npm test -- tests/worker.test.ts -t "alignment trigger|custom command"`

Expected: PASS with no duplicate activity/event records.

- [ ] **Step 5: Commit triggers and commands**

```powershell
git add src/worker.ts tests/worker.test.ts
git commit -m "feat: add alignment triggers and custom commands"
```

### Task 7: Build the Batched Question and Locked Brief UI

**Files:**
- Modify: `src/ui/index.tsx`
- Modify: `src/types.ts`

- [ ] **Step 1: Add pure UI answer validation tests to the protocol suite**

Add protocol helpers `recommendedAnswers(batch)` and `validateAnswers(batch, answers)` with tests covering radio, checkbox, textarea, accept-all recommendations, and incomplete submission. Run the tests first and confirm they fail because the helpers are absent.

- [ ] **Step 2: Implement the answer helpers and verify GREEN**

Run: `npm test -- tests/grill-protocol.test.ts`

Expected: PASS, including the new answer-completion cases.

- [ ] **Step 3: Add worker actions to the page**

Load `goals`, `pluginConfig`, and `briefStatus`. Register hooks for `enableGrill`, `requireAlignment`, `lockBrief`, and `executeCustomCommand`. Merge custom commands with built-ins and add built-in `/grill` and `/require-alignment` action entries.

Replace the bare-command regex with `^\/(\w[\w-]*)(?:\s+(.*))?$` so `/grill <goalId>` and `/require-alignment <goalId>` pass the argument to their action handlers while the existing slash menu still filters on the command-name prefix.

- [ ] **Step 4: Add focused React components**

Create local components in `src/ui/index.tsx` with these contracts:

```tsx
function GoalPicker({ goals, onSelect, onCancel }: { goals: GoalOption[]; onSelect(goalId: string): void; onCancel(): void }): React.ReactNode;
function GrillQuestionForm({ batch, disabled, onSubmit }: { batch: GrillQuestionBatch; disabled: boolean; onSubmit(answers: GrillAnswer[]): void }): React.ReactNode;
function GrillBriefCard({ brief, record, onLock }: { brief: GrillBrief; record: GoalBriefRecord | null; onLock(): void }): React.ReactNode;
```

Render all batch questions in one `<form>`. Accept all recommendations updates local state only. Submit calls `sendMessage` once with `JSON.stringify(buildGrillAnswers(...), null, 2)`. Disable form controls and show `Waiting for the next layer...` until the worker returns. Brief lock uses a two-click confirmation state with user-facing copy containing no em dash.

- [ ] **Step 5: Render structured payloads from persisted messages**

In `MessageRow`, render recognized question batches and briefs from `msg.metadata.grillPayloads`. Keep the original message text visible when no valid payload exists. Prevent locking a brief with a mismatched goal ID. Show locked records read-only with `lockedBy` and formatted `lockedAt`.

- [ ] **Step 6: Add the mode controls**

Add Grill-Me and Require alignment buttons near the thread controls. Enabling Grill-Me opens the goal picker. Display a compact `Grill-Me · <goal title>` indicator for bound threads. Preserve all normal chat, streaming, stop, rename, delete, and mobile sidebar flows.

- [ ] **Step 7: Run typecheck and build**

Run: `npm run typecheck`

Run: `npm run build`

Expected: both exit 0 and produce `dist/worker.js` plus `dist/ui/index.js`.

- [ ] **Step 8: Commit the UI**

```powershell
git add src/ui/index.tsx src/types.ts src/grill-protocol.ts tests/grill-protocol.test.ts
git commit -m "feat: render Grill-Me batches and briefs"
```

### Task 8: Documentation, Changelog, and Acceptance Evidence

**Files:**
- Modify: `README.md`
- Create: `changelog/2026-06-18-grill-me-planning-mode.md`
- Create: `docs/grill-me-acceptance-checklist.md`

- [ ] **Step 1: Update README features, commands, and configuration**

Document Grill-Me behavior, goal binding, `/grill <goalId>`, `/require-alignment <goalId>`, custom prompt/action commands, planning-agent selection order, stable alignment label IDs, locked-brief persistence in goal descriptions, and the namespaced `paperclip-chat:check_brief_status` tool. Include the exact Section 7 agent rule and explain that the plugin does not enforce it.

- [ ] **Step 2: Add the changelog entry**

Record F1 through F8, the three verified assumptions, the goal-description persistence choice, new capabilities/configuration, and the known unpublished SDK packaging constraint.

- [ ] **Step 3: Fill the acceptance checklist with evidence**

Create a ten-row checklist matching Section 8. Each row records `Automated`, `Manual`, or `Blocked`, the test name or manual procedure, and the observed result. Do not mark UI behavior executed unless a running Paperclip instance was actually used.

- [ ] **Step 4: Check user-facing copy for em dashes**

Run: `rg -n "—" src README.md changelog/2026-06-18-grill-me-planning-mode.md docs/grill-me-acceptance-checklist.md`

Expected: no em dashes in newly added user-facing copy. Existing unrelated text may be left unchanged only if identified in the checklist.

- [ ] **Step 5: Commit documentation**

```powershell
git add README.md changelog/2026-06-18-grill-me-planning-mode.md docs/grill-me-acceptance-checklist.md
git commit -m "docs: document Grill-Me planning mode"
```

### Task 9: Final Verification and Draft PR

**Files:**
- Verify all modified files

- [ ] **Step 1: Confirm the current Paperclip SDK source installation**

Because npm does not publish `@paperclipai/plugin-sdk@1.0.0`, confirm the packed shared and SDK tarballs from Task 1 remain installed without changing `package.json`. Record the exact Paperclip checkout commit and bootstrap commands in the acceptance checklist.

- [ ] **Step 2: Run the full verification suite**

Run:

```powershell
npm test
npm run typecheck
npm run build
git diff --check upstream/main...HEAD
```

Expected: all tests pass, typecheck exits 0, build exits 0, both required bundles exist, and diff check reports no whitespace errors.

- [ ] **Step 3: Re-read the source spec and audit F1 through F8**

For each feature and each Section 8 acceptance criterion, point to its implementation, automated test, or explicit manual test status. Correct any gap using a new failing test before production changes.

- [ ] **Step 4: Review final scope**

Run `git status -sb`, `git diff --stat upstream/main...HEAD`, and `git log --oneline upstream/main..HEAD`. Confirm only Grill-Me feature, tests, docs, and build-support changes are present.

- [ ] **Step 5: Push and open the draft PR**

Push `codex/grill-me-planning` to the fork and open a draft PR against `webprismdevin/paperclip-plugin-chat:main`. The PR body must include the VERIFY report, goal-description persistence path, agent-rule wiring, build output, and acceptance checklist summary.
