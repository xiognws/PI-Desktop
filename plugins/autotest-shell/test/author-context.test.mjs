/**
 * What the author tool hands the model, and what it hands it when the engine sends
 * no recipe book.
 *
 * Run from the repository root:
 *
 *   node --test plugins/autotest-shell/test/author-context.test.mjs
 *
 * Node strips the TypeScript itself; the sources import `./author-context.ts` with
 * the explicit extension, which is what both this runner and the sidecar's jiti
 * loader resolve.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  authorContextFromSteps,
  authorContextLogLine,
  composeAuthorMessage,
  readAuthorContext,
} from "../src/author-context.ts";

/**
 * A prompt shaped like the one `crates/autotest-core` renders: the cases block the
 * step already had, then task → contract → exemplars → rules
 * (`knowledge/author_context.rs` → `AuthorContext::render`). The section text is
 * placeholder; the character counts are measured from it, never typed in.
 */
const CASES_BLOCK = "## Cases\n\n1. VIN 读回应为 17 位（功能）\n\n";

const SECTION_TEXT = {
  task: ["Task", "为诊断读取补齐脚本：读出 VIN 并断言长度。\n"],
  contract: ["Contract", "```python\ndef read_vin(driver) -> str\n```\n"],
  exemplars: [
    "Exemplars",
    "```python\ndef test_read_vin(driver):\n    assert len(driver.read_vin()) == 17\n```\n",
  ],
  rules: ["Rules", "- 一条用例一个断言\n- 断言引用契约条款号\n"],
};

const SECTION_ORDER = ["task", "contract", "exemplars", "rules"];

function renderSection(name) {
  const [title, body] = SECTION_TEXT[name];
  return `## ${title}\n\n${body}`;
}

/**
 * The payload `crates/autotest-core` records for the author step, trimmed to what
 * the tool reads: `AuthorContext::summary` + `AuthorPrompt::step_payload`'s
 * `prompt_chars` and `prompt`.
 */
function authorStepPayload(overrides = {}) {
  const sections = SECTION_ORDER.map((name) => ({
    name,
    chars: renderSection(name).length,
    items: 1,
  }));
  const prompt = CASES_BLOCK + SECTION_ORDER.map(renderSection).join("");
  return {
    task_tag: "diag-read",
    budget_chars: 12000,
    chars: sections.reduce((sum, section) => sum + section.chars, 0),
    truncated: false,
    contract_entries: 1,
    exemplars: 1,
    rules: 1,
    sections,
    cases_chars: CASES_BLOCK.trimEnd().length,
    prompt_chars: prompt.length,
    prompt,
    ...overrides,
  };
}

/** The run document `GET /workflow/runs/:run_id` returns, step payload included. */
function runDocument(authorContext) {
  return {
    ok: true,
    data: {
      id: "run_1",
      stage: "authored",
      steps: [
        {
          seq: 1,
          tool: "autotest_case_design",
          status: "ok",
          payload: { case_total: 1 },
        },
        {
          seq: 2,
          tool: "autotest_script_author",
          status: "ok",
          payload: { scripts: [], author_context: authorContext },
        },
      ],
    },
  };
}

/** The text the tool has always returned, kept verbatim for comparison. */
const ORIGINAL_SUMMARY = [
  "生成 1 个脚本：",
  "test_vin.py（功能）",
  "下一步：autotest_run 投递执行。",
].join("\n");

test("author_context.prompt is prepended, in full, before the original summary", () => {
  const context = authorContextFromSteps(runDocument(authorStepPayload()).data.steps, "autotest_script_author");
  assert.ok(context, "the bundle is read from the newest author step");

  const message = composeAuthorMessage(context, ORIGINAL_SUMMARY);

  assert.ok(message.startsWith("## Cases"), "the recipe book is the first thing the model reads");
  assert.ok(message.includes(authorStepPayload().prompt), "the prompt is copied verbatim");
  assert.ok(message.endsWith(ORIGINAL_SUMMARY), "the previous content is untouched and still last");
  assert.ok(
    message.indexOf("## Contract") < message.indexOf(ORIGINAL_SUMMARY),
    "contract text precedes the step's own summary",
  );
  // The only characters added around the prompt are the blank line before the
  // original summary; nothing is trimmed or rewritten.
  assert.equal(message, `${authorStepPayload().prompt}\n\n${ORIGINAL_SUMMARY}`);
});

test("without author_context the result is byte-identical to the previous behaviour", () => {
  // Absent, null (the engine writes Null when assembly fails), and not an object.
  for (const payload of [{ scripts: [] }, { scripts: [], author_context: null }, { scripts: [], author_context: "x" }]) {
    const steps = [{ seq: 2, tool: "autotest_script_author", status: "ok", payload }];
    assert.equal(authorContextFromSteps(steps, "autotest_script_author"), null);
  }
  // A blank prompt is no prompt: prepending whitespace would still shift the text.
  assert.equal(readAuthorContext({ prompt: "   \n " }), null);
  assert.equal(readAuthorContext(undefined), null);
  // A step recorded by an engine that predates the field.
  assert.equal(
    authorContextFromSteps([{ tool: "autotest_script_author", payload: null }], "autotest_script_author"),
    null,
  );

  const message = composeAuthorMessage(null, ORIGINAL_SUMMARY);
  assert.equal(message, ORIGINAL_SUMMARY);
  assert.equal(message.length, ORIGINAL_SUMMARY.length);
});

