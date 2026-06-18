# Grill-Me planning mode

Added the goal-bound Grill-Me planning workflow across F1 through F8:

- F1: dependency-layer interviews with strict fenced `grill_questions`, `grill_answers`, and `grill_brief` payloads.
- F2: batch forms, visible recommendations, explicit Accept All filling, explicit submission, brief review, and lock confirmation.
- F3: pending and locked goal state with durable, ordered brief persistence.
- F4: the runtime-namespaced `paperclip-chat:check_brief_status` fan-out signal.
- F5: UI, `/grill <goalId>`, `/require-alignment <goalId>`, and stable issue-label entry paths.
- F6: configurable planning-agent selection with deterministic fallbacks.
- F7: configurable prompt and allow-listed action slash commands.
- F8: durable per-channel activity and plugin-event delivery for pending alignment, awaiting human input, and locked briefs. Repeats are suppressed in normal operation, but delivery is at-least-once. A successful channel may be duplicated on retry if its checkpoint write fails, preferring retry over silent loss.

VERIFY confirmed against the Paperclip implementation that cross-agent tools are exposed when manifest-declared and registered with `ctx.tools.register`, and default to all agents; `goals.update` accepts the goal description; and session events retain raw assistant stdout text. Brief locking therefore appends or replaces the marked `## Locked brief` section in the goal description and keeps authoritative structured state in company-scoped plugin state. No issue-comment fallback is used.

The plugin signal is not enforcement. Operators must wire the documented status-check rule into every agent and sub-agent that can decompose or delegate a required-alignment goal.

Verification at documentation time on 2026-06-18: 191 tests passed across 6 files, `npm run typecheck` passed, and `npm run build` produced both worker and UI bundles. `@paperclipai/plugin-sdk@1.0.0` remains unpublished, so verification used locally packed `@paperclipai/shared` and SDK artifacts built from Paperclip monorepo source while the published dependency declaration remained unchanged.
