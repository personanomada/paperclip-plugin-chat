import { describe, expect, it } from "vitest";

import manifest from "../src/manifest.js";
import {
  mergeCommands,
  normalizeCommandName,
  resolveCommand,
  type CustomSlashCommand,
} from "../src/commands.js";

function prompt(name: string, value = "Use this prompt."): CustomSlashCommand {
  return { name, description: `Description for ${name}`, type: "prompt", value };
}

describe("normalizeCommandName", () => {
  it("trims and lowercases a valid name", () => {
    expect(normalizeCommandName("  Plan_Now-2  ")).toBe("plan_now-2");
  });

  it.each(["", "   ", "plan now", "plan/now", "plän", "plan.now"])(
    "rejects an empty or invalid name: %j",
    (name) => {
      expect(() => normalizeCommandName(name)).toThrow();
    },
  );

  it.each(["K", "Ｐlan"])("rejects a non-ASCII command name before lowercasing: %j", (name) => {
    expect(() => normalizeCommandName(name)).toThrow();
  });
});

describe("resolveCommand", () => {
  it("returns prompt values exactly", () => {
    expect(resolveCommand(prompt("plan", "  exact prompt\n"))).toEqual({
      kind: "prompt",
      prompt: "  exact prompt\n",
    });
  });

  it.each(["grill", "require_alignment"] as const)("resolves the allowed action %s", (action) => {
    expect(
      resolveCommand({ name: action, description: "Run action", type: "action", value: action }),
    ).toEqual({ kind: "action", action });
  });

  it("rejects unsupported actions", () => {
    expect(() =>
      resolveCommand({ name: "other", description: "Run action", type: "action", value: "other" }),
    ).toThrow();
  });

  it.each([
    { name: " ", description: "Description", type: "prompt", value: "Value" },
    { name: "valid", description: " ", type: "prompt", value: "Value" },
    { name: "valid", description: "Description", type: "prompt", value: " " },
  ] as CustomSlashCommand[])("rejects invalid command fields", (command) => {
    expect(() => resolveCommand(command)).toThrow();
  });
});

describe("mergeCommands", () => {
  it("normalizes valid names and preserves built-in then custom order", () => {
    expect(mergeCommands([prompt(" BUILT_IN ")], [prompt(" Custom-One ")]).map((c) => c.name)).toEqual([
      "built_in",
      "custom-one",
    ]);
  });

  it("replaces a built-in at its position using a normalized custom name", () => {
    const replacement = prompt(" GRILL ", "replacement");
    const result = mergeCommands([prompt("grill"), prompt("align")], [replacement]);

    expect(result).toEqual([{ ...replacement, name: "grill" }, prompt("align")]);
  });

  it("uses the last configured duplicate custom command", () => {
    const result = mergeCommands([], [prompt("Plan", "first"), prompt(" plan ", "last")]);

    expect(result).toEqual([{ ...prompt(" plan ", "last"), name: "plan" }]);
  });

  it("does not mutate either input", () => {
    const builtIns = [prompt(" BUILTIN ")];
    const custom = [prompt(" CUSTOM ")];
    const builtInsBefore = structuredClone(builtIns);
    const customBefore = structuredClone(custom);

    mergeCommands(builtIns, custom);

    expect(builtIns).toEqual(builtInsBefore);
    expect(custom).toEqual(customBefore);
  });

  it("rejects invalid entries", () => {
    expect(() => mergeCommands([], [prompt("not valid")])).toThrow();
    expect(() => mergeCommands([], [{ ...prompt("valid"), description: " " }])).toThrow();
  });
});

describe("manifest planning declarations", () => {
  it("declares every required capability while preserving existing capabilities", () => {
    expect(manifest.capabilities).toEqual(
      expect.arrayContaining([
        "ui.page.register",
        "ui.sidebar.register",
        "agent.sessions.create",
        "agent.sessions.list",
        "agent.sessions.send",
        "agent.sessions.close",
        "agents.read",
        "plugin.state.read",
        "plugin.state.write",
        "activity.log.write",
        "events.subscribe",
        "events.emit",
        "goals.read",
        "goals.update",
        "issues.read",
        "agent.tools.register",
      ]),
    );
  });

  it("declares the strict check_brief_status tool", () => {
    expect(manifest.tools).toEqual([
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
    ]);
  });

  it("declares planning and command instance configuration", () => {
    const schema = manifest.instanceConfigSchema as {
      properties: Record<string, Record<string, unknown>>;
    };

    for (const key of ["planningAgentId", "planningAgentRole", "alignmentLabelId"]) {
      expect(schema.properties[key]).toMatchObject({
        type: "string",
        title: expect.any(String),
        description: expect.any(String),
        default: "",
      });
    }

    expect(schema.properties.customCommands).toEqual({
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
    });
  });
});
