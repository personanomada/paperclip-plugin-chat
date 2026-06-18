import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import type { AgentSessionEvent, PluginContext } from "@paperclipai/plugin-sdk";
import type {
  ChatThread,
  ChatMessage,
  ChatStreamEvent,
  ChatAdapterInfo,
  GoalOption,
  PluginChatConfig,
} from "./types.js";
import { parseGrillPayloads, prependGrillPrompt, validateGrillBrief } from "./grill-protocol.js";
import { briefStateKey, briefStatus, createLockedRecord, createPendingRecord, type GoalBriefRecord } from "./grill-state.js";
import { upsertLockedBriefSection } from "./brief.js";
import manifest from "./manifest.js";
import { selectPlanningAgent } from "./agent-selection.js";
import { mergeCommands, normalizeCommandName, resolveCommand, type CustomSlashCommand } from "./commands.js";

const PLUGIN_NAME = "paperclip-chat";
const keyedSerialTails = new Map<string, Promise<void>>();

interface ActiveRunControl {
  token: symbol;
  cancelled: boolean;
  stopped: boolean;
  acceptingEvents: boolean;
  rejectRun: ((error: Error) => void) | null;
  completion: Promise<void>;
  resolveCompletion: () => void;
  closingSessions: Map<string, Promise<void>>;
}

const activeRuns = new Map<string, ActiveRunControl>();

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function activeRunKey(companyId: string, threadId: string) {
  return `${companyId}:${threadId}`;
}

function threadMutationKey(companyId: string, threadId: string) {
  return `thread-mutation:${companyId}:${threadId}`;
}

function createRunControl(): ActiveRunControl {
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => { resolveCompletion = resolve; });
  return {
    token: Symbol("chat-run"), cancelled: false, stopped: false, acceptingEvents: true, rejectRun: null,
    completion, resolveCompletion, closingSessions: new Map<string, Promise<void>>(),
  };
}

function cancelRun(control: ActiveRunControl) {
  control.stopped = true;
  if (control.cancelled) return;
  control.cancelled = true;
  control.acceptingEvents = false;
  control.rejectRun?.(new Error("Chat response cancelled"));
}

function isCurrentRun(runKey: string, control: ActiveRunControl) {
  return activeRuns.get(runKey)?.token === control.token && !control.cancelled && control.acceptingEvents;
}

async function closeSessionOnce(
  ctx: PluginContext,
  control: ActiveRunControl,
  sessionId: string,
  companyId: string,
) {
  let closing = control.closingSessions.get(sessionId);
  if (!closing) {
    closing = Promise.resolve().then(() => ctx.agents.sessions.close(sessionId, companyId));
    control.closingSessions.set(sessionId, closing);
  }
  try {
    await closing;
  } finally {
    if (control.closingSessions.get(sessionId) === closing) {
      control.closingSessions.delete(sessionId);
    }
  }
}

async function serializeByKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = keyedSerialTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  keyedSerialTails.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (keyedSerialTails.get(key) === tail) keyedSerialTails.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Claude stream-json parser
// ---------------------------------------------------------------------------

/**
 * Buffers raw stdout chunks and emits parsed ChatStreamEvents for each
 * complete JSON line from Claude CLI's `--output-format stream-json`.
 */
function createStreamJsonParser(emit: (event: ChatStreamEvent) => void) {
  let buffer = "";
  return {
    push(chunk: string) {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      // Keep the last (possibly incomplete) line in the buffer
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          const type = obj.type as string | undefined;

          // ── Claude CLI stream-json format ──────────────────────────
          // The CLI emits: system (init), assistant (full message),
          // user (tool_result), and result (final summary).
          if (type === "assistant") {
            const message = obj.message as Record<string, unknown> | undefined;
            const content = Array.isArray(message?.content) ? message!.content : [];
            for (const blockRaw of content) {
              if (typeof blockRaw !== "object" || blockRaw === null || Array.isArray(blockRaw)) continue;
              const block = blockRaw as Record<string, unknown>;
              const blockType = block.type as string | undefined;
              if (blockType === "text" && typeof block.text === "string") {
                emit({ type: "text", text: block.text });
              } else if (blockType === "thinking" && typeof block.thinking === "string") {
                emit({ type: "thinking", text: block.thinking });
              } else if (blockType === "tool_use") {
                emit({
                  type: "tool_use",
                  name: (block.name as string) ?? "tool",
                  input: block.input,
                });
              }
            }
          } else if (type === "user") {
            // Tool results come back as user messages with tool_result blocks
            const message = obj.message as Record<string, unknown> | undefined;
            const content = Array.isArray(message?.content) ? message!.content : [];
            for (const blockRaw of content) {
              if (typeof blockRaw !== "object" || blockRaw === null || Array.isArray(blockRaw)) continue;
              const block = blockRaw as Record<string, unknown>;
              if ((block.type as string) === "tool_result") {
                let resultContent = "";
                if (typeof block.content === "string") {
                  resultContent = block.content;
                } else if (Array.isArray(block.content)) {
                  resultContent = block.content
                    .map((p: unknown) => {
                      if (typeof p === "string") return p;
                      if (typeof p === "object" && p !== null && (p as Record<string, unknown>).type === "text") {
                        return (p as Record<string, unknown>).text as string;
                      }
                      return "";
                    })
                    .filter(Boolean)
                    .join("\n");
                }
                emit({
                  type: "tool_result",
                  content: resultContent,
                  isError: block.is_error === true,
                });
              }
            }
          } else if (type === "system" && obj.subtype === "init") {
            if (typeof obj.session_id === "string") {
              emit({ type: "session_init", sessionId: obj.session_id });
            }
          } else if (type === "result") {
            const usage = obj.usage as Record<string, unknown> | undefined;
            emit({
              type: "result",
              usage: usage ? {
                input_tokens: (usage.input_tokens as number) ?? 0,
                output_tokens: (usage.output_tokens as number) ?? 0,
              } : undefined,
              costUsd: typeof obj.total_cost_usd === "number" ? obj.total_cost_usd
                : typeof obj.cost_usd === "number" ? obj.cost_usd
                : undefined,
            });
          }

          // ── Anthropic API streaming format (fallback) ──────────────
          // In case the adapter emits raw API events instead of CLI format.
          if (type === "content_block_delta") {
            const delta = obj.delta as Record<string, unknown> | undefined;
            if (delta?.type === "text_delta" && typeof delta.text === "string") {
              emit({ type: "text", text: delta.text });
            }
            if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
              emit({ type: "thinking", text: delta.thinking });
            }
          }
        } catch {
          // Not valid JSON — skip
        }
      }
    },
    /** Flush any remaining buffer content */
    flush() {
      if (buffer.trim()) {
        this.push("\n");
      }
    },
  };
}

