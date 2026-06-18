export interface CustomSlashCommand {
  name: string;
  description: string;
  type: "prompt" | "action";
  value: string;
}

export type ResolvedCommand =
  | { kind: "prompt"; prompt: string }
  | { kind: "action"; action: "grill" | "require_alignment" };

const VALID_COMMAND_NAME = /^[a-z0-9_-]+$/;
const ALLOWED_ACTIONS = new Set(["grill", "require_alignment"] as const);

export function normalizeCommandName(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (!VALID_COMMAND_NAME.test(normalized)) {
    throw new Error("Command names may contain only ASCII letters, digits, underscores, and hyphens");
  }
  return normalized;
}

function normalizeCommand(command: CustomSlashCommand): CustomSlashCommand {
  const name = normalizeCommandName(command.name);
  if (!command.description.trim()) throw new Error(`Command ${name} requires a description`);
  if (!command.value.trim()) throw new Error(`Command ${name} requires a value`);
  if (command.type !== "prompt" && command.type !== "action") {
    throw new Error(`Command ${name} has an unsupported type`);
  }
  if (command.type === "action" && !ALLOWED_ACTIONS.has(command.value as "grill" | "require_alignment")) {
    throw new Error(`Command ${name} has an unsupported action`);
  }
  return { ...command, name };
}

export function resolveCommand(command: CustomSlashCommand): ResolvedCommand {
  const normalized = normalizeCommand(command);
  if (normalized.type === "prompt") return { kind: "prompt", prompt: normalized.value };
  return { kind: "action", action: normalized.value as "grill" | "require_alignment" };
}

export function mergeCommands(
  builtIns: readonly CustomSlashCommand[],
  custom: readonly CustomSlashCommand[],
): CustomSlashCommand[] {
  const normalizedBuiltIns = builtIns.map(normalizeCommand);
  const normalizedCustom = custom.map(normalizeCommand);
  const lastCustomByName = new Map(normalizedCustom.map((command) => [command.name, command]));
  const builtInNames = new Set(normalizedBuiltIns.map((command) => command.name));

  const merged = normalizedBuiltIns.map(
    (command) => lastCustomByName.get(command.name) ?? command,
  );

  for (const command of normalizedCustom) {
    if (lastCustomByName.get(command.name) === command && !builtInNames.has(command.name)) {
      merged.push(command);
    }
  }

  return merged;
}
