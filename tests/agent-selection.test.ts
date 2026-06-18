import { describe, expect, it } from "vitest";

import type { Agent } from "@paperclipai/plugin-sdk";
import { selectPlanningAgent } from "../src/agent-selection.js";

function agent(
  id: string,
  overrides: Partial<Pick<Agent, "adapterType" | "name" | "role" | "status">> = {},
): Agent {
  return {
    id,
    adapterType: "claude_local",
    name: `Agent ${id}`,
    role: "engineer",
    status: "active",
    ...overrides,
  } as Agent;
}

describe("selectPlanningAgent", () => {
  it("selects an exact configured agent ID first", () => {
    const agents = [
      agent("assistant", { name: "Chat Assistant", role: "general" }),
      agent("configured"),
    ];

    expect(
      selectPlanningAgent(agents, "claude_local", { planningAgentId: "configured" }),
    ).toBe(agents[1]);
  });

  it("selects an exact configured role when no configured ID matches", () => {
    const agents = [
      agent("assistant", { name: "Chat Assistant" }),
      agent("planner", { role: "designer" }),
    ];

    expect(
      selectPlanningAgent(agents, "claude_local", {
        planningAgentId: "stale",
        planningAgentRole: "designer",
      }),
    ).toBe(agents[1]);
  });

  it("falls back to the Chat Assistant name", () => {
    const agents = [agent("first"), agent("assistant", { name: "Chat Assistant" })];

    expect(selectPlanningAgent(agents, "claude_local", {})).toBe(agents[1]);
  });

  it("falls back to the general role", () => {
    const agents = [agent("first"), agent("general", { role: "general" })];

    expect(selectPlanningAgent(agents, "claude_local", {})).toBe(agents[1]);
  });

  it("falls back to the first compatible agent", () => {
    const agents = [agent("first"), agent("second")];

    expect(selectPlanningAgent(agents, "claude_local", {})).toBe(agents[0]);
  });

  it("ignores configured agents that are terminated or use another adapter", () => {
    const agents = [
      agent("terminated", { status: "terminated", name: "Chat Assistant" }),
      agent("other-adapter", { adapterType: "codex_local", role: "designer" }),
      agent("fallback", { role: "general" }),
    ];

    expect(
      selectPlanningAgent(agents, "claude_local", {
        planningAgentId: "terminated",
        planningAgentRole: "designer",
      }),
    ).toBe(agents[2]);
  });

  it("treats blank configuration values as absent", () => {
    const agents = [agent("first"), agent("assistant", { name: "Chat Assistant" })];

    expect(
      selectPlanningAgent(agents, "claude_local", {
        planningAgentId: "  ",
        planningAgentRole: "\t",
      }),
    ).toBe(agents[1]);
  });

  it("returns null when no compatible agent exists", () => {
    const agents = [
      agent("terminated", { status: "terminated" }),
      agent("other-adapter", { adapterType: "codex_local" }),
    ];

    expect(selectPlanningAgent(agents, "claude_local", {})).toBeNull();
  });

  it("does not mutate the input array", () => {
    const agents = [agent("first"), agent("assistant", { name: "Chat Assistant" })];
    const before = [...agents];

    selectPlanningAgent(agents, "claude_local", {});

    expect(agents).toEqual(before);
  });
});
