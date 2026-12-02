import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-workspace/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * The turn's work renders inline, Qoder-style: no single top-level disclosure
 * swallowing the narration. These cases check the shape the turn now draws -
 * narration first, each tool batch as its own one-line group, then the answer -
 * and that a grouped batch still states its composition and call count.
 */

const tool = (id, name, offsetSeconds, extra = {}) => ({
  id,
  role: "tool",
  content: "",
  toolName: name,
  createdAt: `2026-09-17T00:00:${String(offsetSeconds).padStart(2, "0")}.000Z`,
  toolStatus: "success",
  toolResult: { details: {} },
  ...extra,
});

const message = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  status: "complete",
  createdAt: `2026-09-17T00:00:0${role === "user" ? 0 : 8}.000Z`,
  ...extra,
});

test("the turn renders its narration and tool batches inline, answer last", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn } = await server.ssrLoadModule(
      "/src/features/chat/transcript/AssistantTurn.tsx",
    );
    const { SlotSessionProvider } = await server.ssrLoadModule(
      "/src/plugins/renderer-slots/use-slots.tsx",
    );
    const { buildTranscriptEntries } = await server.ssrLoadModule(
      "/src/lib/assistant-turns.ts",
    );
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (messages) => {
      const { entries } = buildTranscriptEntries(messages);
      const turn = entries.find((entry) => entry.kind === "assistant-turn");
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            SlotSessionProvider,
            { sessionId: "fixture" },
            createElement(AssistantTurn, { entry: turn, isActive: false }),
          ),
        ),
      );
    };

    const html = render([
      message("user", "user", "Do it"),
      message("intro", "assistant", "Inspecting the code."),
      tool("read", "Read", 1),
      tool("grep", "Grep", 2),
      message("progress", "assistant", "Now checking the styles."),
      tool("bash", "Bash", 3, { toolArgs: { command: "rg -n foo src" } }),
      message("final", "assistant", "Done."),
    ]);

    // The narration is in the flow inside `.turn-narration`, not behind a fold.
    assert.match(html, /class="turn-narration"/);
    assert.match(html, /Inspecting the code\./);
    assert.match(html, /Now checking the styles\./);
    // No top-level process disclosure survives: no `turn-process` header row.
    assert.doesNotMatch(html, /class="turn-process/);
    assert.doesNotMatch(html, /turn-process-body/);
    // Narration comes before the answer, and the answer stays primary ink.
    assert.ok(
      html.indexOf("Inspecting the code.") < html.indexOf("Done."),
      "narration must precede the answer",
    );
    assert.ok(
      html.indexOf('class="turn-narration"') < html.indexOf("Now checking the styles."),
      "the narration wrapper precedes its progress paragraph",
    );
    // A two-tool batch draws its own group header with the operation count.
    assert.match(html, /class="process-activity-group[^"]*"/);
    assert.match(html, /tool-activity-ops/);
  } finally {
    await server.close();
  }
});
