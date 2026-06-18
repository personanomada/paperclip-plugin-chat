# Grill-Me Planning Mode Design

**Date:** 2026-06-18

**Source of truth:** `paperclip-chat-grillme-spec.md`

## Objective

Extend the chat plugin with a goal-bound Grill-Me mode that interviews a human in dependency-layer batches, produces a reviewable brief, and locks that brief onto the goal before downstream agents fan out. The plugin provides the `check_brief_status` signal. Shared agent rules remain responsible for enforcing the gate.

## Verified SDK Capabilities

The implementation may rely on these verified behaviors from the current Paperclip SDK source:

- Tools declared in the manifest and registered with `ctx.tools.register` are exposed to all agents through the host tool dispatcher. Tool names are automatically namespaced by the plugin ID.
- `ctx.goals.update` accepts freeform goal descriptions. A locked brief can therefore be written onto the goal without the issue-comment fallback.
- Agent session events expose raw stdout chunks. The existing stream parser reconstructs assistant text from those chunks, so fenced Grill-Me payloads can be parsed from the persisted assistant message.

The standalone repository cannot currently install `@paperclipai/plugin-sdk@^1.0.0` from npm because that package is not published. Local verification will build against the SDK source in the Paperclip monorepo without changing the plugin's published dependency declaration.

## Goal Binding and Entry Points

Every Grill-Me thread is bound to exactly one goal through `ChatThread.goalId`. A thread enters Grill-Me mode through one of three paths:

1. The UI mode toggle opens a goal picker populated from `ctx.goals.list`.
2. `/grill <goalId>` binds the current or newly created thread to the supplied goal.
3. A configured alignment label ID on an issue maps through `issue.goalId` and marks that goal pending. Starting a Grill-Me thread for it still uses the goal picker or `/grill` entry point.

The UI also exposes a Require alignment action. It selects a goal and marks it pending without starting an interview.

## Architecture

The implementation adds small, dependency-free modules around the existing worker and UI rather than introducing a framework:

- `src/grill-protocol.ts` owns protocol types, fenced JSON extraction, strict runtime validation, and answer payload construction.
- `src/grill-state.ts` owns state keys and the `none | pending | locked` transition model.
- `src/brief.ts` formats briefs as Markdown and idempotently appends or replaces a `## Locked brief` section in a goal description.
- `src/agent-selection.ts` resolves the configured planning agent and fallback sequence.
- `src/worker.ts` continues to register host data handlers, actions, events, streams, and tools.
- `src/ui/index.tsx` continues to compose the page and adds focused Grill-Me form and brief components following the repository's current Tailwind utility convention.

Pure logic is separated so it can be tested without a running Paperclip host. Host integration is tested through the SDK test harness where practical.

## Grill Protocol and Prompt Injection

The fixed prompt from Section 6 of the source spec ships as a plugin constant. While a thread is in Grill-Me mode, the worker prepends it to every outgoing human message and includes the bound goal ID. Normal chat behavior remains unchanged.

The parser scans assistant text for fenced `json` blocks. It recognizes only valid `grill_questions` and `grill_brief` payloads:

- A valid question batch contains a positive integer layer, rationale, at least one uniquely identified question, a supported question kind, recommendations, and options where required.
- A valid brief contains the bound goal ID and all required brief fields.
- Invalid blocks and ordinary prose remain visible as normal assistant text. They do not leave Grill-Me mode.
- A brief whose `goal_id` differs from the thread's bound goal is shown as an error and cannot be locked.

Submitting a question form creates one `grill_answers` payload for the complete current layer and sends it into the same agent session. The UI blocks partial submission and shows a waiting state until another batch, prose response, error, or brief arrives.

## UI Behavior

Question batches render as one form:

- `single_choice` uses radio inputs.
- `multi_choice` uses checkboxes.
- `free_text` uses a textarea.
- Every recommendation is visible.
- Accept all recommendations fills every answer but never submits automatically.

A parsed brief renders as structured, reviewable content. Lock brief first changes to an explicit confirmation state. Confirmation calls the worker action. A locked brief becomes read-only and shows `lockedBy` and `lockedAt`.

The thread header shows its Grill-Me mode and bound goal. Users cannot silently retarget a Grill-Me thread to another goal after interview content exists.

