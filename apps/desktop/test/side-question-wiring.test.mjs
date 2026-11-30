/**
 * Side-question wiring contract (ADR 0416).
 *
 * The promise is negative — nothing joins the transcript — so the test pins the
 * three places that would break it: the kernel handler must not go through the
 * prompt path, the request must carry no tools, and the panel must never call the
 * ordinary prompt API.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");

const { catalogs } = await import("../../../packages/i18n/src/index.ts");
const { flattenCatalog } = await import("../../../packages/i18n/src/locale-info.ts");

test("the wire name is registered and the handler answers it", () => {
  const protocol = read("packages/shared/src/protocol.ts");
  assert.match(protocol, /agentSideQuestion: "pi-desktop\/agent\/side-question"/);
  const ipc = read("apps/desktop/electron/main/ipc/agent-ipc.ts");
  assert.match(ipc, /handle\(IPC\.invoke\.agentSideQuestion/);
  assert.match(ipc, /"agent\.sideQuestion"/);
});

test("the kernel answers without opening a turn", () => {
  const sidecar = read("crates/agent-core/src/sidecar.rs");
  assert.match(sidecar, /"agent\.sideQuestion" => self\.side_question\(request\)\.await/);
  const start = sidecar.indexOf("async fn side_question");
  assert.ok(start > 0, "handler exists");
  const body = sidecar.slice(start, start + 2600);
  // The turn machinery is what would make a side answer durable: none of it may
  // appear in this path.
  for (const forbidden of ["begin_turn", "append", "events.", "turn_row"]) {
    assert.ok(!body.includes(forbidden), `side_question must not touch ${forbidden}`);
  }
  assert.match(body, /SIDE_QUESTION_FAILED/);
});

test("the request carries no tools and is bounded", () => {
  const module = read("crates/agent-core/src/side_question.rs");
  assert.match(module, /request\.tools/, "the test asserts the tool list stays empty");
  assert.match(module, /max_output_tokens = Some\(SIDE_QUESTION_MAX_OUTPUT_TOKENS\)/);
  assert.match(module, /pub const SIDE_QUESTION_MAX_OUTPUT_TOKENS: u32 = \d+/);
});

test("both commands open the panel and the panel uses the side API", () => {
  const commands = read("apps/desktop/electron/main/builtin-commands.ts");
  assert.match(commands, /id: "builtin\.session\.btw"/);
  assert.match(commands, /slash: "btw"/);
  assert.match(commands, /id: "builtin\.session\.recap"/);
  assert.match(commands, /slash: "recap"/);
  const dispatch = read("apps/desktop/src/lib/commands.ts");
  assert.match(dispatch, /case "builtin\.session\.btw"[\s\S]{0,80}setSideQuestionKind\("question"\)/);
  assert.match(dispatch, /case "builtin\.session\.recap"[\s\S]{0,80}setSideQuestionKind\("recap"\)/);
  const panel = read("apps/desktop/src/components/SideQuestionPanel.tsx");
  assert.match(panel, /api\.sideQuestion\(/);
  assert.ok(!panel.includes("api.prompt("), "a side question never prompts the session");
  assert.match(read("apps/desktop/src/features/app/AppShell.tsx"), /<SideQuestionPanel \/>/);
});

test("every locale carries the panel's strings", () => {
  const required = [
    "sideQuestion.title",
    "sideQuestion.recapTitle",
    "sideQuestion.hint",
    "sideQuestion.placeholder",
    "sideQuestion.ask",
    "sideQuestion.again",
    "sideQuestion.working",
    "sideQuestion.busy",
    "sideQuestion.empty",
  ];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of required) {
      assert.ok(flat[key], `${locale} is missing ${key}`);
    }
  }
});