test("a truncated bundle is still prepended, and the log line says so", () => {
  const kept = ["task", "contract", "exemplars"];
  const payload = authorStepPayload({
    truncated: true,
    sections: kept.map((name) => ({ name, chars: renderSection(name).length, items: 1 })),
    chars: kept.reduce((sum, name) => sum + renderSection(name).length, 0),
  });
  const context = authorContextFromSteps(runDocument(payload).data.steps, "autotest_script_author");
  assert.ok(context);
  assert.equal(context.truncated, true);
  assert.equal(context.sections.length, 3, "the dropped rules section is not reported as present");

  const message = composeAuthorMessage(context, ORIGINAL_SUMMARY);
  assert.ok(message.startsWith(CASES_BLOCK), "a truncated prompt is prepended all the same");
  assert.ok(message.endsWith(ORIGINAL_SUMMARY));

  const line = authorContextLogLine("proj-demo", context);
  assert.equal(
    line,
    `[autotest] author_context applied project=proj-demo task_tag=diag-read ` +
      `prompt_chars=${payload.prompt_chars} recipe_chars=${payload.chars} budget_chars=12000 ` +
      `sections=3 truncated=true`,
  );
  assert.equal(line.split("\n").length, 1, "one log line");
});

test("the author tool reads the step payload back and prepends it to its own result", async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "autotest-author-context-"));
  const runtimeFile = join(runtimeDir, "runtime.json");
  writeFileSync(runtimeFile, JSON.stringify({ port: 4310 }), "utf8");
  const previousRuntime = process.env.PI_AUTOTEST_RUNTIME;
  process.env.PI_AUTOTEST_RUNTIME = runtimeFile;

  const calls = [];
  const realFetch = globalThis.fetch;
  const authorContext = authorStepPayload();
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    calls.push({ url: target, method: init?.method ?? "GET" });
    if (target.endsWith("/workflow/script-author")) {
      return new Response(
        JSON.stringify({
          ok: true,
          summary: "生成 1 个 pytest 骨架",
          data: {
            run_id: "run_1",
            script_total: 1,
            scripts: [{ script_id: "script_1", name: "test_vin.py", case_type: "功能" }],
            prompt: "author-prompt.md",
          },
          refs: [{ kind: "run", id: "run_1" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/workflow/runs/run_1")) {
      return new Response(JSON.stringify(runDocument(authorContext)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ detail: "not stubbed" }), { status: 404 });
  };

  const logged = [];
  const realInfo = console.info;
  console.info = (line) => logged.push(String(line));

  try {
    const { default: register } = await import("../src/tools.ts");
    const tools = new Map();
    register({ registerTool: (tool) => tools.set(tool.name, tool) });
    const author = tools.get("autotest_script_author");
    assert.ok(author, "the author tool is still registered under its contract name");

    const result = await author.execute("call_1", { project_id: "proj-demo", run_id: "run_1" });
    const message = result.content[0].text;

    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url.replace(/^http:\/\/127\.0\.0\.1:4310/, "")}`),
      [
        "POST /api/projects/proj-demo/workflow/script-author",
        "GET /api/projects/proj-demo/workflow/runs/run_1",
      ],
    );
    assert.ok(message.startsWith(authorContext.prompt));
    assert.ok(message.endsWith(ORIGINAL_SUMMARY));
    // The output contract is unchanged: same single text part, same details.
    assert.equal(result.content.length, 1);
    assert.equal(result.isError, false);
    assert.equal(result.details.script_total, 1);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[autotest\] author_context applied .*task_tag=diag-read .*truncated=false$/);
  } finally {
    globalThis.fetch = realFetch;
    console.info = realInfo;
    if (previousRuntime === undefined) delete process.env.PI_AUTOTEST_RUNTIME;
    else process.env.PI_AUTOTEST_RUNTIME = previousRuntime;
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("a failed read-back keeps the tool working and logs why", async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "autotest-author-context-"));
  const runtimeFile = join(runtimeDir, "runtime.json");
  writeFileSync(runtimeFile, JSON.stringify({ port: 4311 }), "utf8");
  const previousRuntime = process.env.PI_AUTOTEST_RUNTIME;
  process.env.PI_AUTOTEST_RUNTIME = runtimeFile;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/workflow/script-author")) {
      return new Response(
        JSON.stringify({
          ok: true,
          summary: "生成 1 个 pytest 骨架",
          data: { run_id: "run_1", script_total: 1, scripts: [{ name: "test_vin.py", case_type: "功能" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ detail: "运行不存在: run_1" }), { status: 404 });
  };

  const warnings = [];
  const realWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));

  try {
    const { default: register } = await import("../src/tools.ts");
    const tools = new Map();
    register({ registerTool: (tool) => tools.set(tool.name, tool) });
    const result = await tools
      .get("autotest_script_author")
      .execute("call_2", { project_id: "proj-demo", run_id: "run_1" });

    assert.equal(result.isError, false, "a missing recipe book is not a tool failure");
    assert.equal(result.content[0].text, ORIGINAL_SUMMARY, "the previous answer is returned untouched");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[autotest\] author_context unavailable project=proj-demo run_id=run_1: /);
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    if (previousRuntime === undefined) delete process.env.PI_AUTOTEST_RUNTIME;
    else process.env.PI_AUTOTEST_RUNTIME = previousRuntime;
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});