// ---------------------------------------------------------------------------
// State key helpers — all chat data lives in plugin.state
// ---------------------------------------------------------------------------

function threadListKey(companyId: string) {
  return `threads:${companyId}`;
}

function threadKey(threadId: string) {
  return `thread:${threadId}`;
}

function messagesKey(threadId: string) {
  return `messages:${threadId}`;
}

function awaitingHumanKey(threadId: string, layer: number) {
  return `grill-awaiting-human:${threadId}:${layer}`;
}

function pendingDeliveryKey(goalId: string) {
  return `alignment-pending-delivery:${goalId}`;
}

function lockedDeliveryKey(goalId: string) {
  return `brief-locked-delivery:${goalId}`;
}

interface DeliveryState {
  activityDelivered: boolean;
  eventDelivered: boolean;
  threadId?: string;
  source?: "label";
  issueId?: string;
}

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------

async function getThread(ctx: PluginContext, threadId: string): Promise<ChatThread | null> {
  const raw = await ctx.state.get({
    scopeKind: "instance",
    scopeId: "global",
    stateKey: threadKey(threadId),
  });
  if (!raw) return null;
  const thread = raw as ChatThread;
  return {
    ...thread,
    mode: thread.mode === "grill" ? "grill" : "chat",
    goalId: thread.mode === "grill" && typeof thread.goalId === "string" ? thread.goalId : null,
  };
}

async function saveThread(ctx: PluginContext, thread: ChatThread): Promise<void> {
  await ctx.state.set({
    scopeKind: "instance",
    scopeId: "global",
    stateKey: threadKey(thread.id),
  }, thread as unknown);
}

async function getThreadList(ctx: PluginContext, companyId: string): Promise<string[]> {
  const raw = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    stateKey: threadListKey(companyId),
  });
  return (raw as string[]) ?? [];
}

async function saveThreadList(ctx: PluginContext, companyId: string, ids: string[]): Promise<void> {
  await ctx.state.set({
    scopeKind: "company",
    scopeId: companyId,
    stateKey: threadListKey(companyId),
  }, ids as unknown);
}

async function getMessages(ctx: PluginContext, threadId: string): Promise<ChatMessage[]> {
  const raw = await ctx.state.get({
    scopeKind: "instance",
    scopeId: "global",
    stateKey: messagesKey(threadId),
  });
  return (raw as ChatMessage[]) ?? [];
}

async function saveMessages(ctx: PluginContext, threadId: string, msgs: ChatMessage[]): Promise<void> {
  await ctx.state.set({
    scopeKind: "instance",
    scopeId: "global",
    stateKey: messagesKey(threadId),
  }, msgs as unknown);
}

