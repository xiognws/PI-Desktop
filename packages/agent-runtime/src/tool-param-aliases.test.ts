import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { prepareAliasedToolArguments } from "./tool-param-aliases.js";

// Guards the `prepareArguments` seam (D699): the advertised schema keeps an
// aliased argument optional so every spelling validates (D273), and the seam is
// what rejects a call that sent no spelling at all — before `execute`, as a
// schema error the model can act on.

function readTool(): Tool {
  return {
    name: "Read",
    description: "Read a file",
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      file_path: Type.Optional(Type.String()),
      filepath: Type.Optional(Type.String()),
      filePath: Type.Optional(Type.String()),
      filename: Type.Optional(Type.String()),
      fileName: Type.Optional(Type.String()),
      file: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Number()),
    }),
  } as unknown as Tool;
}

function grepTool(): Tool {
  return {
    name: "Grep",
    description: "Search file contents",
    parameters: Type.Object({
      pattern: Type.Optional(Type.String()),
      query: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
    }),
  } as unknown as Tool;
}

function prepare(tool: Tool, args: unknown): unknown {
  const hook = prepareAliasedToolArguments(
    tool.name,
    tool,
    validateToolArguments as (tool: unknown, toolCall: unknown) => unknown,
  );
  return hook(args);
}

describe("prepareAliasedToolArguments", () => {
  it("fails a call that sent no spelling of the aliased argument", () => {
    // The advertised schema alone accepts this: `path` is optional there.
    expect(() => validateToolArguments(readTool(), {
      type: "toolCall",
      id: "c1",
      name: "Read",
      arguments: { limit: 120 },
    } as unknown as ToolCall)).not.toThrow();

    expect(() => prepare(readTool(), { limit: 120 })).toThrow(
      /Validation failed for tool "Read"[\s\S]*path[\s\S]*Received arguments/,
    );
    expect(() => prepare(grepTool(), { path: "src" })).toThrow(
      /Validation failed for tool "Grep"/,
    );
  });

  it("accepts every spelling and leaves the arguments unfolded", () => {
    for (const spelling of [
      "path",
      "file_path",
      "filepath",
      "filePath",
      "filename",
      "fileName",
      "file",
    ]) {
      expect(prepare(readTool(), { [spelling]: "src/a.ts", limit: 10 })).toMatchObject({
        [spelling]: "src/a.ts",
        limit: 10,
      });
    }
    expect(prepare(grepTool(), { query: "foo", path: "src" })).toMatchObject({
      query: "foo",
      path: "src",
    });
  });

  it("leaves arguments that are not an object to the tool's own execute", () => {
    expect(prepare(readTool(), null)).toBeNull();
    expect(prepare(readTool(), "src/a.ts")).toBe("src/a.ts");
    expect(prepare(readTool(), [1, 2])).toEqual([1, 2]);
  });

  it("does not validate tools without aliased arguments", () => {
    const bash = {
      name: "Bash",
      description: "Run a command",
      parameters: Type.Object({ command: Type.String() }),
    } as unknown as Tool;
    expect(prepare(bash, {})).toEqual({});
  });

  it("leaves an empty argument object to pi's own argumentsError report", () => {
    // pi-agent-core passes `{}` when the model's argument text was not a valid
    // JSON object; its validation quotes that raw text, which is more use to
    // the model than a bare "missing argument".
    expect(prepare(readTool(), {})).toEqual({});
  });

  it("keeps the provider-facing schema free of the validation-only anyOf", () => {
    const tool = readTool();
    prepare(tool, { path: "src/a.ts" });
    expect((tool.parameters as { anyOf?: unknown }).anyOf).toBeUndefined();
  });
});
