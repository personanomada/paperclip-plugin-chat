# @paperclipai/plugin-chat

Multi-adapter AI chat plugin for Paperclip. Provides a conversational interface to Paperclip agents with thread management, slash commands, and real-time streaming.

## How It Works

The plugin creates a chat UI inside the Paperclip plugin page slot. When a user sends a message, the plugin:

1. Creates a thread (persisted in plugin state)
2. Finds a compatible agent via `ctx.agents.list()` using the configured planning-agent selection order
3. Creates or resumes an agent session via `ctx.agents.sessions`
4. Streams the agent's response back to the UI

All LLM access goes through Paperclip's agent session system. The plugin does not talk to models directly — it talks to agents that talk to models. See [Plugin vs Core Analysis](docs/plugin-vs-core-chat.md) for the implications of this architecture.

## Prerequisites

- A running Paperclip instance
- At least one agent with `adapterType: "claude_local"` (or another supported adapter)
- The plugin installed and enabled in **Settings > Plugins**

## Build

```bash
npm run build
```

Produces `dist/worker.js` (server-side) and `dist/ui/index.js` (browser bundle).

`@paperclipai/plugin-sdk@1.0.0` is still unpublished, so a clean install from npm cannot currently resolve this repository's declared SDK dependency. Local verification used Paperclip source revision `d47b4da655d5769abd5d34fdbdd088716797a7f2` from 2026-06-18 UTC, "Auto-build bundled plugins on install #8254". Use that pinned monorepo revision without committing local paths or a generated lockfile:

```bash
# In a Paperclip monorepo checkout
git checkout d47b4da655d5769abd5d34fdbdd088716797a7f2
pnpm install --frozen-lockfile
pnpm --filter @paperclipai/plugin-sdk build
pnpm --filter @paperclipai/shared pack --pack-destination <pack-directory>
pnpm --filter @paperclipai/plugin-sdk pack --pack-destination <pack-directory>

# In this plugin checkout
npm install --no-save --package-lock=false <pack-directory>/paperclipai-shared-*.tgz <pack-directory>/paperclipai-plugin-sdk-*.tgz
npm run build
```

The standard build output remains `dist/worker.js` and `dist/ui/index.js`. Replace the tarball globs with the filenames produced by `pnpm pack` if your shell does not expand them. The Paperclip integration claims below were source-inspected at this revision, not smoke-tested in a deployed Paperclip host.

### Docker deployment

```bash
docker cp dist/ui/index.js paperclip-plugin-chat-server-1:/app/packages/plugins/plugin-chat/dist/ui/index.js
```

Hard refresh the browser after deploying — the server caches bundles with ETags.

## Features

### Chat UI
- Welcome screen with quick action chips (check issues, review goals, plan work, agent status)
- Threaded conversations with sidebar navigation
- Rich markdown rendering (tables, code blocks, lists, links, blockquotes)
- Collapsible tool usage display ("Used 3 tools Bash x3")
- Auto-generated thread titles from first message
- Inline thread rename (double-click) and delete (with confirmation)

### Grill-Me Planning

- The fixed planning prompt directs agents to ask independent questions in dependency-layer batches, defer dependent questions, show reasoned pushback, and concede only after an explicit human overrule. Automated tests verify the prompt and protocol; real-agent behavior still needs a deployed smoke test.
- Every question shows the agent's recommendation; **Accept all recommendations** fills the batch but never submits it
- One explicit submit sends one complete `grill_answers` payload for the current layer
- The resulting `grill_brief` is reviewable before an explicit confirmation locks it to the goal
- Locked briefs become read-only and display `lockedBy` and `lockedAt`
- Thread headers show the bound goal, and pending or awaiting-human states produce activity and plugin-event signals
- Alignment can be required from the UI, a slash command, or a configured issue label trigger
- Notifications cover `alignment.pending`, `grill.awaiting_human`, and `brief.locked` using durable per-channel delivery checkpoints. Repeats are suppressed in normal operation, but delivery is at-least-once: if a channel succeeds and its checkpoint write fails, a later retry may duplicate that channel. This favors retry over silent loss.

### Slash Commands
Type `/` in the input to access built-in commands:

