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

Dependency ordering and pushback are prompt-directed and protocol-tested. Their behavior with a real planning agent remains a deployed manual smoke check and was not run for this entry.

VERIFY was source-inspected at Paperclip revision `d47b4da655d5769abd5d34fdbdd088716797a7f2` from 2026-06-18 UTC, "Auto-build bundled plugins on install #8254". Inspection covered `doc/plugins/PLUGIN_SPEC.md` section 11.3, `server/src/services/plugin-tool-dispatcher.ts`, `packages/plugins/sdk/src/types.ts` (`PluginToolsClient`, `PluginGoalsClient`, and `AgentSessionEvent`), `packages/plugins/sdk/src/worker-rpc-host.ts`, `server/src/services/agent-instructions.ts`, and `server/src/routes/agents.ts`. The source shows that manifest-declared tools registered with `ctx.tools.register` are host-namespaced and exposed to agents by default; `goals.update` accepts the goal description; session events retain raw assistant stdout text; and Paperclip manages per-agent instruction bundles with `AGENTS.md` as the default entry file. These Paperclip integration assumptions were not smoke-tested in a deployed host. Brief locking appends or replaces the marked `## Locked brief` section in the goal description and keeps authoritative structured state in company-scoped plugin state. No issue-comment fallback is used.

The plugin signal is not enforcement. Paperclip stores per-agent managed instruction bundles with `AGENTS.md` as the default entry file, but Paperclip exposes no plugin API or global instruction inheritance that this plugin can use to update them. Operators must update existing agents, sub-agent templates or bundles, and canonical organization templates through their deployment's Agent Instructions editor or instructions-bundle API or CLI, then inspect resolved bundles and run a `none`/`pending`/`locked` smoke goal.

Verification at documentation time on 2026-06-18: 191 tests passed across 6 files, `npm run typecheck` passed, and `npm run build` produced both worker and UI bundles. `@paperclipai/plugin-sdk@1.0.0` remains unpublished, so verification used locally packed `@paperclipai/shared` and SDK artifacts built from the pinned Paperclip source revision while the published dependency declaration remained unchanged.