## Persistence and Lock Ordering

Per-goal records are stored in company-scoped plugin state and contain:

```ts
interface GoalBriefRecord {
  goalId: string;
  status: "pending" | "locked";
  brief: GrillBrief | null;
  lockedBy: string | null;
  lockedAt: string | null;
}
```

Missing records represent `none`. Requiring alignment writes `pending`, logs activity, and emits `alignment.pending`.

Locking follows this strict order:

1. Read the goal and validate that the brief belongs to it.
2. Preserve the existing description and append or replace the generated `## Locked brief` section.
3. Persist the updated description through `ctx.goals.update`.
4. Write the plugin state record as `locked` with the brief, actor user ID, and timestamp.
5. Emit `brief.locked` and write an activity log entry.

If goal persistence fails, state remains pending and the UI presents a retryable error. `check_brief_status` cannot return locked before step 4 succeeds.

## Fan-Out Signal

The manifest declares `check_brief_status` and the `agent.tools.register` capability. The worker registers its handler with this input:

```json
{ "goalId": "<uuid>" }
```

The result contains `status` and `lockedAt`. Missing state returns `none`; required but unlocked state returns `pending`; only a completed lock returns `locked`.

The tool is a signal, not enforcement. Operators must add the rule from Section 7 of the source spec to every agent and sub-agent that can decompose or delegate goals.

## Trigger and Configuration Model

The instance config adds:

- `planningAgentId`: optional exact agent ID.
- `planningAgentRole`: optional role used when no explicit ID matches.
- `alignmentLabelId`: optional stable label ID.
- `customCommands`: an array of `{ name, description, type, value }` records.

Planning agent selection is:

1. A compatible agent matching `planningAgentId`.
2. A compatible agent matching `planningAgentRole`.
3. A compatible agent named `Chat Assistant`.
4. A compatible agent with role `general`.
5. The first compatible agent.

Compatibility means the agent uses the thread's selected adapter and is not terminated. Invalid configured values fall through rather than making chat unusable.

Custom prompt commands send their value as a message. Custom action commands may invoke only a fixed map of existing plugin action handlers, initially `grill` and `require_alignment`. Unknown actions return a visible error. This is intentionally not a general skills or dynamic code registry.

The worker subscribes to `issue.updated` when an alignment label is configured. It fetches the issue, confirms the configured ID is present, and marks `issue.goalId` pending when available. Repeated matching events are idempotent.

## Notifications

The plugin writes an activity entry and emits a plugin event when:

- a goal first becomes pending: `alignment.pending`;
- a valid question batch is persisted and awaiting human input: `grill.awaiting_human`;
- a brief is locked: `brief.locked`.

Repeated renders or stream chunks do not emit duplicate notifications. Notification state is keyed by thread and question layer where needed.

## Error Handling

- Invalid protocol payloads remain readable chat text and include no privileged action.
- Goal mismatches prevent locking.
- Missing goals, agents, labels, or config values produce explicit user-visible errors.
- Duplicate question IDs, unsupported kinds, missing options, and incomplete answers block submission.
- State transitions are idempotent. Requiring alignment on a locked goal does not silently unlock it.
- Custom action commands are allow-listed.
- Existing normal chat, streaming, stop, rename, and delete behavior remains intact.

## Testing and Acceptance

Tests follow red-green-refactor and cover:

- fenced payload parsing, validation failures, prose fallback, and multiple stream chunks;
- complete batched answer construction and recommendation filling;
- exact Grill-Me prompt injection only for Grill-Me threads;
- goal binding and pending/locked state transitions;
- idempotent brief-section replacement and existing-description preservation;
- lock ordering and failure behavior;
- correct tool status by goal ID;
- planning-agent selection and every fallback;
- prompt and action custom commands;
- label-triggered pending status;
- activity/event deduplication.

The final validation runs the complete test command, `npm run typecheck`, and `npm run build`, then checks each acceptance criterion in Section 8 of the source spec. UI-only behaviors that cannot be automated without a running Paperclip instance are documented as manual checks rather than claimed as executed.

## Out of Scope

The implementation does not add direct LLM access, agent creation, model controls, automatic alignment classification, gate enforcement inside other agents, a skills registry, new design-system dependencies, or deep links.