| Command | Action |
|---------|--------|
| `/tasks` | List active tasks |
| `/dashboard` | Workspace dashboard |
| `/agents` | Agent status overview |
| `/create` | Create a new task |
| `/projects` | List projects |
| `/costs` | Cost breakdown |
| `/activity` | Recent activity |
| `/blocked` | Blocked tasks |
| `/plan` | Plan and break down work |
| `/handoff` | Hand off work to an agent |
| `/grill <goalId>` | Bind the current or a new thread to a goal and start Grill-Me mode |
| `/require-alignment <goalId>` | Mark a goal as requiring an aligned brief without starting an interview |

Configured custom commands are merged into this menu. A `prompt` command sends its configured `value` as a chat message. An `action` command may invoke only the allow-listed `grill` or `require_alignment` action; arbitrary code and unknown actions are not accepted.

### Streaming
The plugin supports real-time streaming via SSE (`ctx.streams`). During agent execution, users see live text output with a blinking cursor, tool activity indicators, and a stop button.

## Configuration

Navigate to **Settings > Plugins > Chat** (gear icon):

| Setting | Description |
|---------|-------------|
| Default Adapter | Adapter type for new threads (`claude_local`, `codex_local`, `opencode_local`) |
| System Prompt Override | Custom text appended to chat sessions |
| `planningAgentId` | Exact planning agent ID to prefer when it is compatible |
| `planningAgentRole` | Planning agent role to prefer when no compatible explicit ID matches |
| `alignmentLabelId` | Stable issue label ID that marks the issue's goal pending when the label is present |
| `customCommands` | Array of `{ name, description, type, value }`, where `type` is `prompt` or `action` |

Planning-agent selection considers only non-terminated agents compatible with the thread adapter. The fallback order is: explicit `planningAgentId`, explicit `planningAgentRole`, an agent named `Chat Assistant`, an agent with role `general`, then the first compatible agent.

## Brief Persistence and Fan-Out Signal

Locking preserves the existing goal description and appends or replaces the plugin-owned `## Locked brief` section delimited by `<!-- paperclip-chat:locked-brief:start -->` and `<!-- paperclip-chat:locked-brief:end -->`. The authoritative structured record is stored in company-scoped plugin state. A locked record includes the brief, `lockedBy`, and `lockedAt`. There is no issue-comment fallback.

The runtime tool name is `paperclip-chat:check_brief_status`. It accepts:

```json
{ "goalId": "<goal-id>" }
```

It returns `data.status` as `none`, `pending`, or `locked`, plus `data.lockedAt` as an ISO timestamp only for a locked brief. The response also includes the same data serialized in `content`. The tool is a coordination signal only. The plugin does not prevent another agent from decomposing or delegating a goal.

At the pinned Paperclip revision, source inspection shows that a manifest-declared tool registered through `ctx.tools.register` is host-namespaced and exposed through the agent tool dispatcher. Cross-agent availability has not been smoke-tested in a deployed host. The inspected source was:

- `doc/plugins/PLUGIN_SPEC.md`, section 11.3 for tool availability
- `server/src/services/plugin-tool-dispatcher.ts`
- `packages/plugins/sdk/src/types.ts`, specifically `PluginToolsClient`, `PluginGoalsClient`, and `AgentSessionEvent`
- `packages/plugins/sdk/src/worker-rpc-host.ts`
- `server/src/services/agent-instructions.ts`
- `server/src/routes/agents.ts`

### Required Agent Rule

Paperclip stores managed instruction bundles per agent, with `AGENTS.md` as the default entry file. Add the gate to every existing agent that can decompose or delegate, every sub-agent template or bundle those agents can launch, and the organization's canonical agent templates or source so future agents inherit the same policy. Paperclip exposes no plugin API or global instruction inheritance that this plugin can use to install the rule. Operators may use their deployment's Agent Instructions editor or instructions-bundle API or CLI. There is no universal UI path.

The recommended general rule checks every goal before decomposition or delegation:

> Before decomposing or delegating any goal, call `paperclip-chat:check_brief_status` with that goal's ID. If status is `none`, the goal is not marked and work may proceed. If status is `pending`, stop. If status is `locked`, re-read the current goal description, treat the content between `<!-- paperclip-chat:locked-brief:start -->` and `<!-- paperclip-chat:locked-brief:end -->` as the planning contract, and only then proceed.

This produces explicit behavior for every result:

- `none`: not marked for alignment, so the general rule may proceed
- `pending`: stop and complete or await alignment
- `locked`: re-read the current goal description and use the content between `<!-- paperclip-chat:locked-brief:start -->` and `<!-- paperclip-chat:locked-brief:end -->` as the planning contract before proceeding

