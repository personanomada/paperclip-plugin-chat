import type { GrillPayload } from "./grill-protocol.js";
import type { CustomSlashCommand } from "./commands.js";
import type { GoalBriefRecord } from "./grill-state.js";

/** A chat thread stored in plugin state */
export interface ChatThread {
  id: string;
  companyId: string;
  title: string;
  /** Agent session ID for resume */
  sessionId: string | null;
  /** Adapter type locked at creation */
  adapterType: string;
  /** Model used for this thread */
  model: string;
  status: "idle" | "running" | "error";
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  mode: "chat" | "grill";
  goalId: string | null;
}

/** A single chat message */
export interface ChatMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  content: string;
  metadata: ChatMessageMetadata | null;
  createdAt: string;
}

/** Structured metadata stored with assistant messages */
export interface ChatMessageMetadata {
  segments: ChatSegment[];
  grillPayloads?: GrillPayload[];
}

export interface GoalOption {
  id: string;
  title: string;
  status: string;
  description?: string;
}

export interface PluginChatConfig {
  planningAgentId: string;
  planningAgentRole: string;
  alignmentLabelId: string;
  customCommands: CustomSlashCommand[];
}

export interface BriefStatusView {
  record: GoalBriefRecord | null;
  notificationPending: boolean;
}

export type ChatSegment =
  | { kind: "text"; content: string }
  | { kind: "thinking"; content: string }
  | { kind: "tool"; name: string; input: unknown; result?: string; isError?: boolean };

/** Available adapter info returned to the UI */
export interface ChatAdapterInfo {
  type: string;
  label: string;
  available: boolean;
  models: { id: string; label: string }[];
}

/** Stream event pushed from worker to UI via SSE bridge */
export interface ChatStreamEvent {
  type:
    | "text"
    | "thinking"
    | "tool_use"
    | "tool_result"
    | "session_init"
    | "result"
    | "error"
    | "title_updated"
    | "done";
  text?: string;
  name?: string;
  input?: unknown;
  content?: string;
  isError?: boolean;
  sessionId?: string;
  toolUseId?: string;
  usage?: { input_tokens: number; output_tokens: number };
  costUsd?: number;
  title?: string;
}
