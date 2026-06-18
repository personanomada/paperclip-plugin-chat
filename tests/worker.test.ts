import { beforeEach, describe, expect, it } from "vitest";
import type { Agent, Company, Goal, Issue } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";

import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { GRILL_PROMPT } from "../src/grill-protocol.js";
import { briefStateKey, createLockedRecord } from "../src/grill-state.js";
import type { BriefStatusView, ChatMessage, ChatThread, PluginChatConfig } from "../src/types.js";

const companyId = "company-1";
const goalId = "goal-1";
const now = new Date("2026-06-18T08:00:00.000Z");

function grillBrief(id = goalId) {
  return {
    type: "grill_brief" as const, goal_id: id, why: "Reduce risk", what: "Ship safely",
    constraints: ["No downtime"],
    decisions: [{ question: "Release?", decision: "Stage it", rationale: "Limits impact" }],
    open_questions: [], out_of_scope: ["Platform redesign"],
  };
}

function company(): Company {
  return {
    id: companyId, name: "Acme", description: null, status: "active",
    pauseReason: null, pausedAt: null, issuePrefix: "ACME", issueCounter: 1,
    budgetMonthlyCents: 0, spentMonthlyCents: 0, attachmentMaxBytes: 1_000_000,
    requireBoardApprovalForNewAgents: false, feedbackDataSharingEnabled: false,
    feedbackDataSharingConsentAt: null, feedbackDataSharingConsentByUserId: null,
    feedbackDataSharingTermsVersion: null, brandColor: null, logoAssetId: null,
    logoUrl: null, createdAt: now, updatedAt: now,
  };
}

function goal(id = goalId, overrides: Partial<Goal> = {}): Goal {
  return {
    id, companyId, title: `Goal ${id}`, description: "Description", level: "company",
    status: "planned", parentId: null, ownerAgentId: null, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id, companyId, name: `Agent ${id}`, urlKey: id, role: "engineer", title: null,
    icon: null, status: "active", reportsTo: null, capabilities: null,
    adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {},
    budgetMonthlyCents: 0, spentMonthlyCents: 0, pauseReason: null, pausedAt: null,
    permissions: { canCreateAgents: false }, lastHeartbeatAt: null, metadata: null,
    createdAt: now, updatedAt: now, ...overrides,
  } as Agent;
}

function issue(id = "issue-1", overrides: Partial<Issue> = {}): Issue {
  return {
    id, companyId, projectId: null, projectWorkspaceId: null, goalId,
    parentId: null, title: `Issue ${id}`, description: null, status: "todo",
    workMode: "execution", priority: "medium", assigneeAgentId: null,
    assigneeUserId: null, checkoutRunId: null, executionRunId: null,
    executionAgentNameKey: null, executionLockedAt: null, createdByAgentId: null,
    createdByUserId: null, issueNumber: 1, identifier: `ACME-${id}`,
    requestDepth: 0, billingCode: null, assigneeAdapterOverrides: null,
    executionWorkspaceId: null, executionWorkspacePreference: null,
    executionWorkspaceSettings: null, startedAt: null, completedAt: null,
    cancelledAt: null, hiddenAt: null, labelIds: ["align"], createdAt: now,
    updatedAt: now, ...overrides,
  } as Issue;
}

async function setup(config: Record<string, unknown> = {}) {
  const harness = createTestHarness({ manifest, config });
  harness.seed({
    companies: [company()], goals: [goal(), goal("goal-2")],
    agents: [
      agent("first"),
      agent("assistant", { name: "Chat Assistant", role: "general" }),
      agent("planner", { role: "designer" }),
    ],
  });
  await plugin.definition.setup(harness.ctx);
  return harness;
}

function actionScope(company = companyId) {
  return { actor: { type: "system" as const }, companyId: company };
}

async function createThread(harness: TestHarness, mode: "chat" | "grill" = "chat", boundGoalId?: string) {
  return harness.performAction<ChatThread>("createThread", {
    companyId, adapterType: "claude_local", mode, goalId: boundGoalId,
  }, actionScope());
}

function grillQuestions(layer = 1) {
  return `\`\`\`json\n${JSON.stringify({
    type: "grill_questions", layer, rationale: "Start",
    questions: [{ id: `q${layer}`, question: "Ship?", recommendation: "Ship", kind: "free_text" }],
    layers_remaining_estimate: 0,
  })}\n\`\`\``;
}

function deliveryState(harness: TestHarness, stateKey: string) {
  return harness.getState({ scopeKind: "company", scopeId: companyId, stateKey });
}

async function waitForSession(harness: TestHarness, threadId: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const threads = await harness.getData<ChatThread[]>("threads", { companyId });
    const sessionId = threads.find((thread) => thread.id === threadId)?.sessionId;
    if (sessionId) return sessionId;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Session was not created");
}

async function completeMessage(harness: TestHarness, thread: ChatThread, text: string) {
  const action = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "Hello" });
  const sessionId = await waitForSession(harness, thread.id);
  await new Promise((resolve) => setTimeout(resolve, 0));
  harness.simulateSessionEvent(sessionId, {
    eventType: "chunk", stream: "stdout",
    message: `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`,
  });
  harness.simulateSessionEvent(sessionId, { eventType: "done" });
  await action;
}

