import { beforeEach, describe, expect, it } from "vitest";
import type { Agent, Company, Goal } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";

import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { GRILL_PROMPT } from "../src/grill-protocol.js";
import { briefStateKey, createLockedRecord } from "../src/grill-state.js";
import type { ChatMessage, ChatThread, PluginChatConfig } from "../src/types.js";

const companyId = "company-1";
const goalId = "goal-1";
const now = new Date("2026-06-18T08:00:00.000Z");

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

async function createThread(harness: TestHarness, mode: "chat" | "grill" = "chat", boundGoalId?: string) {
  return harness.performAction<ChatThread>("createThread", {
    companyId, adapterType: "claude_local", mode, goalId: boundGoalId,
  });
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

  it("marks alignment pending once without downgrading locked state", async () => {
    const pendingEvents: unknown[] = [];
    harness.ctx.events.on("plugin.paperclip-chat.alignment.pending", async (event) => { pendingEvents.push(event.payload); });
    await createThread(harness, "grill", goalId);
    await createThread(harness, "grill", goalId);
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toMatchObject({ status: "pending" });
    expect(harness.activity.filter((entry) => entry.entityId === goalId)).toHaveLength(1);
    expect(pendingEvents).toHaveLength(1);

    const locked = createLockedRecord(goalId, {
      type: "grill_brief", goal_id: goalId, why: "Why", what: "What", constraints: [],
      decisions: [], open_questions: [], out_of_scope: [],
    }, "user-1", now.toISOString());
    await harness.ctx.state.set({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) }, locked);
    await createThread(harness, "grill", goalId);
    expect(harness.getState({ scopeKind: "company", scopeId: companyId, stateKey: briefStateKey(goalId) })).toEqual(locked);
  });

  it("records the authenticated user as creator", async () => {
    const thread = await harness.performAction<ChatThread>("createThread", { companyId }, {
      actor: { type: "user", userId: "user-1" }, companyId,
    });
    expect(thread.createdBy).toBe("user-1");
    expect((await createThread(harness)).createdBy).toBeNull();
  });

  it("records an authenticated agent actor as creator", async () => {
    const thread = await harness.performAction<ChatThread>("createThread", { companyId }, {
      actor: { type: "agent", agentId: "agent-actor" }, companyId,
    });
    expect(thread.createdBy).toBe("agent-actor");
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
    expect(await harness.getData("briefStatus", { companyId, goalId })).toBeNull();
    await createThread(harness, "grill", goalId);
    expect(await harness.getData("briefStatus", { companyId, goalId })).toMatchObject({ status: "pending" });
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
    expect(harness.activity.filter((entry) => entry.metadata?.event === "grill.awaiting_human")).toHaveLength(2);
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
