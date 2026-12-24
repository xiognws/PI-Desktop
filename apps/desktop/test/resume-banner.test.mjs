/**
 * The offer the previous run's unfinished turns get.
 *
 * The failure this file guards is the card that outlives its own decision: a
 * countdown that resumes anyway, and disabled answers while the resume queue
 * runs, leave the user staring at a notice they cannot dismiss for as long as a
 * resumed turn keeps going. What the user sees is everything here — both
 * answers present, enabled, and no countdown — so the assertions are on the
 * rendered markup through the real component and the real locale.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

let runtime;

async function loadRuntime() {
  if (runtime) return runtime;
  const server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { ResumeNotice } = await server.ssrLoadModule("/src/components/ResumeNotice.tsx");
  const i18n = createInstance();
  await i18n.init({
    lng: "zh-CN",
    resources: { "zh-CN": { translation: catalogs["zh-CN"] } },
  });
  runtime = { server, ResumeNotice, i18n };
  return runtime;
}

test.after(async () => {
  await runtime?.server.close();
});

async function renderOffer(count) {
  const { ResumeNotice, i18n } = await loadRuntime();
  const clicks = [];
  return {
    clicks,
    html: renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ResumeNotice, {
          count,
          onResume: () => clicks.push("resume"),
          onDecline: () => clicks.push("decline"),
        }),
      ),
    ),
  };
}

test("the offer names the count and offers both answers", async () => {
  const { html } = await renderOffer(1);
  assert.match(html, /role="status"/, "the offer announces itself politely");
  assert.match(html, /data-resume-state="offered"/);
  assert.match(html, /有未完成的任务/);
  assert.match(html, /关闭时有 1 个会话仍在运行/);
  assert.match(html, /立即继续/);
  assert.match(html, /忽略/);
});

test("neither answer is ever disabled, so the card cannot trap the user", async () => {
  const { html } = await renderOffer(3);
  assert.doesNotMatch(html, /disabled/, "no answer — button or close — may be locked while something else runs");
});

test("the offer carries no countdown, because nothing resumes on its own", async () => {
  const { html } = await renderOffer(2);
  assert.doesNotMatch(html, /秒后|倒计时|正在继续/);
  assert.match(html, /关闭时有 2 个会话仍在运行，继续后逐个恢复/);
});


test("auto-resume is wired: the banner starts the queue on its own and acknowledges only the started ids", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const banner = readFileSync(
    join(HERE, "..", "src", "components", "ResumeBanner.tsx"),
    "utf8",
  );
  // The setting on means the queue runs without an answer: the offer is fed
  // straight into the resume queue, not set as UI state.
  assert.match(banner, /choice === "auto"/);
  assert.match(banner, /void resumeOffer\(pending\)/);
  // The queue's outcome is acknowledged per started session, never the whole
  // journal: a failed candidate must survive to the next start.
  assert.match(banner, /startedSessionIds\(report\)/);
  assert.match(banner, /acknowledgeStartupResume\(started\)/);
  // Declining the offer is the one place the whole journal is cleared: the
  // acknowledgement goes out with no ids, not the per-started-session one.
  assert.match(banner, /acknowledgeStartupResume\(\)\.catch/);
  assert.doesNotMatch(banner, /秒后|倒计时/, "no countdown text in the banner");
});