describe("worker Grill-Me integration", () => {
  let harness: TestHarness;

  beforeEach(async () => { harness = await setup(); });

  it("normalizes legacy stored threads and creates chat threads by default", async () => {
    const legacy = {
      id: "legacy", companyId, title: "Legacy", sessionId: null,
      adapterType: "claude_local", model: "", status: "idle", createdBy: null,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
    await harness.ctx.state.set({ scopeKind: "instance", scopeId: "global", stateKey: "thread:legacy" }, legacy);
    await harness.ctx.state.set({ scopeKind: "company", scopeId: companyId, stateKey: `threads:${companyId}` }, ["legacy"]);

    expect(await harness.getData<ChatThread[]>("threads", { companyId })).toMatchObject([
      { id: "legacy", mode: "chat", goalId: null },
    ]);
    expect(await createThread(harness)).toMatchObject({ mode: "chat", goalId: null });
  });

  it("validates and binds grill goals", async () => {
    await expect(createThread(harness, "grill", " ")).rejects.toThrow(/goalId/i);
    await expect(createThread(harness, "grill", "missing")).rejects.toThrow(/goal/i);
    await expect(createThread(harness, "grill", goalId)).resolves.toMatchObject({ mode: "grill", goalId });
  });

  it("requires trusted createThread company scope and rejects spoofing", async () => {
    await expect(harness.performAction("createThread", { adapterType: "claude_local" }, {
      actor: { type: "system" },
    })).rejects.toThrow(/companyId/i);
    await expect(harness.performAction("createThread", { companyId: "spoofed" }, {
      actor: { type: "system", companyId },
    })).rejects.toThrow(/match/i);
  });

  it("marks alignment pending once without downgrading locked state", async () => {
    const pendingEvents: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { pendingEvents.push(event.payload); });
    await createThread(harness, "grill", goalId);
    await createThread(harness, "grill", goalId);
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toMatchObject({ status: "pending" });
    expect(harness.activity.filter((entry) => entry.entityId === goalId)).toHaveLength(1);
    expect(pendingEvents).toHaveLength(1);
    expect(pendingEvents).toEqual([{ goalId, threadId: expect.any(String) }]);

    const locked = createLockedRecord(goalId, {
      type: "grill_brief", goal_id: goalId, why: "Why", what: "What", constraints: [],
      decisions: [], open_questions: [], out_of_scope: [],
    }, "user-1", now.toISOString());
    await harness.ctx.state.set({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) }, locked);
    await createThread(harness, "grill", goalId);
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toEqual(locked);
  });

  it("serializes concurrent pending transitions for one goal", async () => {
    const pendingEvents: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { pendingEvents.push(event.payload); });

    await Promise.all([
      createThread(harness, "grill", goalId),
      createThread(harness, "grill", goalId),
    ]);

    expect(harness.activity.filter((entry) => entry.entityId === goalId)).toHaveLength(1);
    expect(pendingEvents).toHaveLength(1);
  });

  it.each(["activity", "event"] as const)("retries only failed %s delivery for pending alignment", async (failedChannel) => {
    const pendingEvents: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { pendingEvents.push(event.payload); });
    const originalLog = harness.ctx.activity.log.bind(harness.ctx.activity);
    const originalEmit = harness.ctx.events.emit.bind(harness.ctx.events);
    let fail = true;
    harness.ctx.activity.log = async (entry) => {
      if (failedChannel === "activity" && entry.metadata?.event === "alignment.pending" && fail) throw new Error("activity unavailable");
      return originalLog(entry);
    };
    harness.ctx.events.emit = async (name, cid, payload) => {
      if (failedChannel === "event" && name === "alignment.pending" && fail) throw new Error("event unavailable");
      return originalEmit(name, cid, payload);
    };

    const first = await createThread(harness, "grill", goalId);
    expect(await harness.getData<BriefStatusView>("briefStatus", { companyId, goalId })).toMatchObject({
      record: { status: "pending" }, notificationPending: false,
    });
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).some((thread) => thread.id === first.id)).toBe(true);
    fail = false;
    await createThread(harness, "grill", goalId);

    expect(harness.activity.filter((entry) => entry.metadata?.event === "alignment.pending")).toHaveLength(1);
    expect(pendingEvents).toHaveLength(1);
    expect(deliveryState(harness, `alignment-pending-delivery:${goalId}`)).toEqual({
      threadId: first.id, activityDelivered: true, eventDelivered: true,
    });
  });

  it("records the authenticated user as creator", async () => {
    const thread = await harness.performAction<ChatThread>("createThread", { companyId }, {
      actor: { type: "user", userId: "user-1" }, companyId,
    });
    expect(thread.createdBy).toBe("user-1");
    expect((await createThread(harness)).createdBy).toBeNull();
  });

  it("does not record non-user actors as creators", async () => {
    const thread = await harness.performAction<ChatThread>("createThread", { companyId }, {
      actor: { type: "agent", agentId: "agent-actor" }, companyId,
    });
    const systemThread = await harness.performAction<ChatThread>("createThread", { companyId }, {
      actor: { type: "system" }, companyId,
    });
    expect(thread.createdBy).toBeNull();
    expect(systemThread.createdBy).toBeNull();
  });

  it("registers goals, normalized config, and company brief status data", async () => {
    harness.setConfig({
      planningAgentId: 42, planningAgentRole: " designer ", alignmentLabelId: null,
      customCommands: [
        { name: "valid", description: "Valid", type: "prompt", value: "Do it" },
        { name: "bad name", description: "Bad", type: "prompt", value: "No" },
        { name: "danger", description: "Bad", type: "action", value: "deleteThread" },
        null,
      ],
    });
    expect(await harness.getData<unknown[]>("goals", { companyId })).toContainEqual(
      { id: goalId, title: `Goal ${goalId}`, status: "planned", description: "Description" },
    );
    expect(await harness.getData<PluginChatConfig>("pluginConfig")).toEqual({
      planningAgentId: "", planningAgentRole: "designer", alignmentLabelId: "",
      customCommands: [{ name: "valid", description: "Valid", type: "prompt", value: "Do it" }],
    });
    expect(await harness.getData<BriefStatusView>("briefStatus", { companyId, goalId })).toEqual({ record: null, notificationPending: false });
    await createThread(harness, "grill", goalId);
    expect(await harness.getData<BriefStatusView>("briefStatus", { companyId, goalId })).toEqual({
      record: { goalId, status: "pending", brief: null, lockedBy: null, lockedAt: null },
      notificationPending: false,
    });
  });

  it.each([
    [{ planningAgentId: "planner", planningAgentRole: "general" }, "planner"],
    [{ planningAgentId: "missing", planningAgentRole: "designer" }, "planner"],
    [{}, "assistant"],
  ])("selects the configured planning agent and fallbacks", async (config, expectedAgentId) => {
    harness = await setup(config);
    const originalCreate = harness.ctx.agents.sessions.create.bind(harness.ctx.agents.sessions);
    let selected = "";
    harness.ctx.agents.sessions.create = async (agentId, cid, opts) => {
      selected = agentId;
      return originalCreate(agentId, cid, opts);
    };
    const thread = await createThread(harness);
    await completeMessage(harness, thread, "Normal reply");
    expect(selected).toBe(expectedAgentId);
  });

  it("injects available agents before the grill prompt while persisting the original message", async () => {
    const originalSend = harness.ctx.agents.sessions.sendMessage.bind(harness.ctx.agents.sessions);
    let prompt = "";
    harness.ctx.agents.sessions.sendMessage = async (sessionId, cid, opts) => {
      prompt = opts.prompt;
      return originalSend(sessionId, cid, opts);
    };
    const grill = await createThread(harness, "grill", goalId);
    await completeMessage(harness, grill, "Reply");
    expect(prompt).toContain(`[Available Agents]`);
    expect(prompt.indexOf("[Available Agents]")).toBeLessThan(prompt.indexOf(GRILL_PROMPT));
    expect(prompt).toContain(`Bound goal ID: ${goalId}`);
    expect((await harness.getData<ChatMessage[]>("messages", { threadId: grill.id }))[0]?.content).toBe("Hello");

    const chat = await createThread(harness);
    await completeMessage(harness, chat, "Reply");
    expect(prompt).not.toContain(GRILL_PROMPT);
    expect(prompt).not.toContain("Bound goal ID:");
  });

  it("persists valid questions and notifies once per thread and layer", async () => {
    const notifications: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.grill.awaiting_human", async (event) => { notifications.push(event.payload); });
    const thread = await createThread(harness, "grill", goalId);
    const batch = (layer: number) => `\`\`\`json\n${JSON.stringify({
      type: "grill_questions", layer, rationale: "Start here",
      questions: [{ id: `q${layer}`, question: "Ship?", recommendation: "Ship", kind: "single_choice", options: ["Ship", "Wait"] }],
      layers_remaining_estimate: 1,
    })}\n\`\`\``;
    await completeMessage(harness, thread, batch(1));
    await completeMessage(harness, thread, batch(1));
    await completeMessage(harness, thread, batch(2));

    const messages = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    expect(messages.filter((message) => message.role === "assistant")[0]?.metadata?.grillPayloads).toMatchObject([{ type: "grill_questions", layer: 1 }]);
    expect(notifications).toHaveLength(2);
    expect(notifications).toEqual([
      { goalId, threadId: thread.id, layer: 1, questionCount: 1 },
      { goalId, threadId: thread.id, layer: 2, questionCount: 1 },
    ]);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "grill.awaiting_human")).toHaveLength(2);
  });

  it("persists question metadata before emitting awaiting-human", async () => {
    const thread = await createThread(harness, "grill", goalId);
    let messagesAtEvent: ChatMessage[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.grill.awaiting_human", async () => {
      messagesAtEvent = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    });
    const text = `\`\`\`json\n${JSON.stringify({
      type: "grill_questions", layer: 1, rationale: "Start",
      questions: [{ id: "q1", question: "Ship?", recommendation: "Ship", kind: "free_text" }],
      layers_remaining_estimate: 0,
    })}\n\`\`\``;

    await completeMessage(harness, thread, text);

    expect(messagesAtEvent.at(-1)?.metadata?.grillPayloads).toMatchObject([
      { type: "grill_questions", layer: 1 },
    ]);
  });

  it("keeps persisted output and completes the thread when notification fails", async () => {
    const thread = await createThread(harness, "grill", goalId);
    const originalLog = harness.ctx.activity.log.bind(harness.ctx.activity);
    harness.ctx.activity.log = async (entry) => {
      if (entry.metadata?.event === "grill.awaiting_human") throw new Error("activity unavailable");
      return originalLog(entry);
    };
    const text = `\`\`\`json\n${JSON.stringify({
      type: "grill_questions", layer: 1, rationale: "Start",
      questions: [{ id: "q1", question: "Ship?", recommendation: "Ship", kind: "free_text" }],
      layers_remaining_estimate: 0,
    })}\n\`\`\``;

    await expect(completeMessage(harness, thread, text)).resolves.toBeUndefined();

    const messages = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    expect(messages.at(-1)?.metadata?.grillPayloads).toMatchObject([{ type: "grill_questions" }]);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.status).toBe("idle");
    expect(harness.logs).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining("notification") }));
  });

  it("keeps persisted output when awaiting-human event delivery fails", async () => {
    const thread = await createThread(harness, "grill", goalId);
    const originalEmit = harness.ctx.events.emit.bind(harness.ctx.events);
    harness.ctx.events.emit = async (name, cid, payload) => {
      if (name === "grill.awaiting_human") throw new Error("event unavailable");
      return originalEmit(name, cid, payload);
    };
    const text = `\`\`\`json\n${JSON.stringify({
      type: "grill_questions", layer: 1, rationale: "Start",
      questions: [{ id: "q1", question: "Ship?", recommendation: "Ship", kind: "free_text" }],
      layers_remaining_estimate: 0,
    })}\n\`\`\``;

    await expect(completeMessage(harness, thread, text)).resolves.toBeUndefined();

    const messages = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    expect(messages.at(-1)?.metadata?.grillPayloads).toMatchObject([{ type: "grill_questions" }]);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.status).toBe("idle");
  });

  it.each(["activity", "event"] as const)("retries only failed %s delivery for an awaiting layer", async (failedChannel) => {
    const thread = await createThread(harness, "grill", goalId);
    const notifications: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.grill.awaiting_human", async (event) => { notifications.push(event.payload); });
    const originalLog = harness.ctx.activity.log.bind(harness.ctx.activity);
    const originalEmit = harness.ctx.events.emit.bind(harness.ctx.events);
    let fail = true;
    harness.ctx.activity.log = async (entry) => {
      if (failedChannel === "activity" && entry.metadata?.event === "grill.awaiting_human" && fail) throw new Error("activity unavailable");
      return originalLog(entry);
    };
    harness.ctx.events.emit = async (name, cid, payload) => {
      if (failedChannel === "event" && name === "grill.awaiting_human" && fail) throw new Error("event unavailable");
      return originalEmit(name, cid, payload);
    };

    await completeMessage(harness, thread, grillQuestions());
    fail = false;
    await completeMessage(harness, thread, grillQuestions());

    expect(harness.activity.filter((entry) => entry.metadata?.event === "grill.awaiting_human")).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(deliveryState(harness, `grill-awaiting-human:${thread.id}:1`)).toEqual({
      activityDelivered: true, eventDelivered: true,
    });
  });

  it("admits only one concurrent send and does not persist the rejected message", async () => {
    const thread = await createThread(harness);
    const originalCreate = harness.ctx.agents.sessions.create.bind(harness.ctx.agents.sessions);
    let createCount = 0;
    let sendCount = 0;
    harness.ctx.agents.sessions.create = async (...args) => {
      createCount += 1;
      return originalCreate(...args);
    };
    let finishFirst: (() => void) | undefined;
    harness.ctx.agents.sessions.sendMessage = async (sessionId, _cid, opts) => {
      sendCount += 1;
      finishFirst = () => opts.onEvent?.({ sessionId, eventType: "done" });
      return { runId: "run-1" };
    };

    const first = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "first" });
    const sessionId = await waitForSession(harness, thread.id);
    await expect(harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "second" }))
      .rejects.toThrow("Thread is already running");
    expect(sessionId).toBeTruthy();
    finishFirst?.();
    await first;

    expect(createCount).toBe(1);
    expect(sendCount).toBe(1);
    expect((await harness.getData<ChatMessage[]>("messages", { threadId: thread.id })).filter((item) => item.role === "user"))
      .toMatchObject([{ content: "first" }]);
  });

  it("marks a failed session send as error and closes its opened stream", async () => {
    const thread = await createThread(harness);
    const opened: string[] = [];
    const closed: string[] = [];
    const originalOpen = harness.ctx.streams.open.bind(harness.ctx.streams);
    const originalClose = harness.ctx.streams.close.bind(harness.ctx.streams);
    harness.ctx.streams.open = (channel, cid) => { opened.push(channel); originalOpen(channel, cid); };
    harness.ctx.streams.close = (channel) => { closed.push(channel); originalClose(channel); };
    harness.ctx.agents.sessions.sendMessage = async () => { throw new Error("send unavailable"); };

    await expect(harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "Hello" }))
      .rejects.toThrow("send unavailable");
    expect(opened).toEqual([`chat:${thread.id}`]);
    expect(closed).toEqual([`chat:${thread.id}`]);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.status).toBe("error");
  });

  it("marks a terminal agent error as error, closes the stream, and leaves success idle", async () => {
    const failed = await createThread(harness);
    const closed: string[] = [];
    const originalClose = harness.ctx.streams.close.bind(harness.ctx.streams);
    harness.ctx.streams.close = (channel) => { closed.push(channel); originalClose(channel); };
    const failedAction = harness.performAction("sendMessage", { companyId, threadId: failed.id, message: "fail" });
    const failedSession = await waitForSession(harness, failed.id);
    harness.simulateSessionEvent(failedSession, { eventType: "error", message: "agent failed" });
    await failedAction;
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === failed.id)?.status).toBe("error");
    expect(closed).toContain(`chat:${failed.id}`);

    const succeeded = await createThread(harness);
    await completeMessage(harness, succeeded, "ok");
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === succeeded.id)?.status).toBe("idle");
  });

  it("times out by closing the session and ignores late callbacks", async () => {
    const thread = await createThread(harness);
    const closed: string[] = [];
    const closedSessions: string[] = [];
    const emitted: unknown[] = [];
    const originalClose = harness.ctx.streams.close.bind(harness.ctx.streams);
    const originalSessionClose = harness.ctx.agents.sessions.close.bind(harness.ctx.agents.sessions);
    harness.ctx.streams.close = (channel) => { closed.push(channel); originalClose(channel); };
    harness.ctx.streams.emit = (_channel, event) => { emitted.push(event); };
    harness.ctx.agents.sessions.close = async (sessionId, cid) => {
      closedSessions.push(sessionId);
      return originalSessionClose(sessionId, cid);
    };
    let lateEvent: ((event: Parameters<NonNullable<Parameters<typeof harness.ctx.agents.sessions.sendMessage>[2]["onEvent"]>>[0]) => void) | undefined;
    harness.ctx.agents.sessions.sendMessage = async (_sessionId, _cid, opts) => {
      lateEvent = opts.onEvent;
      return { runId: "stalled-run" };
    };
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) =>
      originalSetTimeout(callback, delay === 5 * 60 * 1000 ? 0 : delay, ...args)) as typeof setTimeout;
    try {
      await expect(harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "stall" }))
        .rejects.toThrow("Chat response timed out");
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    const timedOut = (await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id);
    expect(timedOut).toMatchObject({ status: "error", sessionId: null });
    expect(closedSessions).toHaveLength(1);
    expect(closed).toContain(`chat:${thread.id}`);
    const emittedBeforeLateEvents = emitted.length;
    lateEvent?.({ sessionId: closedSessions[0]!, eventType: "chunk", stream: "stdout", message: `${JSON.stringify({
      type: "assistant", message: { content: [{ type: "text", text: "too late" }] },
    })}\n` });
    lateEvent?.({ sessionId: closedSessions[0]!, eventType: "done" });
    expect(emitted).toHaveLength(emittedBeforeLateEvents);
    expect((await harness.getData<ChatMessage[]>("messages", { threadId: thread.id })).some((item) => item.role === "assistant")).toBe(false);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)).toMatchObject({
      status: "error", sessionId: null,
    });
  });

  it("coordinates stop completion and ignores stale callbacks before a new send", async () => {
    const thread = await createThread(harness);
    const callbacks: Array<NonNullable<Parameters<typeof harness.ctx.agents.sessions.sendMessage>[2]["onEvent"]>> = [];
    harness.ctx.agents.sessions.sendMessage = async (_sessionId, _cid, opts) => {
      callbacks.push(opts.onEvent!);
      return { runId: `run-${callbacks.length}` };
    };
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    let closeStarted!: () => void;
    const closeWasStarted = new Promise<void>((resolve) => { closeStarted = resolve; });
    harness.ctx.agents.sessions.close = async () => {
      closeStarted();
      await closeGate;
    };

    const original = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "first" });
    const oldSessionId = await waitForSession(harness, thread.id);
    const stop = harness.performAction<{ ok: boolean; stopped: boolean }>("stopThread", { companyId, threadId: thread.id });
    await closeWasStarted;
    await expect(harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "too soon" }))
      .rejects.toThrow("Thread is already running");
    releaseClose();

    await expect(original).rejects.toThrow("Chat response cancelled");
    await expect(stop).resolves.toEqual({ ok: true, stopped: true });
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)).toMatchObject({
      status: "idle", sessionId: null,
    });

    const next = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "second" });
    const newSessionId = await waitForSession(harness, thread.id);
    expect(newSessionId).not.toBe(oldSessionId);
    callbacks[0]?.({ sessionId: oldSessionId, eventType: "chunk", stream: "stdout", message: `${JSON.stringify({
      type: "assistant", message: { content: [{ type: "text", text: "stale" }] },
    })}\n` });
    callbacks[0]?.({ sessionId: oldSessionId, eventType: "done" });
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.status).toBe("running");
    callbacks[1]?.({ sessionId: newSessionId, eventType: "done" });
    await next;
    expect((await harness.getData<ChatMessage[]>("messages", { threadId: thread.id })).some((item) => item.content === "stale")).toBe(false);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.status).toBe("idle");
  });

  it("recovers the thread and active lifecycle when session close fails during stop", async () => {
    const thread = await createThread(harness);
    const callbacks: Array<NonNullable<Parameters<typeof harness.ctx.agents.sessions.sendMessage>[2]["onEvent"]>> = [];
    harness.ctx.agents.sessions.sendMessage = async (_sessionId, _cid, opts) => {
      callbacks.push(opts.onEvent!);
      return { runId: `run-${callbacks.length}` };
    };
    let closeAttempts = 0;
    harness.ctx.agents.sessions.close = async () => {
      closeAttempts += 1;
      throw new Error("close unavailable");
    };

    const original = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "first" });
    await waitForSession(harness, thread.id);
    const stop = harness.performAction("stopThread", { companyId, threadId: thread.id });
    await expect(original).rejects.toThrow("Chat response cancelled");
    await expect(stop).rejects.toThrow("close unavailable");
    expect(closeAttempts).toBeGreaterThan(0);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)).toMatchObject({
      status: "error", sessionId: null,
    });

    const later = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "later" });
    const laterSession = await waitForSession(harness, thread.id);
    callbacks[1]?.({ sessionId: laterSession, eventType: "done" });
    await expect(later).resolves.toMatchObject({ ok: true });
  });

  it("settles the active lifecycle when stream close throws", async () => {
    const thread = await createThread(harness);
    const originalStreamClose = harness.ctx.streams.close.bind(harness.ctx.streams);
    let throwOnClose = true;
    harness.ctx.streams.close = (channel) => {
      originalStreamClose(channel);
      if (throwOnClose) throw new Error("stream close unavailable");
    };

    const action = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "Hello" });
    const sessionId = await waitForSession(harness, thread.id);
    harness.simulateSessionEvent(sessionId, { eventType: "done" });
    await expect(action).resolves.toMatchObject({ ok: true });
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.status).not.toBe("running");

    throwOnClose = false;
    const stop = harness.performAction("stopThread", { companyId, threadId: thread.id });
    await expect(Promise.race([
      stop,
      new Promise((_, reject) => setTimeout(() => reject(new Error("stop lifecycle did not settle")), 100)),
    ])).resolves.toMatchObject({ ok: true });
  });

  it("deduplicates repeated notifications for the same thread and layer", async () => {
    const thread = await createThread(harness, "grill", goalId);
    await completeMessage(harness, thread, "prime response");
    const notifications: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.grill.awaiting_human", async (event) => { notifications.push(event.payload); });
    const originalGet = harness.ctx.state.get.bind(harness.ctx.state);
    harness.ctx.state.get = async (input) => {
      const value = await originalGet(input);
      if (input.stateKey.startsWith(`grill-awaiting-human:${thread.id}:`)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return value;
    };
    harness.ctx.agents.sessions.sendMessage = async (_sessionId, _cid, opts) => {
      queueMicrotask(() => {
        opts.onEvent?.({
          sessionId: "session", eventType: "chunk", stream: "stdout",
          message: `${JSON.stringify({ type: "assistant", message: { content: [{
            type: "text",
            text: `\`\`\`json\n${JSON.stringify({
              type: "grill_questions", layer: 1, rationale: "Start",
              questions: [{ id: "q1", question: "Ship?", recommendation: "Ship", kind: "free_text" }],
              layers_remaining_estimate: 0,
            })}\n\`\`\``,
          }] } })}\n`,
        });
        opts.onEvent?.({ sessionId: "session", eventType: "done" });
      });
      return { runId: crypto.randomUUID() };
    };

    await harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "again-1" });
    await harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "again-2" });

    expect(notifications).toHaveLength(1);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "grill.awaiting_human")).toHaveLength(1);
  });

  it("persists a mismatched grill brief for review", async () => {
    const thread = await createThread(harness, "grill", goalId);
    const text = `\`\`\`json\n${JSON.stringify({
      type: "grill_brief", goal_id: "another-goal", why: "Why", what: "What",
      constraints: [], decisions: [], open_questions: [], out_of_scope: [],
    })}\n\`\`\``;
    await completeMessage(harness, thread, text);
    const messages = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    expect(messages.at(-1)?.metadata?.grillPayloads).toMatchObject([
      { type: "grill_brief", goal_id: "another-goal" },
    ]);
  });

  it("does not parse grill-looking output in a normal chat", async () => {
    const thread = await createThread(harness);
    const text = `\`\`\`json\n${JSON.stringify({
      type: "grill_brief", goal_id: goalId, why: "Why", what: "What",
      constraints: [], decisions: [], open_questions: [], out_of_scope: [],
    })}\n\`\`\``;
    await completeMessage(harness, thread, text);
    const messages = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    expect(messages.at(-1)?.metadata?.grillPayloads).toBeUndefined();
  });

  it.each(["ordinary prose", "```json\n{broken}\n```"]) ("keeps %s as normal grill text", async (text) => {
    const thread = await createThread(harness, "grill", goalId);
    await completeMessage(harness, thread, text);
    const messages = await harness.getData<ChatMessage[]>("messages", { threadId: thread.id });
    expect(messages.at(-1)).toMatchObject({ content: text, metadata: { segments: [{ kind: "text", content: text }] } });
    expect(messages.at(-1)?.metadata?.grillPayloads).toBeUndefined();
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id)?.mode).toBe("grill");
  });
});