For organizations that invoke the check only for labeled or otherwise marked goals, keep the original Section 7 compatibility rule exactly:

> Before decomposing or delegating a goal that requires alignment, call `paperclip-chat:check_brief_status` with that goal's ID. Stop unless the returned status is `locked`.

Under that marked-goal rule, both `none` and `pending` must stop. For `locked`, re-read the current goal description and use the content between the locked-brief markers as the contract before proceeding. Do not rely on stale goal context. The status tool returns only `status` and `lockedAt`; it does not return the brief. An optional central rule can also require agents to push back on unsound plans and concede only when the human explicitly overrules them. That behavior belongs in shared agent instructions and is outside this plugin. The plugin supplies the interview prompt and status signal, but it cannot enforce either rule in downstream agents.

After wiring, inspect each affected agent's resolved instructions bundle and confirm the rule is present. Then run one smoke goal through all three statuses: confirm the chosen policy's behavior for `none`, mark it pending and confirm delegation stops, lock the brief, refresh the goal, and confirm delegation uses the current marker-delimited brief. These deployed checks have not been run for this release.

## Plugin Capabilities

| Capability | Purpose |
|-----------|---------|
| `ui.page.register` | Full chat page at `/:prefix/plugins/:pluginId` |
| `ui.sidebar.register` | Sidebar entry point |
| `agent.sessions.*` | Create and message agent sessions |
| `agents.read` | Discover available agents/adapters |
| `plugin.state.*` | Thread and message persistence |
| `activity.log.write` | Activity logging |
| `events.subscribe` | Listen for configured issue-label alignment triggers |
| `events.emit` | Emit alignment, awaiting-human, and locked-brief notifications |
| `goals.read` | List and validate bound goals |
| `goals.update` | Persist the marked locked-brief section in goal descriptions |
| `issues.read` | Resolve an updated issue's goal and stable label IDs |
| `agent.tools.register` | Register the cross-agent brief-status signal |

## Architecture

```
Browser                          Server
-------                          ------
ChatPage (React)
  |
  |-- usePluginData("threads")    --> Worker: getData("threads")
  |-- usePluginData("messages")   --> Worker: getData("messages")
  |-- usePluginAction("sendMessage") --> Worker: sendMessage action
  |                                      |
  |                                      |--> ctx.agents.sessions.create()
  |                                      |--> ctx.agents.sessions.sendMessage()
  |                                      |      |
  |                                      |      +--> Agent adapter --> CLI process
  |                                      |      |
  |                                      |      +--> onEvent callbacks
  |                                      |
  |                                      |--> ctx.streams.emit() (SSE)
  |
  |-- usePluginStream("chat:threadId") <-- SSE events (text, thinking, tool, done)
```

## Known Limitations

- **No direct LLM access** — requires a pre-configured agent; can't create agents or select models
- **Agent sessions are task-oriented** — no way to distinguish "answer this question" from "execute this task"
- **No design system** — UI is built with inline styles and CSS variable fallbacks
- **No deep linking** — thread state is lost on page refresh
- **No toast/dialog** — errors go to console only
- **Host page chrome** — breadcrumbs and back button can't be hidden

For the full analysis, see [Plugin vs Core: Chat Feature Analysis](docs/plugin-vs-core-chat.md).

## Testing

See the [Testing Guide](docs/plugin-chat-testing-guide.md) for setup instructions, a full test checklist, and troubleshooting steps.

## Related Docs

| Document | Description |
|----------|-------------|
| [Plugin vs Core Analysis](docs/plugin-vs-core-chat.md) | Why chat as a plugin has fundamental limitations |
| [Testing Guide](docs/plugin-chat-testing-guide.md) | Test checklist and setup for testers |
| [Core Integration Spec](docs/chat-core-integration.md) | Recommendation for building chat as a core page |
| [Streaming Implementation](docs/plugin-chat-streaming-implementation.md) | SSE streaming architecture notes |
| [Stream Bus Gap](docs/stream-bus-wiring-gap.md) | Stream bus wiring analysis |
| [Grill-Me Design](docs/superpowers/specs/2026-06-18-grill-me-design.md) | Planning-mode architecture and operational boundary |
| [Grill-Me Acceptance Checklist](docs/grill-me-acceptance-checklist.md) | Automated evidence and unexecuted manual checks |
