/**
 * The Vue workbench's first host reads (ADR 0413 step B).
 *
 * The pages call `hostRead(method, params)` from `lib/host.ts`; the bridge is
 * the desktop shell's preload, and in its absence (engine-served page, browser
 * walkthrough) every call site must still have its `/api/...` fallback. These
 * are source contracts: the pages themselves are exercised by the browser
 * walkthrough, which runs without the bridge and therefore proves the fallback.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const host = read("services", "autotest", "ui", "src", "lib", "host.ts");
const rerunLib = read("services", "autotest", "ui", "src", "lib", "rerun.ts");
const home = read("services", "autotest", "ui", "src", "views", "Home.vue");
const overview = read("services", "autotest", "ui", "src", "views", "Overview.vue");
const layout = read("services", "autotest", "ui", "src", "views", "ProjectLayout.vue");
const cases = read("services", "autotest", "ui", "src", "views", "Cases.vue");
const scripts = read("services", "autotest", "ui", "src", "views", "Scripts.vue");
const editor = read("services", "autotest", "ui", "src", "views", "ScriptEditor.vue");
const knowledge = read("services", "autotest", "ui", "src", "views", "Knowledge.vue");
const requirementUpload = read(
  "services",
  "autotest",
  "ui",
  "src",
  "views",
  "RequirementUpload.vue",
);
const executionsPage = read("services", "autotest", "ui", "src", "views", "Executions.vue");
const defectsPage = read("services", "autotest", "ui", "src", "views", "Defects.vue");
const approvalsPage = read("services", "autotest", "ui", "src", "views", "Approvals.vue");
const reportsPage = read("services", "autotest", "ui", "src", "views", "Reports.vue");
const runsPage = read("services", "autotest", "ui", "src", "views", "Runs.vue");
const plansPage = read("services", "autotest", "ui", "src", "views", "Plans.vue");
const stagesPage = read("services", "autotest", "ui", "src", "views", "Stages.vue");
const pipelinePage = read("services", "autotest", "ui", "src", "views", "Pipeline.vue");
const dutContractPage = read("services", "autotest", "ui", "src", "views", "DutContract.vue");
const scriptEditorPage = read("services", "autotest", "ui", "src", "views", "ScriptEditor.vue");
const scriptsPage = read("services", "autotest", "ui", "src", "views", "Scripts.vue");
const executionDetailPage = read(
  "services",
  "autotest",
  "ui",
  "src",
  "views",
  "ExecutionDetail.vue",
);

test("hostRead answers null without the bridge and reads through it", () => {
  assert.match(host, /autotestHost/);
  assert.match(host, /typeof host\.read !== 'function'/);
  assert.match(host, /return null/);
  assert.match(host, /host\.read\(method, params\)/);
});

test("hostWrite and knowledgeWrite follow the same bridge-or-null rule for writes", () => {
  assert.match(host, /typeof host\.write !== 'function'/);
  assert.match(host, /host\.write\(method, params\)/);
  assert.match(host, /export function hostWrite<T>/);
  assert.match(host, /typeof host\.knowledge !== 'function'/);
  assert.match(host, /export function knowledgeWrite<T>/);
  // The shell's preload exposes the write exit on the same channel; main-side
  // keep-lists are pinned in electron/test/autotest-workbench-ipc.test.mjs.
  const preload = read("apps", "desktop", "electron", "preload", "autotest.ts");
  assert.match(preload, /write:\s*\(method: string/);
});

test("the home page writes projects through the host write channel, keeping the routes as fallback", () => {
  assert.match(home, /hostWrite<any>\('autotest\.projects\.create'/);
  assert.match(home, /hostWrite<any>\('autotest\.projects\.update'/);
  assert.match(home, /hostWrite<any>\('autotest\.projects\.delete'/);
  assert.match(home, /fetch\('\/api\/projects', \{\s*method: 'POST'/);
  assert.match(home, /method: 'PATCH'/);
  assert.match(home, /method: 'DELETE'/);
});

test("case writes go through hostWriteOr with the case payload and the routes kept", () => {
  assert.match(cases, /hostWriteOr\('autotest\.cases\.create', \{ projectId, case: payload \}/);
  assert.match(cases, /hostWriteOr\('autotest\.cases\.update', \{ projectId, caseId: id, case: c \}/);
  assert.match(cases, /hostWriteOr\('autotest\.cases\.delete', \{ projectId, caseId: id \}/);
  // The run button is still the engine's (step D5 moves execution); the host
  // write + route pair now lives in lib/rerun.ts so all three pages share it.
  assert.match(cases, /from '@\/lib\/rerun'/);
  assert.match(rerunLib, /hostWriteOr<CaseRunResult>\(\s*'autotest\.cases\.run'/);
  assert.match(rerunLib, /\/cases\/\$\{caseId\}\/run/);
});

test("script create, save and bench writes go through the host, while check/gate stay on the engine", () => {
  assert.match(scripts, /hostWriteOr<any>\('autotest\.scripts\.create', \{ projectId, script: payload \}/);
  assert.match(editor, /hostWriteOr\('autotest\.scripts\.saveContent', \{ projectId, scriptId, content \}/);
  assert.match(editor, /hostWriteOr<any>\('autotest\.scripts\.setResources', \{ projectId, scriptId, resources: names \}/);
  // Static checks shell out to python/agent-browser facts; they stay until D4.
  assert.match(scripts, /\/scripts\/\$\{s\.id\}\/gate/);
  assert.match(editor, /\/scripts\/\$\{scriptId\}\/gate/);
});

test("knowledge document writes go through the knowledge bridge, keeping the routes as fallback", () => {
  assert.match(knowledge, /knowledgeWrite<any>\('knowledge\.documents\.patch'/);
  assert.match(knowledge, /knowledgeWrite<any>\('knowledge\.documents\.deleteBatch'/);
  assert.match(knowledge, /knowledgeWrite<any>\('knowledge\.documents\.uploadBatch'/);
  assert.match(knowledge, /knowledgeWrite<any>\('knowledge\.documents\.delete'/);
  assert.match(knowledge, /hasKnowledgeBridge\(\)/);
  assert.match(knowledge, /\/knowledge\/documents\/batch/);
  assert.match(requirementUpload, /knowledgeWrite<any>\('knowledge\.documents\.importFromSpecs'/);
  assert.match(requirementUpload, /\/knowledge\/documents\/from-specs/);
});

test("defect, approval and plan writes go through the host, while fire still needs the engine", () => {
  assert.match(defectsPage, /'autotest\.bugs\.update',\s*\{ projectId, bugId: bug\.id, status \}/);
  assert.match(defectsPage, /'autotest\.bugs\.updateStatus',\s*\{ projectId, status, ids: payload\.ids \}/);
  assert.match(approvalsPage, /'autotest\.pending\.decide',\s*\{ projectId, runId: item\.run_id, decisionId: item\.id, answer \}/);
  assert.match(runsPage, /'autotest\.pending\.decide',\s*\{ projectId, runId, decisionId, answer \}/);
  assert.match(plansPage, /'autotest\.plans\.create',\s*\{ projectId, plan: payload \}/);
  // Firing a plan runs cases — that write waits for the executor (step D5).
  assert.match(plansPage, /\/plans\/\$\{plan\.id\}\/fire\?manual=true/);
});

test("forwarded engine calls (check, gate, prompts, adapters) go through the host too", () => {
  assert.match(scriptsPage, /'autotest\.scripts\.check',\s*\{ projectId, scriptId: s\.id \}/);
  assert.match(scriptsPage, /'autotest\.scripts\.gate',\s*\{ projectId, scriptId: s\.id \}/);
  assert.match(scriptEditorPage, /'autotest\.scripts\.gate',\s*\{ projectId, scriptId \}/);
  assert.match(stagesPage, /'autotest\.prompts\.save',\s*\{ projectId, stage, body: bodyText \}/);
  assert.match(stagesPage, /'autotest\.stages\.saveAdapter',\s*\{ projectId, stage: stage\.stage, adapter \}/);
  assert.match(stagesPage, /'autotest\.stages\.saveManual',\s*\{ projectId, stage: stage\.stage, payload \}/);
});

test("pipeline stages and the DUT contract go through the host, with the route kept as fallback", () => {
  assert.match(pipelinePage, /'autotest\.workflow\.prdParse'/);
  assert.match(pipelinePage, /'autotest\.workflow\.caseDesign'/);
  assert.match(pipelinePage, /'autotest\.workflow\.caseReview'/);
  assert.match(pipelinePage, /'autotest\.workflow\.scriptAuthor'/);
  assert.match(pipelinePage, /'knowledge\.documents\.importFromSpecs',\s*\{\s*projectId,/);
  assert.match(dutContractPage, /'autotest\.workflow\.saveDutContract',\s*\{ projectId, body: payload \}/);
});

test("the requirement page uploads and deletes through the host write channel, with multipart fallback", () => {
  assert.match(requirementUpload, /hasHostWrite\(\)/);
  assert.match(requirementUpload, /hostWrite<\{ filename: string \}>\('autotest\.requirements\.upload'/);
  assert.match(requirementUpload, /hostWrite<any>\('autotest\.requirements\.delete'/);
  assert.match(requirementUpload, /contentBase64/);
  assert.match(requirementUpload, /readBase64\(file\)/);
  assert.match(requirementUpload, /\/api\/projects\/\$\{projectId\}\/requirements\/upload/);
});

test("the home page reads the project list and its counts from the host, with route fallbacks", () => {
  assert.match(home, /hostRead<\{ projects\?: any\[\] \}>\(\s*'autotest\.projects\.list'/);
  assert.match(home, /fetch\('\/api\/projects'\)/);
  assert.match(home, /hostRead<Stats>\('autotest\.projects\.caseStats', \{ projectId: p\.id \}\)/);
  assert.match(home, /fetch\(`\/api\/projects\/\$\{p\.id\}\/case-stats`\)/);
});

test("the overview reads stats, scripts and runs from the host, and keeps the engine routes for the rest", () => {
  assert.match(overview, /getHostJson\('autotest\.projects\.caseStats', \{ projectId \}, `\$\{base\}\/case-stats`\)/);
  assert.match(overview, /getHostJson\('autotest\.scripts\.list', \{ projectId \}, `\$\{base\}\/scripts`\)/);
  assert.match(
    overview,
    /getHostJson\('autotest\.runs\.list', \{ projectId, limit: 10 \}, `\$\{base\}\/workflow\/runs\?limit=10`\)/,
  );
  // Reads the host does not answer yet keep their fetch.
  for (const path of ["executions", "workflow/bugs?limit=200", "workflow/pending?limit=200", "env-status"]) {
    assert.ok(overview.includes(`getJson(\`\${base}/${path}\`)`) || overview.includes("${base}/" + path), path);
  }
  // getHostJson falls back to the route when the bridge is absent.
  assert.match(overview, /const host = hostRead<any>\(method, params\)/);
  assert.match(overview, /if \(host\) return host/);
});

test("the project layout reads the project name and the run list from the host", () => {
  assert.match(layout, /hostRead<\{ projects\?: any\[\] \}>\(\s*'autotest\.projects\.list'/);
  assert.match(layout, /hostRead<any>\('autotest\.runs\.list', \{ projectId: pid, limit: 50 \}\)/);
  // The documents list is a host read now, with the route as fallback.
  assert.match(layout, /knowledgeRead<any>\('knowledge\.documents\.list', \{\s*scope: 'project',\s*projectId: pid,/);
  assert.match(layout, /fetch\(`\/api\/projects\/\$\{pid\}\/knowledge\/documents`\)/);
});

test("knowledgeRead is the bridge's knowledge exit, null without it", () => {
  assert.match(host, /typeof host\.knowledge !== 'function'/);
  assert.match(host, /host\.knowledge\(method, params\)/);
});

test("the knowledge pages read documents, stats and search results from the host", () => {
  assert.match(knowledge, /knowledgeRead<any>\('knowledge\.documents\.list', \{\s*scope: 'project',\s*projectId,/);
  assert.match(knowledge, /fetch\(`\/api\/projects\/\$\{projectId\}\/knowledge\/documents`\)/);
  assert.match(knowledge, /knowledgeRead<any>\('knowledge\.documents\.stats', \{\s*scope: 'project',\s*projectId,/);
  assert.match(knowledge, /knowledgeRead<any>\('knowledge\.records\.search', \{\s*scope: 'project',/);
  assert.match(knowledge, /fetch\(`\/api\/projects\/\$\{projectId\}\/workflow\/knowledge\/search\?\$\{qs\.toString\(\)\}`\)/);
  // The verified locator library is a host read too, with the route as fallback.
  assert.match(knowledge, /knowledgeRead<any>\('knowledge\.recipe\.locators', \{\s*scope: 'project',\s*projectId,/);
  assert.match(knowledge, /fetch\(`\/api\/projects\/\$\{projectId\}\/recipe\/locators`\)/);
  // Writes stay on the engine.
  assert.match(knowledge, /delete-batch/);
});

test("the cases page reads one case and its execution history from the host", () => {
  assert.match(
    cases,
    /hostRead<any>\('autotest\.cases\.get', \{ projectId, caseId: String\(c\.id\) \}\)/,
  );
  assert.match(cases, /fetch\(`\/api\/projects\/\$\{projectId\}\/cases\/\$\{c\.id\}`\)/);
  assert.match(
    cases,
    /hostRead<any>\('autotest\.cases\.history', \{\s*projectId,\s*caseId: String\(caseId\),\s*limit: 10,\s*\}\)/,
  );
  assert.match(
    cases,
    /fetch\(`\/api\/projects\/\$\{projectId\}\/cases\/\$\{caseId\}\/executions\?limit=10`\)/,
  );
  // Mutations of a case (favorite, edit, copy, delete) stay on the engine;
  // running one goes through the shared lib/rerun helper.
  assert.match(cases, /method: 'DELETE'/);
  assert.match(cases, /from '@\/lib\/rerun'/);
  assert.match(rerunLib, /\/cases\/\$\{caseId\}\/run/);
  // The requirement upload page reads the same document list from the host.
  assert.match(requirementUpload, /knowledgeRead<any>\('knowledge\.documents\.list', \{\s*scope: 'project',\s*projectId,/);
  assert.match(requirementUpload, /fetch\(`\/api\/projects\/\$\{projectId\}\/knowledge\/documents`\)/);
});

test("the cases page and both script pages read their lists from the host, with route fallbacks", () => {
  // Cases page: the list carries the assertion and exception totals.
  assert.match(cases, /hostRead<any>\('autotest\.cases\.list', \{ projectId \}\)/);
  assert.match(cases, /fetch\(`\/api\/projects\/\$\{projectId\}\/cases`\)/);
  assert.match(cases, /hostRead<any>\('autotest\.scripts\.list', \{ projectId \}\)/);
  assert.ok((cases.match(/fetch\(`\/api\/projects\/\$\{projectId\}\/scripts`\)/g) || []).length === 1);
  // Scripts page: coverage totals come from the same answer.
  assert.match(scripts, /hostRead<any>\('autotest\.scripts\.list', \{ projectId \}\)/);
  assert.match(scripts, /fetch\(`\/api\/projects\/\$\{projectId\}\/scripts`\)/);
  assert.match(scripts, /data\.asserted_total/);
  // Editor: the workspace URI comes from the same answer.
  assert.match(editor, /hostRead<any>\('autotest\.scripts\.list', \{ projectId \}\)/);
  assert.match(editor, /fetch\(`\/api\/projects\/\$\{projectId\}\/scripts`\)/);
  assert.match(editor, /data\.workspace_uri/);
});

test("the execution list is a host read on both pages that show it", () => {
  // Overview: one more getHostJson entry, the route kept as fallback.
  assert.match(
    overview,
    /getHostJson\('autotest\.executions\.list', \{ projectId \}, `\$\{base\}\/executions`\)/,
  );
  assert.match(overview, /const host = hostRead<any>\(method, params\)/);
  // Executions page: hostRead with the bare `{ executions }` shape.
  assert.match(executionsPage, /hostRead<any>\('autotest\.executions\.list', \{ projectId \}\)/);
  assert.match(executionsPage, /fetch\(`\/api\/projects\/\$\{projectId\}\/executions`\)/);
  assert.match(executionsPage, /executions\.value = data\.executions \|\| \[\]/);
});

test("the bug list is a host read on the overview and the defects page", () => {
  assert.match(
    overview,
    /getHostJson\('autotest\.bugs\.list', \{ projectId, limit: 200 \}, `\$\{base\}\/workflow\/bugs\?limit=200`\)/,
  );
  assert.match(defectsPage, /hostRead<any>\('autotest\.bugs\.list', \{\s*projectId,/);
  assert.match(defectsPage, /fetch\(`\/api\/projects\/\$\{projectId\}\/workflow\/bugs\?\$\{qs\.toString\(\)\}`\)/);
  // Status mutations stay on the engine.
  assert.match(defectsPage, /workflow\/bugs\/\$\{bug\.id\}`/);
  assert.match(defectsPage, /workflow\/bugs\/status`/);
});

test("the pending approval list is a host read on the overview and the approvals page", () => {
  assert.match(
    overview,
    /getHostJson\('autotest\.pending\.list', \{ projectId, limit: 200 \}, `\$\{base\}\/workflow\/pending\?limit=200`\)/,
  );
  assert.match(approvalsPage, /hostRead<any>\('autotest\.pending\.list', \{ projectId, limit: 200 \}\)/);
  assert.match(approvalsPage, /fetch\(`\/api\/projects\/\$\{projectId\}\/workflow\/pending\?limit=200`\)/);
  // Deciding on a card stays on the engine.
  assert.match(approvalsPage, /pending\/\$\{item\.id\}\/decide/);
});

test("the runs and reports pages read their run lists from the host", () => {
  for (const [name, source] of [
    ["runs", runsPage],
    ["reports", reportsPage],
  ]) {
    assert.match(source, /hostRead<any>\('autotest\.runs\.list', \{ projectId, limit: 50 \}\)/, name);
    assert.match(source, /fetch\(`\/api\/projects\/\$\{projectId\}\/workflow\/runs\?limit=50`\)/, name);
    assert.match(source, /body\?\.data\?\.runs \|\| \[\]/, name);
  }
  // The run detail is a host read on both entry points, with the route as
  // fallback.
  assert.match(runsPage, /hostRead<any>\('autotest\.runs\.get', \{ projectId, runId: id \}\)/);
  assert.ok(
    (runsPage.match(/fetch\(`\/api\/projects\/\$\{projectId\}\/workflow\/runs\/\$\{id\}`\)/g) || [])
      .length === 2,
    "detail and refresh keep their route fallback",
  );
  // The report body is a host read on both pages, with the route as fallback.
  assert.match(runsPage, /hostRead<any>\('autotest\.runs\.reportContent', \{ projectId, runId: id \}\)/);
  assert.match(reportsPage, /hostRead<any>\('autotest\.runs\.reportContent', \{\s*projectId,\s*runId: run\.id,\s*\}\)/);
  assert.ok(reportsPage.includes("workflow/runs/${run.id}/report-content"), "reports fallback kept");
  assert.ok(runsPage.includes("workflow/runs/${id}/report-content"), "runs fallback kept");
  // Deciding a card and executing a run stay on the engine.
  assert.match(runsPage, /\/decide`/);
  assert.match(runsPage, /\/execute`/);
});

test("the execution detail reads the execution and its events from the host", () => {
  assert.match(
    executionDetailPage,
    /hostRead<any>\('autotest\.executions\.get', \{\s*projectId,\s*executionId: Number\(executionId\.value\),\s*\}\)/,
  );
  assert.match(
    executionDetailPage,
    /fetch\(`\/api\/projects\/\$\{projectId\}\/executions\/\$\{executionId\.value\}`\)/,
  );
  assert.match(executionDetailPage, /execution\.value = data\.execution \?\? null/);
  assert.match(executionDetailPage, /events\.value = data\.events \?\? \[\]/);
  // Rerunning the case stays on the engine (through lib/rerun) and cancelling
  // the execution stays on the engine.
  assert.match(executionDetailPage, /from '@\/lib\/rerun'/);
  assert.match(rerunLib, /\/cases\/\$\{caseId\}\/run/);
  assert.match(executionDetailPage, /\/cancel`/);
});

test("the execution detail test still pins rerun and cancel on the engine", () => {
  assert.match(executionDetailPage, /\/cancel`/);
});

test("the environment status is a host read and the offline guard yields to the shell", () => {
  // ADR 0413 step D6: the footer and the settings modal no longer ask the
  // engine's `/env-status`; the host answers the same probe shape.
  assert.match(
    overview,
    /getHostJson\('autotest\.env\.status', \{ projectId \}, `\$\{base\}\/env-status`\)/,
  );
  assert.match(
    layout,
    /hostRead<Record<string, \{ ok: boolean; label: string \}>>\('autotest\.env\.status', \{\s*projectId: pid,/,
  );
  assert.match(layout, /hostRead<Record<string, any>>\('autotest\.env\.status', \{ projectId \}\)/);
  const guard = read("services", "autotest", "ui", "src", "components", "backend-guard.vue");
  assert.match(guard, /hasHostBridge\(\)/);
  assert.match(guard, /if \(hasHostBridge\(\)\) return/);
  assert.match(host, /export function hasHostBridge\(\): boolean/);
});