describe("locked brief gate", () => {
  let harness: TestHarness;

  beforeEach(async () => { harness = await setup(); });

  async function lock(
    params: Record<string, unknown> = { companyId, goalId, brief: grillBrief() },
    actor: Record<string, unknown> = { type: "user", userId: "user-1" },
  ) {
    return harness.performAction("lockBrief", params, { actor: actor as never, companyId });
  }

  it("reports none, pending, and locked tool states with goal and company isolation", async () => {
    await harness.ctx.state.set(
      { scopeKind: "company", scopeId: companyId, stateKey: briefStateKey("goal-2") },
      createLockedRecord("goal-2", grillBrief("goal-2"), "other", "2026-01-01T00:00:00.000Z"),
    );
    await harness.ctx.state.set(
      { scopeKind: "company", scopeId: "company-2", stateKey: briefStateKey(goalId) },
      createLockedRecord(goalId, grillBrief(), "other", "2026-02-01T00:00:00.000Z"),
    );

    expect(await harness.executeTool("check_brief_status", { goalId: "goal-2" }, { companyId })).toMatchObject({
      data: { status: "locked", lockedAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(await harness.executeTool("check_brief_status", { goalId }, { companyId: "company-2" })).toMatchObject({
      data: { status: "locked", lockedAt: "2026-02-01T00:00:00.000Z" },
    });
    expect(await harness.executeTool("check_brief_status", { goalId }, { companyId })).toEqual({
      data: { status: "none", lockedAt: null },
      content: JSON.stringify({ status: "none", lockedAt: null }),
    });
    await harness.ctx.state.set(
      { scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) },
      { goalId, status: "pending", brief: null, lockedBy: null, lockedAt: null },
    );
    expect(await harness.executeTool("check_brief_status", { goalId }, { companyId })).toMatchObject({
      data: { status: "pending", lockedAt: null },
    });
    await lock();
    const result = await harness.executeTool("check_brief_status", { goalId }, { companyId });
    expect(result.data).toMatchObject({ status: "locked", lockedAt: expect.any(String) });
    expect(result.content).toBe(JSON.stringify(result.data));
  });

  it.each([null, {}, { goalId: " " }, { goalId, extra: true }])(
    "returns a tool error for invalid params %#",
    async (params) => {
      await expect(harness.executeTool("check_brief_status", params, { companyId })).resolves.toMatchObject({
        error: expect.stringMatching(/goalId|parameters/i),
      });
    },
  );

  it.each([
    [{ type: "agent", agentId: "agent-1" }, /user/i],
    [{ type: "system" }, /user/i],
    [{ type: "unknown" }, /user/i],
    [{ type: "user", userId: " " }, /user/i],
  ])("rejects non-human lock actor %#", async (actor, message) => {
    await expect(lock(undefined, actor)).rejects.toThrow(message);
  });

  it("rejects invalid briefs, goal mismatches, and missing goals", async () => {
    await expect(lock({ companyId, goalId: " ", brief: grillBrief() })).rejects.toThrow(/goalId/i);
    await expect(harness.performAction("lockBrief", { companyId: " ", goalId, brief: grillBrief() }, {
      actor: { type: "user", userId: "user-1" },
    })).rejects.toThrow(/companyId/i);
    await expect(lock({ companyId, goalId, brief: { ...grillBrief(), unexpected: true } })).rejects.toThrow(/brief/i);
    await expect(lock({ companyId, goalId, brief: grillBrief("goal-2") })).rejects.toThrow(/match/i);
    await expect(lock({ companyId, goalId: "missing", brief: grillBrief("missing") })).rejects.toThrow(/goal/i);
  });

  it("rejects a params company that differs from the authenticated company scope", async () => {
    harness.seed({
      companies: [{ ...company(), id: "company-2", issuePrefix: "TWO" }],
      goals: [{ ...goal("company-2-goal"), companyId: "company-2" }],
    });
    await expect(harness.performAction(
      "lockBrief",
      { companyId: "company-2", goalId: "company-2-goal", brief: grillBrief("company-2-goal") },
      { actor: { type: "user", userId: "user-1", companyId } },
    )).rejects.toThrow(/company.*scope|match/i);
    expect(harness.getState({
      scopeKind: "company", scopeId: "company-2", stateKey: briefStateKey("company-2-goal"),
    })).toBeUndefined();
    await expect(harness.performAction(
      "lockBrief",
      { goalId, brief: grillBrief() },
      { actor: { type: "user", userId: "user-1" }, companyId },
    )).resolves.toMatchObject({ goalId, status: "locked" });
  });

  it.each([
    { status: "legacy", lockedAt: "yesterday" },
    { ...createLockedRecord(goalId, grillBrief(), "user-1", now.toISOString()), unexpected: true },
    { ...createLockedRecord(goalId, grillBrief(), "user-1", now.toISOString()), lockedAt: "not-a-date" },
  ])("treats invalid persisted brief state as none", async (corrupt) => {
    await harness.ctx.state.set(
      { scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) },
      corrupt,
    );
    expect(await harness.executeTool("check_brief_status", { goalId }, { companyId })).toMatchObject({
      data: { status: "none", lockedAt: null },
    });
    expect(await harness.getData<BriefStatusView>("briefStatus", { companyId, goalId })).toEqual({ record: null, notificationPending: false });
    await expect(lock()).resolves.toMatchObject({ status: "locked" });
  });

  it("updates the goal before locked state and notifications and preserves its description", async () => {
    const order: string[] = [];
    const get = harness.ctx.goals.get.bind(harness.ctx.goals);
    const update = harness.ctx.goals.update.bind(harness.ctx.goals);
    const set = harness.ctx.state.set.bind(harness.ctx.state);
    const log = harness.ctx.activity.log.bind(harness.ctx.activity);
    const emit = harness.ctx.events.emit.bind(harness.ctx.events);
    let tracing = true;
    harness.ctx.goals.get = async (...args) => { if (tracing) order.push("goal-read"); return get(...args); };
    harness.ctx.goals.update = async (...args) => { order.push("goal-update"); return update(...args); };
    harness.ctx.state.set = async (scope, value) => {
      if (scope.stateKey === briefStateKey(goalId) && (value as { status?: string }).status === "locked") order.push("state");
      return set(scope, value);
    };
    harness.ctx.activity.log = async (entry) => { if (entry.metadata?.event === "brief.locked") order.push("activity"); return log(entry); };
    harness.ctx.events.emit = async (...args) => { if (args[0] === "brief.locked") order.push("event"); return emit(...args); };

    const record = await lock() as { lockedBy: string; lockedAt: string };
    tracing = false;
    const updated = await harness.ctx.goals.get(goalId, companyId);
    expect(order).toEqual(["goal-read", "goal-update", "state", "event", "activity"]);
    expect(updated?.description).toContain("Description\n\n<!-- paperclip-chat:locked-brief:start -->");
    expect(updated?.description?.match(/paperclip-chat:locked-brief:start/g)).toHaveLength(1);
    expect(record).toMatchObject({
      lockedBy: "user-1", lockedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), notificationPending: false,
    });
  });

  it("keeps an existing lock read-only on repeat", async () => {
    let updates = 0;
    const update = harness.ctx.goals.update.bind(harness.ctx.goals);
    harness.ctx.goals.update = async (...args) => { updates++; return update(...args); };
    const first = await lock();
    const description = (await harness.ctx.goals.get(goalId, companyId))?.description;
    const second = await lock(
      { companyId, goalId, brief: { ...grillBrief(), why: "Replacement" } },
      { type: "user", userId: "user-2" },
    );
    expect(second).toMatchObject(first as Record<string, unknown>);
    expect((await harness.ctx.goals.get(goalId, companyId))?.description).toBe(description);
    expect(updates).toBe(1);
  });

  it("leaves pending state and emits nothing when goal update fails", async () => {
    await harness.ctx.state.set(
      { scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) },
      { goalId, status: "pending", brief: null, lockedBy: null, lockedAt: null },
    );
    const events: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.brief.locked", async (event) => { events.push(event.payload); });
    harness.ctx.goals.update = async () => { throw new Error("update failed"); };
    await expect(lock()).rejects.toThrow("update failed");
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toMatchObject({ status: "pending" });
    expect(harness.activity.filter((entry) => entry.metadata?.event === "brief.locked")).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("does not expose locked status when the locked record write fails", async () => {
    const set = harness.ctx.state.set.bind(harness.ctx.state);
    harness.ctx.state.set = async (scope, value) => {
      if (scope.stateKey === briefStateKey(goalId) && (value as { status?: string }).status === "locked") throw new Error("state failed");
      return set(scope, value);
    };
    await expect(lock()).rejects.toThrow("state failed");
    expect(await harness.executeTool("check_brief_status", { goalId }, { companyId })).toMatchObject({
      data: { status: "none", lockedAt: null },
    });
  });

  it.each(["activity", "event"] as const)("retries only a failed %s lock notification", async (failedChannel) => {
    const payloads: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.brief.locked", async (event) => { payloads.push(event.payload); });
    const log = harness.ctx.activity.log.bind(harness.ctx.activity);
    const emit = harness.ctx.events.emit.bind(harness.ctx.events);
    let fail = true;
    harness.ctx.activity.log = async (entry) => {
      if (failedChannel === "activity" && entry.metadata?.event === "brief.locked" && fail) throw new Error("activity down");
      return log(entry);
    };
    harness.ctx.events.emit = async (...args) => {
      if (failedChannel === "event" && args[0] === "brief.locked" && fail) throw new Error("event down");
      return emit(...args);
    };
    const first = await lock();
    expect(first).toMatchObject({ status: "locked", notificationPending: true });
    expect(await harness.getData<BriefStatusView>("briefStatus", { companyId, goalId })).toMatchObject({
      record: { status: "locked", brief: grillBrief() }, notificationPending: true,
    });
    fail = false;
    expect(await lock()).toMatchObject({
      status: "locked", lockedAt: (first as { lockedAt: string }).lockedAt, notificationPending: false,
    });
    expect(await harness.getData<BriefStatusView>("briefStatus", { companyId, goalId })).toMatchObject({
      record: { status: "locked", brief: grillBrief() }, notificationPending: false,
    });
    expect(harness.activity.filter((entry) => entry.metadata?.event === "brief.locked")).toHaveLength(1);
    expect(payloads).toEqual([{ goalId, lockedBy: "user-1", lockedAt: (first as { lockedAt: string }).lockedAt }]);
  });

  it("keeps the lock successful when notification checkpoint reads fail and retries later", async () => {
    const get = harness.ctx.state.get.bind(harness.ctx.state);
    let fail = true;
    harness.ctx.state.get = async (scope) => {
      if (scope.stateKey === `brief-locked-delivery:${goalId}` && fail) throw new Error("checkpoint down");
      return get(scope);
    };
    await expect(lock()).resolves.toMatchObject({ status: "locked", notificationPending: true });
    expect(harness.activity.filter((entry) => entry.metadata?.event === "brief.locked")).toHaveLength(0);
    fail = false;
    await expect(lock()).resolves.toMatchObject({ status: "locked", notificationPending: false });
    expect(harness.activity.filter((entry) => entry.metadata?.event === "brief.locked")).toHaveLength(1);
  });

  it("serializes concurrent locks into one update and one notification per channel", async () => {
    let updates = 0;
    let reads = 0;
    const payloads: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.brief.locked", async (event) => { payloads.push(event.payload); });
    const update = harness.ctx.goals.update.bind(harness.ctx.goals);
    const get = harness.ctx.goals.get.bind(harness.ctx.goals);
    harness.ctx.goals.get = async (...args) => { reads++; return get(...args); };
    harness.ctx.goals.update = async (...args) => { updates++; await new Promise((resolve) => setTimeout(resolve, 5)); return update(...args); };
    const [first, second] = await Promise.all([lock(), lock()]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ notificationPending: false });
    expect(reads).toBe(1);
    expect(updates).toBe(1);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "brief.locked")).toHaveLength(1);
    expect(payloads).toHaveLength(1);
  });
});

