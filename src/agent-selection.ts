import type { Agent } from "@paperclipai/plugin-sdk";

export interface PlanningAgentConfig {
  planningAgentId?: string;
  planningAgentRole?: string;
}

export function selectPlanningAgent(
  agents: readonly Agent[],
  adapterType: string,
  config: PlanningAgentConfig,
): Agent | null {
  const compatible = agents.filter(
    (agent) => agent.adapterType === adapterType && agent.status !== "terminated",
  );

  if (compatible.length === 0) return null;

  const configuredId = config.planningAgentId?.trim();
  if (configuredId) {
    const configuredAgent = compatible.find((agent) => agent.id === configuredId);
    if (configuredAgent) return configuredAgent;
  }

  const configuredRole = config.planningAgentRole?.trim();
  if (configuredRole) {
    const configuredAgent = compatible.find((agent) => agent.role === configuredRole);
    if (configuredAgent) return configuredAgent;
  }

  return (
    compatible.find((agent) => agent.name === "Chat Assistant") ??
    compatible.find((agent) => agent.role === "general") ??
    compatible[0]
  );
}
