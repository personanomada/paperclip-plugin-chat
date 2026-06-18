import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "paperclip-chat";
const PLUGIN_VERSION = "0.1.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Chat",
  description:
    "Multi-adapter AI chat for Paperclip. Supports Claude, Codex, and OpenCode with real-time streaming, session persistence, and tool visibility.",
  author: "Paperclip",
  categories: ["workspace", "ui"],
  capabilities: [
    // UI
    "ui.page.register",
    "ui.sidebar.register",
    // Agent sessions (streaming chat)
    "agent.sessions.create",
    "agent.sessions.list",
    "agent.sessions.send",
    "agent.sessions.close",
    // Read agents for adapter/model discovery
    "agents.read",
    // Plugin state for thread/message persistence
    "plugin.state.read",
    "plugin.state.write",
    // Activity logging
    "activity.log.write",
    // Planning coordination
    "events.subscribe",
    "events.emit",
    "goals.read",
    "goals.update",
    "issues.read",
    "agent.tools.register",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },

  // Plugin-level config schema (operator-editable)
  instanceConfigSchema: {
    type: "object",
    properties: {
      defaultAdapterType: {
        type: "string",
        title: "Default Adapter",
        description: "Which adapter to use by default for new threads",
        default: "claude_local",
        enum: ["claude_local", "codex_local", "opencode_local"],
      },
      systemPromptOverride: {
        type: "string",
        title: "System Prompt Override",
        description: "Custom system prompt appended to all chat sessions (optional)",
        default: "",
      },
      planningAgentId: {
        type: "string",
        title: "Planning Agent ID",
        description: "Exact agent ID to use for planning when available",
        default: "",
      },
      planningAgentRole: {
        type: "string",
        title: "Planning Agent Role",
        description: "Agent role to use for planning when available",
        default: "",
      },
      alignmentLabelId: {
        type: "string",
        title: "Alignment Label ID",
        description: "Issue label ID used to mark alignment requirements",
        default: "",
      },
      customCommands: {
        type: "array",
        title: "Custom Commands",
        description: "Additional slash commands available in chat.",
        default: [],
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            type: { type: "string", enum: ["prompt", "action"] },
            value: { type: "string" },
          },
          required: ["name", "description", "type", "value"],
          additionalProperties: false,
        },
      },
    },
  },

  tools: [
    {
      name: "check_brief_status",
      displayName: "Check Brief Status",
      description: "Check whether a goal has an aligned and locked planning brief.",
      parametersSchema: {
        type: "object",
        properties: { goalId: { type: "string" } },
        required: ["goalId"],
        additionalProperties: false,
      },
    },
  ],

  launchers: [
    {
      id: "chat-nav",
      displayName: "Chat",
      description: "Open the AI chat page",
      placementZone: "sidebar",
      action: {
        type: "navigate",
        target: "plugins/paperclip-chat",
      },
    },
  ],

  ui: {
    slots: [
      {
        type: "page",
        id: "chat-page",
        displayName: "Chat",
        exportName: "ChatPage",
      },
      {
        type: "sidebarPanel",
        id: "chat-sidebar",
        displayName: "Chat",
        exportName: "ChatSidebarPanel",
      },
    ],
  },
};

export default manifest;