describe("alignment triggers and custom command actions", () => {
  let harness: TestHarness;

  beforeEach(async () => { harness = await setup(); });

  it("requires trusted action scope and an existing goal", async () => {
    await expect(harness.performAction("requireAlignment", { goalId }, { actor: { type: "system" } }))
      .rejects.toThrow(/companyId/i);
    await expect(harness.performAction("requireAlignment", { companyId: "spoofed", goalId }, {
      actor: { type: "system", companyId },
    }))
      .rejects.toThrow(/match/i);
    await expect(harness.performAction("requireAlignment", { goalId: " " }, actionScope()))
      .rejects.toThrow(/goalId/i);
    await expect(harness.performAction("requireAlignment", { goalId: "missing" }, actionScope()))
      .rejects.toThrow("Goal not found: missing");
  });

  it("returns pending or locked state and delivers each notification once", async () => {
    const events: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { events.push(event.payload); });
    await expect(harness.performAction("requireAlignment", { goalId }, actionScope())).resolves.toEqual({
      goalId, status: "pending", brief: null, lockedBy: null, lockedAt: null, notificationPending: false,
    });
    await harness.performAction("requireAlignment", { goalId }, actionScope());
    expect(events).toEqual([{ goalId }]);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "alignment.pending")).toEqual([{
      companyId, message: "Alignment interview pending", entityType: "goal", entityId: goalId,
      metadata: { event: "alignment.pending" },
    }]);

    const locked = createLockedRecord(goalId, grillBrief(), "user-1", now.toISOString());
    await harness.ctx.state.set({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) }, locked);
    await expect(harness.performAction("requireAlignment", { goalId }, actionScope()))
      .resolves.toEqual({ ...locked, notificationPending: false });
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toEqual(locked);
  });

  it.each(["activity", "event"] as const)("retries only failed %s delivery from the action", async (failedChannel) => {
    const events: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { events.push(event.payload); });
    const originalLog = harness.ctx.activity.log.bind(harness.ctx.activity);
    const originalEmit = harness.ctx.events.emit.bind(harness.ctx.events);
    let fail = true;
    harness.ctx.activity.log = async (entry) => {
      if (failedChannel === "activity" && entry.metadata?.event === "alignment.pending" && fail) throw new Error("down");
      return originalLog(entry);
    };
    harness.ctx.events.emit = async (name, cid, payload) => {
      if (failedChannel === "event" && name === "alignment.pending" && fail) throw new Error("down");
      return originalEmit(name, cid, payload);
    };
    await expect(harness.performAction("requireAlignment", { goalId }, actionScope()))
      .resolves.toMatchObject({ notificationPending: true });
    fail = false;
    await expect(harness.performAction("requireAlignment", { goalId }, actionScope()))
      .resolves.toMatchObject({ notificationPending: false });
    expect(events).toEqual([{ goalId }]);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "alignment.pending")).toHaveLength(1);
  });

  it("binds an empty thread, accepts the same bind, and rejects message retargets", async () => {
    const empty = await createThread(harness);
    await expect(harness.performAction("enableGrill", { threadId: empty.id, goalId }, actionScope()))
      .resolves.toMatchObject({ mode: "grill", goalId });
    await harness.ctx.state.set({ scopeKind: "instance", scopeId: "global", stateKey: `messages:${empty.id}` }, [{
      id: "message-0", threadId: empty.id, role: "user", content: "hello", metadata: null, createdAt: now.toISOString(),
    }]);
    await expect(harness.performAction("enableGrill", { threadId: empty.id, goalId }, actionScope()))
      .resolves.toMatchObject({ mode: "grill", goalId });

    const used = await createThread(harness);
    await harness.ctx.state.set({ scopeKind: "instance", scopeId: "global", stateKey: `messages:${used.id}` }, [{
      id: "message-1", threadId: used.id, role: "user", content: "hello", metadata: null, createdAt: now.toISOString(),
    }]);
    await expect(harness.performAction("enableGrill", { threadId: used.id, goalId }, actionScope()))
      .rejects.toThrow(/messages/i);
    await expect(harness.performAction("enableGrill", { threadId: "missing", goalId }, actionScope()))
      .rejects.toThrow(/Thread not found/i);
  });

  it("binds a locked goal for read-only context without downgrading it", async () => {
    const thread = await createThread(harness);
    const locked = createLockedRecord(goalId, grillBrief(), "user-1", now.toISOString());
    await harness.ctx.state.set({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) }, locked);
    await expect(harness.performAction("enableGrill", { threadId: thread.id, goalId }, actionScope()))
      .resolves.toMatchObject({ mode: "grill", goalId });
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toEqual(locked);
  });

  it("serializes enableGrill with message admission without holding the lock for the agent run", async () => {
    const thread = await createThread(harness);
    const originalSet = harness.ctx.state.set.bind(harness.ctx.state);
    let releaseEnableSave!: () => void;
    const enableSaveGate = new Promise<void>((resolve) => { releaseEnableSave = resolve; });
    let enableSaveStarted!: () => void;
    const enableSaveWasStarted = new Promise<void>((resolve) => { enableSaveStarted = resolve; });
    let runningSaved!: () => void;
    const runningWasSaved = new Promise<void>((resolve) => { runningSaved = resolve; });
    let interceptedEnable = false;
    harness.ctx.state.set = async (input, value) => {
      if (input.stateKey === `thread:${thread.id}`) {
        const candidate = value as ChatThread;
        if (!interceptedEnable && candidate.mode === "grill" && candidate.status === "idle") {
          interceptedEnable = true;
          enableSaveStarted();
          await enableSaveGate;
        }
        await originalSet(input, value);
        if (candidate.status === "running") runningSaved();
        return;
      }
      return originalSet(input, value);
    };
    const originalCreate = harness.ctx.agents.sessions.create.bind(harness.ctx.agents.sessions);
    let releaseSessionCreate!: () => void;
    const sessionCreateGate = new Promise<void>((resolve) => { releaseSessionCreate = resolve; });
    harness.ctx.agents.sessions.create = async (...args) => {
      await sessionCreateGate;
      return originalCreate(...args);
    };

    const enabling = harness.performAction("enableGrill", { threadId: thread.id, goalId }, actionScope());
    await enableSaveWasStarted;
    const sending = harness.performAction("sendMessage", { companyId, threadId: thread.id, message: "race" });
    await Promise.race([runningWasSaved, new Promise((resolve) => setTimeout(resolve, 10))]);
    releaseEnableSave();
    await enabling;
    await runningWasSaved;

    expect((await harness.getData<ChatThread[]>("threads", { companyId })).find((item) => item.id === thread.id))
      .toMatchObject({ mode: "grill", goalId, status: "running" });
    expect(await harness.getData<ChatMessage[]>("messages", { threadId: thread.id }))
      .toMatchObject([{ role: "user", content: "race" }]);
    await expect(Promise.race([
      harness.performAction("enableGrill", { threadId: thread.id, goalId }, actionScope()),
      new Promise((_, reject) => setTimeout(() => reject(new Error("thread mutation lock leaked into agent run")), 100)),
    ])).resolves.toMatchObject({ mode: "grill", goalId, status: "running" });

    releaseSessionCreate();
    const sessionId = await waitForSession(harness, thread.id);
    harness.simulateSessionEvent(sessionId, { eventType: "done" });
    await sending;
  });

  it("rejects enableGrill spoofing, missing goals, and cross-company threads", async () => {
    const thread = await createThread(harness);
    await expect(harness.performAction("enableGrill", { companyId: "spoofed", threadId: thread.id, goalId }, {
      actor: { type: "system", companyId },
    }))
      .rejects.toThrow(/match/i);
    await expect(harness.performAction("enableGrill", { threadId: thread.id, goalId: "missing" }, actionScope()))
      .rejects.toThrow("Goal not found: missing");
    await expect(harness.performAction("enableGrill", { threadId: thread.id, goalId }, actionScope("company-2")))
      .rejects.toThrow(/Thread not found/i);
  });

  it("executes prompt, require-alignment, and grill custom commands only", async () => {
    const thread = await createThread(harness);
    harness.setConfig({ customCommands: [
      { name: "Ask", description: "Ask", type: "prompt", value: "Explain this" },
      { name: "Align", description: "Align", type: "action", value: "require_alignment" },
      { name: "Grill", description: "Grill", type: "action", value: "grill" },
      { name: "Danger", description: "Danger", type: "action", value: "deleteThread" },
    ] });
    await expect(harness.performAction("executeCustomCommand", { name: " ASK " }, actionScope()))
      .resolves.toEqual({ kind: "prompt", prompt: "Explain this" });
    await expect(harness.performAction("executeCustomCommand", { name: "align", goalId }, actionScope()))
      .resolves.toMatchObject({ status: "pending", notificationPending: false });
    await expect(harness.performAction("executeCustomCommand", { name: "grill", threadId: thread.id, goalId }, actionScope()))
      .resolves.toMatchObject({ mode: "grill", goalId });
    await expect(harness.performAction("executeCustomCommand", { name: "danger", threadId: thread.id }, actionScope()))
      .rejects.toThrow(/not found/i);
    expect((await harness.getData<ChatThread[]>("threads", { companyId })).some((item) => item.id === thread.id)).toBe(true);
  });

  it("resolves duplicate normalized custom command names with last-wins semantics", async () => {
    harness.setConfig({ customCommands: [
      { name: "Deploy", description: "Old", type: "action", value: "require_alignment" },
      { name: " deploy ", description: "New", type: "prompt", value: "Use the new command" },
    ] });
    await expect(harness.performAction("executeCustomCommand", { name: "DEPLOY" }, actionScope()))
      .resolves.toEqual({ kind: "prompt", prompt: "Use the new command" });
  });

  it("rejects invalid, missing, underspecified, and spoofed custom commands", async () => {
    harness.setConfig({ customCommands: [
      { name: "align", description: "Align", type: "action", value: "require_alignment" },
      { name: "grill", description: "Grill", type: "action", value: "grill" },
    ] });
    await expect(harness.performAction("executeCustomCommand", { name: "bad name" }, actionScope())).rejects.toThrow(/name/i);
    await expect(harness.performAction("executeCustomCommand", { name: "missing" }, actionScope())).rejects.toThrow(/not found/i);
    await expect(harness.performAction("executeCustomCommand", { name: "align" }, actionScope())).rejects.toThrow(/goalId/i);
    await expect(harness.performAction("executeCustomCommand", { name: "grill", goalId }, actionScope())).rejects.toThrow(/threadId/i);
    await expect(harness.performAction("executeCustomCommand", { companyId: "spoofed", name: "align", goalId }, {
      actor: { type: "system", companyId },
    }))
      .rejects.toThrow(/match/i);
  });

  it("uses current label config and emits exact label source payloads", async () => {
    harness.seed({ issues: [issue()] });
    const events: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { events.push(event.payload); });
    harness.setConfig({ alignmentLabelId: "old" });
    await harness.emit("issue.updated", {}, { companyId, entityId: "issue-1", entityType: "issue" });
    harness.setConfig({ alignmentLabelId: "align" });
    await harness.emit("issue.updated", { issueId: "payload-spoof" }, { companyId, entityId: "issue-1", entityType: "issue" });
    expect(events).toEqual([{ goalId, source: "label", issueId: "issue-1" }]);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "alignment.pending")).toEqual([{
      companyId, message: "Alignment interview pending", entityType: "goal", entityId: goalId,
      metadata: { event: "alignment.pending", source: "label", issueId: "issue-1" },
    }]);
  });

  it("ignores unrelated, missing, goal-less, and cross-company issues", async () => {
    harness.setConfig({ alignmentLabelId: "align" });
    harness.seed({ issues: [
      issue("unrelated", { labelIds: ["other"] }),
      issue("no-goal", { goalId: null }),
      issue("other-company", { companyId: "company-2" }),
    ] });
    for (const id of ["unrelated", "no-goal", "missing", "other-company"]) {
      await harness.emit("issue.updated", {}, { companyId, entityId: id, entityType: "issue" });
    }
    expect(harness.activity.filter((entry) => entry.metadata?.event === "alignment.pending")).toEqual([]);
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toBeUndefined();
  });

  it("deduplicates duplicate label events and retries partial delivery", async () => {
    harness.setConfig({ alignmentLabelId: "align" });
    harness.seed({ issues: [issue()] });
    const events: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { events.push(event.payload); });
    const originalLog = harness.ctx.activity.log.bind(harness.ctx.activity);
    let fail = true;
    harness.ctx.activity.log = async (entry) => {
      if (entry.metadata?.event === "alignment.pending" && fail) throw new Error("down");
      return originalLog(entry);
    };
    await harness.emit("issue.updated", {}, { companyId, entityId: "issue-1", entityType: "issue" });
    fail = false;
    await harness.emit("issue.updated", {}, { companyId, entityId: "issue-1", entityType: "issue" });
    await harness.emit("issue.updated", {}, { companyId, entityId: "issue-1", entityType: "issue" });
    expect(events).toEqual([{ goalId, source: "label", issueId: "issue-1" }]);
    expect(harness.activity.filter((entry) => entry.metadata?.event === "alignment.pending")).toHaveLength(1);
  });
});