async function getBriefRecord(ctx: PluginContext, companyId: string, goalId: string): Promise<GoalBriefRecord | null> {
  const raw = await ctx.state.get({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const expectedKeys = ["goalId", "status", "brief", "lockedBy", "lockedAt"];
  if (
    Object.keys(value).length !== expectedKeys.length ||
    !Object.keys(value).every((key) => expectedKeys.includes(key)) ||
    value.goalId !== goalId
  ) {
    return null;
  }
  if (
    value.status === "pending" && value.brief === null &&
    value.lockedBy === null && value.lockedAt === null
  ) {
    return value as unknown as GoalBriefRecord;
  }
  const brief = validateGrillBrief(value.brief);
  if (
    value.status !== "locked" || !brief || brief.goal_id !== goalId ||
    !isNonBlankString(value.lockedBy) || !isNonBlankString(value.lockedAt)
  ) {
    return null;
  }
  try {
    if (new Date(value.lockedAt).toISOString() !== value.lockedAt) return null;
  } catch {
    return null;
  }
  return value as unknown as GoalBriefRecord;
}

async function saveBriefRecord(ctx: PluginContext, companyId: string, record: GoalBriefRecord): Promise<void> {
  await ctx.state.set({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(record.goalId) }, record);
}

async function deliverLockedBriefNotifications(
  ctx: PluginContext,
  companyId: string,
  record: GoalBriefRecord,
): Promise<boolean> {
  const scope = {
    scopeKind: "company" as const,
    scopeId: companyId,
    stateKey: lockedDeliveryKey(record.goalId),
  };
  let state: DeliveryState;
  try {
    state = ((await ctx.state.get(scope)) as DeliveryState | null) ?? {
      activityDelivered: false,
      eventDelivered: false,
    };
  } catch (error) {
    ctx.logger.warn("Brief locked notification checkpoint read failed", {
      goalId: record.goalId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
  const payload = {
    goalId: record.goalId,
    lockedBy: record.lockedBy,
    lockedAt: record.lockedAt,
  };

  let eventDelivered = state.eventDelivered;
  let activityDelivered = state.activityDelivered;

  if (!eventDelivered) {
    try {
      await ctx.events.emit("brief.locked", companyId, payload);
      await ctx.state.set(scope, { activityDelivered, eventDelivered: true });
      eventDelivered = true;
    } catch (error) {
      ctx.logger.warn("Brief locked event notification failed", {
        goalId: record.goalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!activityDelivered) {
    try {
      await ctx.activity.log({
        companyId,
        message: "Planning brief locked",
        entityType: "goal",
        entityId: record.goalId,
        metadata: { event: "brief.locked", lockedBy: record.lockedBy, lockedAt: record.lockedAt },
      });
      await ctx.state.set(scope, { activityDelivered: true, eventDelivered });
      activityDelivered = true;
    } catch (error) {
      ctx.logger.warn("Brief locked activity notification failed", {
        goalId: record.goalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return !activityDelivered || !eventDelivered;
}

async function lockedBriefNotificationPending(
  ctx: PluginContext,
  companyId: string,
  record: GoalBriefRecord | null,
): Promise<boolean> {
  if (record?.status !== "locked") return false;
  try {
    const state = await ctx.state.get({
      scopeKind: "company",
      scopeId: companyId,
      stateKey: lockedDeliveryKey(record.goalId),
    }) as DeliveryState | null;
    return !state?.activityDelivered || !state?.eventDelivered;
  } catch (error) {
    ctx.logger.warn("Brief locked notification checkpoint read failed", {
      goalId: record.goalId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

function normalizePluginConfig(raw: Record<string, unknown>): PluginChatConfig {
  const stringValue = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const customCommands: CustomSlashCommand[] = [];
  if (Array.isArray(raw.customCommands)) {
    for (const candidate of raw.customCommands) {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
      const value = candidate as Record<string, unknown>;
      if (
        typeof value.name !== "string" || typeof value.description !== "string" ||
        (value.type !== "prompt" && value.type !== "action") || typeof value.value !== "string"
      ) continue;
      const command: CustomSlashCommand = {
        name: value.name, description: value.description, type: value.type, value: value.value,
      };
      try {
        resolveCommand(command);
        customCommands.push({ ...command, name: command.name.trim().toLowerCase() });
      } catch {
        // Invalid operator configuration is omitted from the UI/runtime surface.
      }
    }
  }
  return {
    planningAgentId: stringValue(raw.planningAgentId),
    planningAgentRole: stringValue(raw.planningAgentRole),
    alignmentLabelId: stringValue(raw.alignmentLabelId),
    customCommands,
  };
}

interface AlignmentSource {
  threadId?: string;
  source?: "label";
  issueId?: string;
}

async function requireAlignment(
  ctx: PluginContext,
  companyId: string,
  goalId: string,
  source: AlignmentSource = {},
): Promise<GoalBriefRecord & { notificationPending: boolean }> {
  return serializeByKey(`alignment:${companyId}:${goalId}`, async () => {
    const goal = await ctx.goals.get(goalId, companyId);
    if (!goal) throw new Error(`Goal not found: ${goalId}`);
    const existing = await getBriefRecord(ctx, companyId, goalId);
    const status = briefStatus(existing);
    if (status === "locked") return { ...existing!, notificationPending: false };
    const record = status === "none" ? createPendingRecord(goalId) : existing!;
    if (status === "none") await saveBriefRecord(ctx, companyId, record);
    const scope = { scopeKind: "company" as const, scopeId: companyId, stateKey: pendingDeliveryKey(goalId) };
    const state = ((await ctx.state.get(scope)) as DeliveryState | null) ?? {
      activityDelivered: false,
      eventDelivered: false,
      ...(source.threadId ? { threadId: source.threadId } : {}),
      ...(source.source ? { source: source.source } : {}),
      ...(source.issueId ? { issueId: source.issueId } : {}),
    };
    await ctx.state.set(scope, state);
    const notificationPayload = {
      goalId,
      ...(state.threadId ? { threadId: state.threadId } : {}),
      ...(state.source ? { source: state.source } : {}),
      ...(state.issueId ? { issueId: state.issueId } : {}),
    };
    const activityMetadata = {
      event: "alignment.pending",
      ...(state.threadId ? { threadId: state.threadId } : {}),
      ...(state.source ? { source: state.source } : {}),
      ...(state.issueId ? { issueId: state.issueId } : {}),
    };
    // The SDK offers no idempotency key or transaction spanning an external
    // notification and its checkpoint. If checkpointing fails after delivery,
    // retry intentionally provides at-least-once semantics rather than losing it.
    if (!state.activityDelivered) {
      try {
        await ctx.activity.log({
          companyId,
          message: "Alignment interview pending",
          entityType: "goal",
          entityId: goalId,
          metadata: activityMetadata,
        });
        state.activityDelivered = true;
        await ctx.state.set(scope, state);
      } catch (error) {
        ctx.logger.warn("Alignment pending activity notification failed", {
          goalId, ...(state.threadId ? { threadId: state.threadId } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!state.eventDelivered) {
      try {
        await ctx.events.emit("alignment.pending", companyId, notificationPayload);
        state.eventDelivered = true;
        await ctx.state.set(scope, state);
      } catch (error) {
        ctx.logger.warn("Alignment pending event notification failed", {
          goalId, ...(state.threadId ? { threadId: state.threadId } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { ...record, notificationPending: !state.activityDelivered || !state.eventDelivered };
  });
}

async function enableGrill(ctx: PluginContext, companyId: string, threadId: string, goalId: string): Promise<ChatThread> {
  return serializeByKey(threadMutationKey(companyId, threadId), async () => {
    const thread = await getThread(ctx, threadId);
    if (!thread || thread.companyId !== companyId) throw new Error(`Thread not found: ${threadId}`);
    const goal = await ctx.goals.get(goalId, companyId);
    if (!goal) throw new Error(`Goal not found: ${goalId}`);
    if (thread.mode === "grill" && thread.goalId === goalId) {
      await requireAlignment(ctx, companyId, goalId, { threadId });
      return thread;
    }
    if (thread.status === "running") throw new Error("Cannot change Grill-Me mode or goal while the thread is running");
    if ((await getMessages(ctx, threadId)).length > 0) {
      throw new Error("Cannot change Grill-Me mode or goal after a thread has messages");
    }
    thread.mode = "grill";
    thread.goalId = goalId;
    thread.updatedAt = new Date().toISOString();
    await saveThread(ctx, thread);
    await requireAlignment(ctx, companyId, goalId, { threadId });
    return thread;
  });
}

async function notifyAwaitingHuman(
  ctx: PluginContext,
  companyId: string,
  goalId: string,
  threadId: string,
  layer: number,
  questionCount: number,
): Promise<void> {
  const stateKey = awaitingHumanKey(threadId, layer);
  await serializeByKey(`awaiting:${companyId}:${stateKey}`, async () => {
    const scope = { scopeKind: "company" as const, scopeId: companyId, stateKey };
    const state = ((await ctx.state.get(scope)) as DeliveryState | null) ?? {
      activityDelivered: false,
      eventDelivered: false,
    };
    await ctx.state.set(scope, state);
    const payload = { goalId, threadId, layer, questionCount };
    if (!state.activityDelivered) {
      try {
        await ctx.activity.log({
          companyId,
          message: `Grill-Me layer ${layer} is awaiting human input`,
          entityType: "goal", entityId: goalId,
          metadata: { event: "grill.awaiting_human", threadId, layer, questionCount },
        });
        state.activityDelivered = true;
        await ctx.state.set(scope, state);
      } catch (error) {
        ctx.logger.warn("Grill-Me activity notification failed", {
          threadId, goalId, layer, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!state.eventDelivered) {
      try {
        await ctx.events.emit("grill.awaiting_human", companyId, payload);
        state.eventDelivered = true;
        await ctx.state.set(scope, state);
      } catch (error) {
        ctx.logger.warn("Grill-Me event notification failed", {
          threadId, goalId, layer, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
}

function generateId(): string {
  return crypto.randomUUID();
}

// ---------------------------------------------------------------------------
// Adapter type → human-readable label
// ---------------------------------------------------------------------------

const ADAPTER_LABELS: Record<string, string> = {
  claude_local: "Claude",
  openai: "OpenAI",
  codex: "Codex",
  opencode: "OpenCode",
};

function adapterTypeLabel(adapterType: string): string {
  return ADAPTER_LABELS[adapterType] ?? adapterType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info(`${PLUGIN_NAME} plugin setup`);

    // ── Data: list threads ──────────────────────────────────────────
    ctx.data.register("threads", async (params: Record<string, unknown>) => {
      const companyId = params.companyId as string;
      if (!companyId) return [];
      const ids = await getThreadList(ctx, companyId);
      const threads: ChatThread[] = [];
      for (const id of ids) {
        const thread = await getThread(ctx, id);
        if (thread) threads.push(thread);
      }
      // Sort by updatedAt descending
      threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return threads;
    });

    // ── Data: get messages for a thread ─────────────────────────────
    ctx.data.register("messages", async (params: Record<string, unknown>) => {
      const threadId = params.threadId as string;
      if (!threadId) return [];
      return getMessages(ctx, threadId);
    });

    ctx.data.register("goals", async (params: Record<string, unknown>) => {
      const companyId = typeof params.companyId === "string" ? params.companyId : "";
      if (!companyId) return [];
      const goals = await ctx.goals.list({ companyId, limit: 200 });
      return goals.map((goal): GoalOption => ({
        id: goal.id,
        title: goal.title,
        status: goal.status,
        ...(goal.description === null ? {} : { description: goal.description }),
      }));
    });

    ctx.data.register("pluginConfig", async () => normalizePluginConfig(await ctx.config.get()));

    ctx.data.register("briefStatus", async (params: Record<string, unknown>) => {
      const companyId = typeof params.companyId === "string" ? params.companyId : "";
      const goalId = typeof params.goalId === "string" ? params.goalId : "";
      if (!companyId || !goalId) return { record: null, notificationPending: false };
      const record = await getBriefRecord(ctx, companyId, goalId);
      return { record, notificationPending: await lockedBriefNotificationPending(ctx, companyId, record) };
    });

    const trustedCompanyId = (params: Record<string, unknown>, companyId: string | null | undefined) => {
      if (!isNonBlankString(companyId)) throw new Error("companyId is required from the authenticated company scope");
      if (params.companyId !== undefined && params.companyId !== companyId) {
        throw new Error("params companyId must match the authenticated company scope");
      }
      return companyId;
    };

    ctx.actions.register("requireAlignment", async (params: Record<string, unknown>, actionContext) => {
      const companyId = trustedCompanyId(params, actionContext.companyId);
      if (!isNonBlankString(params.goalId)) throw new Error("goalId is required");
      return requireAlignment(ctx, companyId, params.goalId.trim());
    });

    ctx.actions.register("enableGrill", async (params: Record<string, unknown>, actionContext) => {
      const companyId = trustedCompanyId(params, actionContext.companyId);
      if (!isNonBlankString(params.threadId)) throw new Error("threadId is required");
      if (!isNonBlankString(params.goalId)) throw new Error("goalId is required");
      return enableGrill(ctx, companyId, params.threadId.trim(), params.goalId.trim());
    });

    ctx.actions.register("executeCustomCommand", async (params: Record<string, unknown>, actionContext) => {
      const companyId = trustedCompanyId(params, actionContext.companyId);
      if (!isNonBlankString(params.name)) throw new Error("Command name is required");
      const name = normalizeCommandName(params.name);
      const config = normalizePluginConfig(await ctx.config.get());
      const command = mergeCommands([], config.customCommands).find((candidate) => candidate.name === name);
      if (!command) throw new Error(`Custom command not found: ${name}`);
      const resolved = resolveCommand(command);
      if (resolved.kind === "prompt") return resolved;
      if (resolved.action === "require_alignment") {
        if (!isNonBlankString(params.goalId)) throw new Error("goalId is required for require_alignment");
        return requireAlignment(ctx, companyId, params.goalId.trim());
      }
      if (!isNonBlankString(params.threadId)) throw new Error("threadId is required for grill");
      if (!isNonBlankString(params.goalId)) throw new Error("goalId is required for grill");
      return enableGrill(ctx, companyId, params.threadId.trim(), params.goalId.trim());
    });

    ctx.events.on("issue.updated", async (event) => {
      const companyId = event.companyId;
      const issueId = event.entityId;
      try {
        const config = normalizePluginConfig(await ctx.config.get());
        if (!config.alignmentLabelId || !isNonBlankString(companyId) || !isNonBlankString(issueId)) return;
        const issue = await ctx.issues.get(issueId, companyId);
        if (
          !issue || issue.companyId !== companyId ||
          !issue.labelIds?.includes(config.alignmentLabelId) || !isNonBlankString(issue.goalId)
        ) return;
        await requireAlignment(ctx, companyId, issue.goalId, { source: "label", issueId });
      } catch (error) {
        ctx.logger.warn("Alignment label trigger failed", {
          ...(isNonBlankString(companyId) ? { companyId } : {}),
          ...(isNonBlankString(issueId) ? { issueId } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    const briefStatusTool = manifest.tools?.find((tool) => tool.name === "check_brief_status");
    if (!briefStatusTool) throw new Error("check_brief_status manifest declaration is missing");
    ctx.tools.register("check_brief_status", briefStatusTool, async (params, runCtx) => {
      if (
        typeof params !== "object" || params === null || Array.isArray(params) ||
        Object.keys(params).length !== 1 ||
        !Object.prototype.hasOwnProperty.call(params, "goalId") ||
        !isNonBlankString((params as Record<string, unknown>).goalId)
      ) {
        return { error: "Invalid parameters: goalId must be a nonblank string and no other fields are allowed" };
      }
      const goalId = (params as { goalId: string }).goalId;
      const record = await getBriefRecord(ctx, runCtx.companyId, goalId);
      const data = {
        status: briefStatus(record),
        lockedAt: record?.status === "locked" ? record.lockedAt : null,
      };
      return { data, content: JSON.stringify(data) };
    });

    // ── Data: list available adapters ───────────────────────────────
    ctx.data.register("adapters", async (params: Record<string, unknown>) => {
      const companyId = params.companyId as string;
      if (!companyId) {
        return [
          { type: "claude_local", label: "Claude", available: true, models: [] },
        ] as ChatAdapterInfo[];
      }
      try {
        const agents = await ctx.agents.list({ companyId });

        // Deduplicate by adapterType — show distinct adapter types, not individual agents
        // Mark available if ANY agent of that type is not terminated
        const adapterMap = new Map<string, ChatAdapterInfo>();
        for (const a of agents) {
          const existing = adapterMap.get(a.adapterType);
          if (existing) {
            // If any agent of this type is available, mark the adapter available
            if (a.status !== "terminated") existing.available = true;
            continue;
          }
          adapterMap.set(a.adapterType, {
            type: a.adapterType,
            label: adapterTypeLabel(a.adapterType),
            available: a.status !== "terminated",
            models: [],
          });
        }
        const adapters = Array.from(adapterMap.values());
        return adapters.length > 0 ? adapters : [
          { type: "claude_local", label: "Claude", available: true, models: [] },
        ];
      } catch {
        return [
          { type: "claude_local", label: "Claude", available: true, models: [] },
        ] as ChatAdapterInfo[];
      }
    });

    ctx.actions.register("lockBrief", async (params: Record<string, unknown>, actionContext) => {
      const companyId = actionContext.companyId;
      const goalId = params.goalId;
      const brief = validateGrillBrief(params.brief);
      if (!isNonBlankString(companyId)) throw new Error("companyId is required");
      if (params.companyId !== undefined && params.companyId !== companyId) {
        throw new Error("params companyId must match the authenticated company scope");
      }
      if (!isNonBlankString(goalId)) throw new Error("goalId is required");
      if (!brief) throw new Error("A valid Grill brief is required");
      if (brief.goal_id !== goalId) throw new Error("Brief goal_id must match goalId");
      const actor = actionContext.actor;
      if (actor.type !== "user" || !isNonBlankString(actor.userId)) {
        throw new Error("An authenticated user is required to lock a brief");
      }
      const lockedBy = actor.userId;

      return serializeByKey(`brief-lock:${companyId}:${goalId}`, async () => {
        const existing = await getBriefRecord(ctx, companyId, goalId);
        if (existing?.status === "locked") {
          const notificationPending = await deliverLockedBriefNotifications(ctx, companyId, existing);
          return { ...existing, notificationPending };
        }

        const goal = await ctx.goals.get(goalId, companyId);
        if (!goal) throw new Error(`Goal not found: ${goalId}`);
        const description = upsertLockedBriefSection(goal.description, brief);
        await ctx.goals.update(goalId, { description }, companyId);
        const locked = createLockedRecord(
          goalId,
          brief,
          lockedBy,
          new Date().toISOString(),
        );
        await saveBriefRecord(ctx, companyId, locked);
        const notificationPending = await deliverLockedBriefNotifications(ctx, companyId, locked);
        return { ...locked, notificationPending };
      });
    });

    // ── Action: create thread ───────────────────────────────────────
    ctx.actions.register("createThread", async (params: Record<string, unknown>, actionContext) => {
      const companyId = trustedCompanyId(params, actionContext.companyId);
      const adapterType = (params.adapterType as string) ?? "claude_local";
      const model = (params.model as string) ?? "";
      const title = (params.title as string) ?? "New Chat";
      const mode = params.mode === "grill" ? "grill" : "chat";
      const requestedGoalId = typeof params.goalId === "string" ? params.goalId.trim() : "";
      let goalId: string | null = null;
      if (mode === "grill") {
        if (!requestedGoalId) throw new Error("goalId is required for grill threads");
        const goal = await ctx.goals.get(requestedGoalId, companyId);
        if (!goal) throw new Error(`Goal not found: ${requestedGoalId}`);
        goalId = requestedGoalId;
      }

      const thread: ChatThread = {
        id: generateId(),
        companyId,
        title,
        sessionId: null,
        adapterType,
        model,
        status: "idle",
        createdBy: actionContext.actor.type === "user" ? actionContext.actor.userId : null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        mode,
        goalId,
      };

      await saveThread(ctx, thread);
      const ids = await getThreadList(ctx, companyId);
      ids.unshift(thread.id);
      await saveThreadList(ctx, companyId, ids);

      if (mode === "grill" && goalId) {
        await requireAlignment(ctx, companyId, goalId, { threadId: thread.id });
      }

      return thread;
    });

    // ── Action: delete thread ───────────────────────────────────────
    ctx.actions.register("deleteThread", async (params: Record<string, unknown>) => {
      const threadId = params.threadId as string;
      const companyId = params.companyId as string;
      if (!threadId || !companyId) throw new Error("threadId and companyId required");

      // Remove from thread list
      const ids = await getThreadList(ctx, companyId);
      const filtered = ids.filter((id) => id !== threadId);
      await saveThreadList(ctx, companyId, filtered);

      // Delete thread and messages state
      await ctx.state.delete({
        scopeKind: "instance",
        scopeId: "global",
        stateKey: threadKey(threadId),
      });
      await ctx.state.delete({
        scopeKind: "instance",
        scopeId: "global",
        stateKey: messagesKey(threadId),
      });

      return { ok: true };
    });

    // ── Action: update thread title ─────────────────────────────────
    ctx.actions.register("updateThreadTitle", async (params: Record<string, unknown>) => {
      const threadId = params.threadId as string;
      const title = params.title as string;
      if (!threadId || !title) throw new Error("threadId and title required");

      const thread = await getThread(ctx, threadId);
      if (!thread) throw new Error("Thread not found");

      thread.title = title;
      thread.updatedAt = new Date().toISOString();
      await saveThread(ctx, thread);
      return thread;
    });

    // ── Action: send message (starts streaming) ─────────────────────
    ctx.actions.register("sendMessage", async (params: Record<string, unknown>) => {
      const threadId = params.threadId as string;
      const message = params.message as string;
      const companyId = params.companyId as string;
      if (!threadId || !message || !companyId) {
        throw new Error("threadId, message, and companyId required");
      }

      // This keyed lock serializes admission within one worker process. Keep it
      // short: atomically reload/check/mark and persist the accepted message,
      // but never hold it while the agent run is in flight.
      const runKey = activeRunKey(companyId, threadId);
      const admitted = await serializeByKey(threadMutationKey(companyId, threadId), async () => {
        const current = await getThread(ctx, threadId);
        if (!current || current.companyId !== companyId) throw new Error("Thread not found");
        if (current.status === "running") throw new Error("Thread is already running");

        const msgs = await getMessages(ctx, threadId);
        msgs.push({
          id: generateId(), threadId, role: "user", content: message, metadata: null,
          createdAt: new Date().toISOString(),
        });
        await saveMessages(ctx, threadId, msgs);
        current.status = "running";
        current.updatedAt = new Date().toISOString();
        if (current.title === "New Chat") {
          const shortTitle = message.length > 60
            ? message.slice(0, 57).replace(/\s+\S*$/, "") + "..."
            : message;
          current.title = shortTitle.split("\n")[0] ?? shortTitle;
        }
        const control = createRunControl();
        activeRuns.set(runKey, control);
        try {
          await saveThread(ctx, current);
        } catch (error) {
          if (activeRuns.get(runKey)?.token === control.token) activeRuns.delete(runKey);
          control.resolveCompletion();
          throw error;
        }
        return { thread: current, control };
      });
      const { thread, control } = admitted;

      const streamChannel = `chat:${threadId}`;
      let streamOpened = false;
      let terminalFailed = false;

      try {
      // Track whether this is the first message in the thread (new session)
      const isNewSession = !thread.sessionId;

      // Create or resume agent session
      let sessionId = thread.sessionId;
      if (!sessionId) {
        // Select a compatible planning agent using configured preferences and fallbacks.
        const agents = await ctx.agents.list({ companyId });
        const config = normalizePluginConfig(await ctx.config.get());
        const agent = selectPlanningAgent(agents, thread.adapterType, config);
        if (!agent) {
          throw new Error(`No agent found with adapter type "${thread.adapterType}". Available: ${agents.map((a) => `${a.name}(${a.adapterType})`).join(", ") || "none"}`);
        }
        const session = await ctx.agents.sessions.create(agent.id, companyId, {
          reason: "Chat plugin: new conversation",
        });
        sessionId = session.sessionId;
        thread.sessionId = sessionId;
        await saveThread(ctx, thread);
      }
      if (control.cancelled) throw new Error("Chat response cancelled");

      // Build agent context for the first message so the copilot knows about
      // available agents and can reference them for handoff.
      const agentMessage = thread.mode === "grill" && thread.goalId
        ? prependGrillPrompt(message, thread.goalId)
        : message;
      let enrichedMessage = agentMessage;
      if (isNewSession) {
        const allAgents = await ctx.agents.list({ companyId });
        const agentContext = allAgents.length > 0
          ? `[Available Agents]\n${allAgents.map(a => `- @${a.name} (Role: ${a.role ?? "general"}, Title: ${a.title ?? "N/A"}, Status: ${a.status ?? "unknown"})`).join("\n")}\n\n`
          : "";
        enrichedMessage = agentContext + agentMessage;
      }

      // Open SSE stream channel for this thread so the UI gets real-time events
      ctx.streams.open(streamChannel, companyId);
      streamOpened = true;

      // Collect response segments for persistence
      const segments: ChatMessage["metadata"] = { segments: [] };
      let fullResponse = "";

      // Emit title update if it changed
      if (thread.title !== "New Chat") {
        ctx.streams.emit(streamChannel, { type: "title_updated", title: thread.title });
      }

      // Send message and stream events.
      // ctx.agents.sessions.sendMessage returns immediately once the run is
      // queued — the onEvent callback fires asynchronously via JSON-RPC
      // notifications.  We must wait for the terminal event before saving.
      const RUN_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
      let runId: string | undefined;

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          control.cancelled = true;
          control.acceptingEvents = false;
          reject(new Error("Chat response timed out"));
        }, RUN_TIMEOUT_MS);
        control.rejectRun = (error) => {
          clearTimeout(timer);
          reject(error);
        };
        if (control.cancelled) {
          clearTimeout(timer);
          reject(new Error("Chat response cancelled"));
          return;
        }

        // Helper to process parsed stream events
        const handleParsedEvent = (chatEvent: ChatStreamEvent) => {
          if (!isCurrentRun(runKey, control)) return;
          // Accumulate for persistence
          if (chatEvent.type === "text" && chatEvent.text) {
            fullResponse += chatEvent.text;
            const last = segments.segments[segments.segments.length - 1];
            if (last && last.kind === "text") {
              last.content += chatEvent.text;
            } else {
              segments.segments.push({ kind: "text", content: chatEvent.text });
            }
          }
          if (chatEvent.type === "thinking" && chatEvent.text) {
            const last = segments.segments[segments.segments.length - 1];
            if (last && last.kind === "thinking") {
              last.content += chatEvent.text;
            } else {
              segments.segments.push({ kind: "thinking", content: chatEvent.text });
            }
          }
          if (chatEvent.type === "tool_use") {
            segments.segments.push({
              kind: "tool",
              name: chatEvent.name ?? "tool",
              input: chatEvent.input,
            });
          }
          if (chatEvent.type === "tool_result") {
            for (let i = segments.segments.length - 1; i >= 0; i--) {
              const seg = segments.segments[i];
              if (seg && seg.kind === "tool" && seg.result === undefined) {
                seg.result = chatEvent.content ?? "";
                seg.isError = chatEvent.isError ?? false;
                break;
              }
            }
          }
          if (chatEvent.type === "session_init" && chatEvent.sessionId) {
            thread.sessionId = chatEvent.sessionId;
          }

          // Terminal events: run completed or errored — resolve the wait
          if (chatEvent.type === "result" || chatEvent.type === "error") {
            clearTimeout(timer);
            resolve();
          }

          // Push event to UI via SSE stream in real-time
          ctx.streams.emit(streamChannel, chatEvent);
          if (chatEvent.type === "result" || chatEvent.type === "error") {
            control.acceptingEvents = false;
          }
        };

        // Parse raw stdout chunks (Claude stream-json format) into events
        const parser = createStreamJsonParser(handleParsedEvent);

        ctx.agents.sessions.sendMessage(sessionId, companyId, {
          prompt: enrichedMessage,
          reason: "Chat plugin: user message",
          onEvent: (event: AgentSessionEvent) => {
            if (!isCurrentRun(runKey, control)) return;
            // The host forwards raw stdout/stderr chunks as "chunk" events.
            // For stdout chunks, parse the Claude stream-json format.
            if (event.eventType === "chunk") {
              const stream = event.stream ?? (event.payload?.stream as string | undefined);
              if (stream === "stdout" && event.message) {
                parser.push(event.message);
              }
              // Ignore stderr chunks
              return;
            }

            // Terminal events from the host (run status changes)
            if (event.eventType === "done") {
              parser.flush();
              handleParsedEvent({
                type: "result",
                usage: event.payload?.usage as ChatStreamEvent["usage"],
                costUsd: event.payload?.costUsd as number | undefined,
              });
              return;
            }
            if (event.eventType === "error") {
              parser.flush();
              terminalFailed = true;
              handleParsedEvent({ type: "error", text: event.message ?? "Unknown error" });
              return;
            }
            if (event.eventType === "status" && event.payload?.sessionId) {
              handleParsedEvent({ type: "session_init", sessionId: event.payload.sessionId as string });
            }
          },
        }).then((result) => {
          if (activeRuns.get(runKey)?.token === control.token && !control.stopped) runId = result.runId;
        }).catch((err) => {
          control.acceptingEvents = false;
          clearTimeout(timer);
          reject(err);
        });
      });

      // Stream complete — save assistant message
      if (fullResponse || segments.segments.length > 0) {
        const awaitingNotifications: Array<{ layer: number; questionCount: number }> = [];
        if (thread.mode === "grill" && thread.goalId) {
          const payloads = parseGrillPayloads(fullResponse);
          if (payloads.length > 0) {
            segments.grillPayloads = payloads;
            for (const payload of payloads) {
              if (payload.type === "grill_questions") {
                awaitingNotifications.push({
                  layer: payload.layer,
                  questionCount: payload.questions.length,
                });
              }
            }
          }
        }
        const assistantMsg: ChatMessage = {
          id: generateId(),
          threadId,
          role: "assistant",
          content: fullResponse,
          metadata: segments,
          createdAt: new Date().toISOString(),
        };
        const updatedMsgs = await getMessages(ctx, threadId);
        updatedMsgs.push(assistantMsg);
        await saveMessages(ctx, threadId, updatedMsgs);

        if (thread.goalId) {
          for (const notification of awaitingNotifications) {
            try {
              await notifyAwaitingHuman(
                ctx, companyId, thread.goalId, threadId,
                notification.layer, notification.questionCount,
              );
            } catch (error) {
              ctx.logger.warn("Grill-Me notification failed after message persistence", {
                threadId,
                goalId: thread.goalId,
                layer: notification.layer,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      }

      // Mark thread idle
      thread.status = terminalFailed ? "error" : "idle";
      thread.updatedAt = new Date().toISOString();
      await saveThread(ctx, thread);

      // Signal stream completion and close the channel
      ctx.streams.emit(streamChannel, { type: "done" });

      ctx.logger.info(`Chat message completed`, { threadId, runId });

      return { ok: true, runId };
      } catch (error) {
        control.rejectRun = null;
        if (thread.sessionId) {
          try {
            await closeSessionOnce(ctx, control, thread.sessionId, companyId);
          } catch (closeError) {
            ctx.logger.warn("Failed to close chat session during cleanup", {
              threadId, sessionId: thread.sessionId,
              error: closeError instanceof Error ? closeError.message : String(closeError),
            });
          }
          thread.sessionId = null;
        }
        if (!control.stopped) {
          thread.status = "error";
          thread.updatedAt = new Date().toISOString();
          await saveThread(ctx, thread);
        }
        if (streamOpened && !control.stopped) {
          ctx.streams.emit(streamChannel, {
            type: "error",
            text: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      } finally {
        try {
          if (streamOpened) ctx.streams.close(streamChannel);
        } catch (closeError) {
          ctx.logger.warn("Failed to close chat stream", {
            threadId, streamChannel,
            error: closeError instanceof Error ? closeError.message : String(closeError),
          });
        } finally {
          control.acceptingEvents = false;
          control.rejectRun = null;
          if (activeRuns.get(runKey)?.token === control.token) activeRuns.delete(runKey);
          control.resolveCompletion();
        }
      }
    });

    // ── Action: stop a running response ─────────────────────────────
    ctx.actions.register("stopThread", async (params: Record<string, unknown>) => {
      const threadId = params.threadId as string;
      const companyId = params.companyId as string;
      if (!threadId || !companyId) throw new Error("threadId and companyId required");

      const admitted = await serializeByKey(threadMutationKey(companyId, threadId), async () => {
        const thread = await getThread(ctx, threadId);
        if (!thread || thread.companyId !== companyId) return null;
        const control = activeRuns.get(activeRunKey(companyId, threadId)) ?? null;
        if (control) cancelRun(control);
        return { thread, control };
      });
      if (!admitted || (!admitted.control && !admitted.thread.sessionId)) {
        return { ok: true, stopped: false };
      }

      const { thread, control } = admitted;
      let closeError: unknown;
      try {
        if (thread.sessionId) {
          if (control) await closeSessionOnce(ctx, control, thread.sessionId, companyId);
          else await ctx.agents.sessions.close(thread.sessionId, companyId);
        }
      } catch (error) {
        closeError = error;
      } finally {
        if (control) await control.completion;
      }

      const latest = await getThread(ctx, threadId);
      if (latest) {
        latest.status = closeError ? "error" : "idle";
        latest.sessionId = null; // Force a new generation and session on the next message.
        latest.updatedAt = new Date().toISOString();
        await saveThread(ctx, latest);
      }
      if (closeError) throw closeError;

      return { ok: true, stopped: true };
    });
  },

  async onHealth() {
    return { status: "ok", message: `${PLUGIN_NAME} ready` };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
