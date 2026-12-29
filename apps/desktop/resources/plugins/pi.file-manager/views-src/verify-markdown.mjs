/**
 * Markdown 渲染与链接白名单校验。
 *
 * 预览是「把文件内容变成界面」的路径，解析器写错了不会报错、只会静默显示错，
 * 所以这里通过真实 React (`renderToStaticMarkup`) 断言产出的 HTML 与链接激活路径。
 *
 * 用法：pnpm verify:markdown
 */

import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function loadModule() {
  const dir = mkdtempSync(join(tmpdir(), "pifm-md-"));
  const out = join(dir, "bundle.cjs");
  const src = join(process.cwd(), "src", "lib");

  try {
    await build({
      stdin: {
        contents:
          `import React from "react";\n` +
          `import { renderToStaticMarkup } from "react-dom/server";\n` +
          `import { MarkdownPreview, createLinkProps, markdownComponents } from ${JSON.stringify(join(src, "markdown.tsx"))};\n` +
          `export { MarkdownPreview, createLinkProps, markdownComponents };\n` +
          `export { isSafeLink } from ${JSON.stringify(join(src, "linkSafety.ts"))};\n` +
          `export { markdownImagePath, loadMarkdownImage } from ${JSON.stringify(join(src, "markdownImages.ts"))};\n` +
          `export { openExternalLink } from ${JSON.stringify(join(src, "externalLink.ts"))};\n` +
          `export function renderHtml(props: React.ComponentProps<typeof MarkdownPreview>) {\n` +
          `  return renderToStaticMarkup(React.createElement(MarkdownPreview, props));\n` +
          `}\n`,
        resolveDir: process.cwd(),
        loader: "tsx",
      },
      bundle: true,
      format: "cjs",
      platform: "node",
      jsx: "automatic",
      outfile: out,
      logLevel: "silent",
      external: [],
    });

    const mod = createRequire(import.meta.url)(out);
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function decodeHtml(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAnchors(html) {
  const anchors = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const attrs = match[1];
    const attr = (name) => {
      const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
      return m ? decodeHtml(m[1]) : undefined;
    };
    anchors.push({
      attrs,
      href: attr("href"),
      title: attr("title"),
      className: attr("class"),
      role: attr("role"),
      tabIndex: attr("tabindex"),
      innerHtml: match[2],
      text: decodeHtml(match[2].replace(/<[^>]+>/g, "")),
    });
  }
  return anchors;
}

function parseCheckboxes(html) {
  const boxes = [];
  for (const match of html.matchAll(/<input\b([^>]*)>/g)) {
    const attrs = match[1];
    boxes.push({
      type: attrs.match(/\btype="([^"]*)"/)?.[1],
      checked: /\bchecked(?:=""|\b)/.test(attrs),
      disabled: /\bdisabled(?:=""|\b)/.test(attrs),
    });
  }
  return boxes;
}

let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && detail ? `  → ${detail}` : ""}`);
};

const main = async () => {
  const { mod, cleanup } = await loadModule();
  const noop = () => {};

  try {
    // ── Component identity stability across renders (prevents remounting on theme toggle) ──
    check(
      typeof mod.markdownComponents?.a === "function" &&
        typeof mod.markdownComponents?.img === "function" &&
        typeof mod.markdownComponents?.pre === "function" &&
        typeof mod.markdownComponents?.table === "function",
      "Markdown custom components are hoisted to module scope",
    );

    const imageHtml = mod.renderHtml({
      text: "![figure](./images/fig-02.png)", base: "dark", onLink: noop,
      filePath: "notes/guide.md", workspacePath: "/synthetic/project",
    });
    check(
      imageHtml.includes('class="md-image"') && imageHtml.includes('title="./images/fig-02.png"') && imageHtml.includes("figure"),
      "Markdown image renders inline placeholder before async read",
      imageHtml,
    );
    for (const [source, expected] of [
      ["./images/fig-02.png", "notes/images/fig-02.png"],
      ["../fig%2002.png#anchor", "fig 02.png"],
      ["../图.png", "图.png"],
      ["../../outside.png", null], ["%2e%2e/%2e%2e/outside.png", null],
      ["https://example.com/image.png", null], ["//server/image.png", null],
      ["file:///tmp/image.png", null], ["C:\\image.png", null],
      ["data:image/png;base64,AA", null], ["javascript:alert(1)", null],
      ["%ZZ.png", null], ["image%00.png", null],
    ]) check(mod.markdownImagePath(source, "notes/guide.md") === expected, `image path: ${source}`);
    check(mod.markdownImagePath("fig.png", "/outside/guide.md") === null, "External documents cannot grant sibling reads");

    const previousWindow = globalThis.window;
    let reads = 0;
    let response = { ok: true, kind: "image", dataUri: "data:image/png;base64,AA==" };
    globalThis.window = { pluginBridge: { invoke: async (channel, payload) => {
      reads++;
      check(channel === "fm.read", "Images reuse the existing file read channel");
      check(JSON.stringify(payload) === JSON.stringify({ path: "notes/fig.png", workspacePath: "/synthetic/project" }), "Image reads retain the document root and never set external");
      return response;
    } } };
    try {
      check(await mod.loadMarkdownImage("fig.png", "notes/guide.md", "/synthetic/project") === response.dataUri, "Image bytes reach the inline renderer");
      for (const refused of [
        { ok: false, code: "PERMISSION_DENIED" }, { ok: true, kind: "tooLarge" },
        { ok: true, kind: "text", text: "private" },
        { ok: true, kind: "image", dataUri: "https://example.com/leak" },
      ]) {
        response = refused;
        check(await mod.loadMarkdownImage("fig.png", "notes/guide.md", "/synthetic/project") === null, "Unavailable or invalid images retain a placeholder");
      }
      const before = reads;
      await mod.loadMarkdownImage("../../outside.png", "notes/guide.md", "/synthetic/project");
      check(reads === before, "Escaping paths never reach the bridge");
      globalThis.window.pluginBridge.invoke = async () => { throw new Error("disconnected"); };
      check(await mod.loadMarkdownImage("fig.png", "notes/guide.md", "/synthetic/project") === null, "Disconnected bridge retains a placeholder");
    } finally {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }

    const fixture = mkdtempSync(join(tmpdir(), "pifm-markdown-images-"));
    const root = join(fixture, "project");
    const previousPi = globalThis.pi;
    const plugin = createRequire(import.meta.url)("../main.js");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    mkdirSync(join(root, "notes"), { recursive: true });
    mkdirSync(join(root, ".ssh"));
    const bareUrl = "https://example.com/x?y=1&z=2";
    writeFileSync(join(root, "notes/guide.md"), `![figure](../fig%2002.png)\n\nSee ${bareUrl}.`);
    writeFileSync(join(root, "fig 02.png"), png);
    writeFileSync(join(root, ".ssh/secret.png"), png);
    writeFileSync(join(fixture, "outside.png"), png);
    const escapeImage = process.platform === "win32" ? "escape/outside.png" : "escape.png";
    if (process.platform === "win32") symlinkSync(fixture, join(root, "escape"), "junction");
    else symlinkSync(join(fixture, "outside.png"), join(root, escapeImage));
    writeFileSync(join(root, "large.png"), "");
    truncateSync(join(root, "large.png"), 64 * 1024 * 1024);
    const opened = [];
    globalThis.pi = {
      workspace: { get: async () => ({ path: root, name: "Synthetic images" }) },
      plugin: { getDataPath: async () => join(fixture, "data"), getSettings: async () => ({}) },
      fs: {},
      shell: { openExternal: async (url) => { opened.push(url); } },
    };
    globalThis.window = { pluginBridge: { invoke: (channel, payload) => plugin.onPanelInvoke(channel, payload) } };
    try {
      const document = await plugin.onPanelInvoke("fm.read", { path: "notes/guide.md", workspacePath: root });
      check(document.ok && document.kind === "text", "User journey reads a real Markdown document");
      const html = mod.renderHtml({
        text: document.text, base: "dark", filePath: document.path, workspacePath: root, onLink: noop,
      });
      const imageMatch = html.match(/class="md-image"[^>]*title="([^"]+)"/);
      check(Boolean(imageMatch), "Rendered Markdown includes image placeholder with source path");
      check(
        await mod.loadMarkdownImage(decodeHtml(imageMatch[1]), document.path, root) === `data:image/png;base64,${png.toString("base64")}`,
        "Document-relative preview reads actual PNG bytes through the plugin",
      );
      const bareLink = parseAnchors(html)[0];
      check(Boolean(bareLink), "Bare URL in real Markdown document renders as an anchor");
      check(bareLink?.href === undefined, "Bare URL anchor omits href (no navigation)");
      check(bareLink?.text === bareUrl && bareLink?.title === bareUrl, "Bare URL strips trailing sentence period", JSON.stringify(bareLink));
      let prevented = false;
      let linkRequest;
      const linkProps = mod.createLinkProps(bareLink.title, (url) => { linkRequest = mod.openExternalLink(url); });
      linkProps.onClick({ preventDefault: () => { prevented = true; } });
      await linkRequest;
      check(prevented, "Link click calls event.preventDefault()");
      check(opened.at(-1) === bareUrl, "Clicking a bare URL in a real Markdown file sends its exact URL to the host");
      for (const source of ["../missing.png", "../.ssh/secret.png", `../${escapeImage}`, "../large.png"]) {
        check(await mod.loadMarkdownImage(source, document.path, root) === null, `Real file reader preserves denial/fallback: ${source}`);
      }

      // issue #2：预览里的链接由主进程交给宿主 shell.openExternal（协议在两侧各校验一次）。
      const linkOk = await plugin.onPanelInvoke("fm.link.open", { url: "https://example.com/x?y=1" });
      check(linkOk.ok === true && opened.at(-1) === "https://example.com/x?y=1", "https:// 链接交给宿主打开", JSON.stringify(linkOk));
      check((await plugin.onPanelInvoke("fm.link.open", { url: "mailto:a@b.c" })).ok === true, "mailto 链接交给宿主打开");
      const before = opened.length;
      for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "  ", ""]) {
        const refused = await plugin.onPanelInvoke("fm.link.open", { url });
        check(refused.ok === false && refused.code === "INVALID_ARGUMENT", `危险或空的链接被拒：${JSON.stringify(url)}`, JSON.stringify(refused));
      }
      check(opened.length === before, "被拒绝的链接不会到达宿主");
      const noApi = globalThis.pi.shell;
      delete globalThis.pi.shell;
      const unsupported = await plugin.onPanelInvoke("fm.link.open", { url: "https://example.com" });
      check(unsupported.ok === false && unsupported.code === "UNSUPPORTED", "宿主没有 shell API 时明确降级", JSON.stringify(unsupported));
      globalThis.pi.shell = noApi;
      globalThis.pi.shell.openExternal = async () => { throw Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }); };
      const denied = await plugin.onPanelInvoke("fm.link.open", { url: "https://example.com" });
      check(denied.ok === false && denied.code === "PERMISSION_DENIED", "宿主的拒绝原样回给视图", JSON.stringify(denied));
    } finally {
      if (previousPi === undefined) delete globalThis.pi;
      else globalThis.pi = previousPi;
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
      rmSync(fixture, { recursive: true, force: true });
    }

    console.log("--- 链接白名单 ---");
    const safeLinks = ["https://example.com", "http://a.b/c", "mailto:a@b.c"];
    const unsafeLinks = [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>",
      "vbscript:msgbox",
      "file:///etc/passwd",
      "/relative/path",
      "relative.md",
      "",
    ];
    for (const link of safeLinks) check(mod.isSafeLink(link), `safe: ${link}`);
    for (const link of unsafeLinks) check(!mod.isSafeLink(link), `refused: ${link}`);

    console.log("\n--- 视图侧：通过桥把链接交给插件主进程（issue #2） ---");
    const bridgeWindow = globalThis.window;
    const sent = [];
    globalThis.window = { pluginBridge: { invoke: async (channel, payload) => {
      sent.push({ channel, payload });
      if (payload?.url === "mailto:closed@x.y") return { ok: false, code: "PERMISSION_DENIED", message: "denied" };
      return { ok: true };
    } } };
    try {
      await mod.openExternalLink("https://example.com/a?b=1");
      check(sent.at(-1)?.channel === "fm.link.open", "视图只走 fm.link.open 通道");
      check(sent.at(-1)?.payload?.url === "https://example.com/a?b=1", "URL 原样交给主进程");
      let refused = false;
      await mod.openExternalLink("mailto:closed@x.y").catch(() => { refused = true; });
      check(refused, "宿主拒绝时抛错，调用方降级成提示");
      globalThis.window.pluginBridge.invoke = async () => { throw new Error("disconnected"); };
      let disconnected = false;
      await mod.openExternalLink("https://example.com").catch(() => { disconnected = true; });
      check(disconnected, "桥不可用时抛错，不会静默");
    } finally {
      if (bridgeWindow === undefined) delete globalThis.window;
      else globalThis.window = bridgeWindow;
    }

    console.log("\n--- 块级元素 ---");
    const blockCases = [
      ["# 标题", /^<h1>标题<\/h1>$/],
      ["## 二级", /^<h2>二级<\/h2>$/],
      ["###### 六级", /^<h6>六级<\/h6>$/],
      ["####### 七级不是标题", /^<p>####### 七级不是标题<\/p>$/],
      ["普通段落", /^<p>普通段落<\/p>$/],
      ["---", /^<hr\/>$/],
      ["> 引用", /^<blockquote>\n<p>引用<\/p>\n<\/blockquote>$/],
      ["- a\n- b", /^<ul>\n<li>a<\/li>\n<li>b<\/li>\n<\/ul>$/],
      ["1. a\n2. b", /^<ol>\n<li>a<\/li>\n<li>b<\/li>\n<\/ol>$/],
      ["```ts\nconst a = 1;\n```", /^<pre class="md-code"><code>const a = 1;<\/code><\/pre>$/],
      ["```\n```", /^<pre class="md-code"><code><\/code><\/pre>$/],
      ["```ts\n```", /^<pre class="md-code"><code><\/code><\/pre>$/],
      [" ## 一空格缩进的标题", /^<h2>一空格缩进的标题<\/h2>$/],
      ["   ### 三空格缩进的标题", /^<h3>三空格缩进的标题<\/h3>$/],
      ["    #### 四空格是缩进代码块，不是标题", /^<pre class="md-code"><code>#### 四空格是缩进代码块，不是标题<\/code><\/pre>$/],
      [" ```text\na/<hero>\n ```", /^<pre class="md-code"><code>a\/&lt;hero&gt;<\/code><\/pre>$/],
      ["  ```js title\nconst a = 1;\n  ```", /^<pre class="md-code"><code>const a = 1;<\/code><\/pre>$/],
      ["~~~~\ncode\n~~~~", /^<pre class="md-code"><code>code<\/code><\/pre>$/],
      ["```\n```js\n```", /^<pre class="md-code"><code>```js<\/code><\/pre>$/],
      ["| a | b |\n| --- | --- |\n| 1 | 2 |", /^<div class="md-table-wrap"><table class="md-table"><thead><tr><th>a<\/th><th>b<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody><\/table><\/div>$/],
    ];
    for (const [source, pattern] of blockCases) {
      const html = mod.renderHtml({ text: source, base: "dark", onLink: noop });
      check(pattern.test(html), `block “${source.split("\n")[0]}”`, html);
    }

    console.log("\n--- 行内元素与嵌套 ---");
    for (const [source, expected] of [
      ["**粗**", "<strong>粗</strong>"],
      ["*斜*", "<em>斜</em>"],
      ["~~删~~", "<del>删</del>"],
      ["`code`", "<code>code</code>"],
      ["a **b** c", "<strong>b</strong>"],
      ["[**粗链接**](https://example.com)", "<strong>粗链接</strong>"],
      ["**粗 `代码` 粗**", "<code>代码</code>"],
      ["*斜 [链](https://a.b) 斜*", "<em>斜 <a"],
      ["**a *b* c**", "<em>b</em>"],
    ]) {
      const html = mod.renderHtml({ text: source, base: "dark", onLink: noop });
      check(html.includes(expected), `inline ${source}`, html);
    }

    console.log("\n--- 任务列表 ---");
    const taskHtml = mod.renderHtml({ text: "- [x] 完成\n- [ ] 未完成", base: "dark", onLink: noop });
    const boxes = parseCheckboxes(taskHtml);
    check(boxes.length === 2, "两个复选框", `got ${boxes.length}`);
    check(boxes[0]?.checked === true, "第一项已勾选");
    check(boxes[1]?.checked === false, "第二项未勾选");
    check(boxes.every((box) => box.disabled === true), "Preview task checkboxes are read-only");

    console.log("\n--- 嵌套列表 ---");
    const nestedHtml = mod.renderHtml({ text: "- a\n  - a1\n  - a2\n- b", base: "dark", onLink: noop });
    check((nestedHtml.match(/<ul>/g) ?? []).length === 2, "缩进产生第二层 ul", nestedHtml);

    console.log("\n--- GFM 自动链接、引用链接与键盘激活 ---");
    const linkCases = [
      ["[点我](https://example.com)", "https://example.com", "点我"],
      ["[Docs](https://example.com/docs(v1))", "https://example.com/docs(v1)", "Docs"],
      ["[Docs][doc]\n\n[doc]: https://example.com/docs", "https://example.com/docs", "Docs"],
      ["Visit http://example.com/path today", "http://example.com/path", "http://example.com/path"],
      ["See www.example.com/docs.", "http://www.example.com/docs", "www.example.com/docs"],
      ["Email user@example.com!", "mailto:user@example.com", "user@example.com"],
      ["Angle <https://example.com/a> and more", "https://example.com/a", "https://example.com/a"],
      ["Mail <mailto:a@b.c>", "mailto:a@b.c", "mailto:a@b.c"],
      ["Angle email <a@b.c>", "mailto:a@b.c", "a@b.c"],
      ["Wrapped (https://example.com/p), done", "https://example.com/p", "https://example.com/p"],
      ["## https://example.com/heading", "https://example.com/heading", "https://example.com/heading"],
      ["> https://example.com/quote", "https://example.com/quote", "https://example.com/quote"],
      ["- https://example.com/list", "https://example.com/list", "https://example.com/list"],
      ["| col |\n| --- |\n| https://example.com/table |", "https://example.com/table", "https://example.com/table"],
    ];
    for (const [source, expectedUrl, expectedText] of linkCases) {
      const html = mod.renderHtml({ text: source, base: "dark", onLink: noop });
      const anchors = parseAnchors(html);
      const link = anchors[0];
      check(anchors.length === 1 && link.href === undefined, `anchor without href: ${expectedUrl}`, html);
      check(link?.className === "md-link" && link?.title === expectedUrl && link?.text === expectedText,
        `GFM/CommonMark link parsed cleanly: ${expectedUrl}`, JSON.stringify(link));
      let clicked = "";
      let keyPrevented = false;
      const props = mod.createLinkProps(link.title, (url) => { clicked = url; });
      props.onKeyDown({ key: "Enter", preventDefault: () => { keyPrevented = true; } });
      check(clicked === expectedUrl && keyPrevented, `keyboard Enter opens: ${expectedUrl}`, clicked);
    }

    const codeUrlsHtml = mod.renderHtml({
      text: "`https://example.com/inline`\n\n```\nhttps://example.com/code\n```", base: "dark", onLink: noop,
    });
    check(parseAnchors(codeUrlsHtml).length === 0, "URLs in inline and fenced code remain literal code", codeUrlsHtml);

    console.log("\n--- 危险链接被标记，且仍不导航 ---");
    for (const source of ["[x](javascript:alert(1))", "<javascript:alert(1)>"]) {
      const evilHtml = mod.renderHtml({ text: source, base: "dark", onLink: noop });
      const evilAnchor = parseAnchors(evilHtml)[0];
      check(Boolean(evilAnchor), `unsafe link renders: ${source}`, evilHtml);
      check(evilAnchor?.className?.includes("md-link-unsafe"), `unsafe class set: ${source}`, JSON.stringify(evilAnchor));
      check(evilAnchor?.href === undefined, `unsafe link omits href: ${source}`, JSON.stringify(evilAnchor));
    }

    console.log("\n--- 无原始 HTML 注入面 ---");
    const xssHtml = mod.renderHtml({
      text: '<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>',
      base: "dark",
      onLink: noop,
    });
    check(!/<img\b/i.test(xssHtml), "原始 <img> 不会被解析成元素（被转义为文本）", xssHtml);
    check(!/<script\b/i.test(xssHtml), "原始 <script> 不会被解析成元素", xssHtml);
    check(xssHtml.includes("&lt;script&gt;alert(2)&lt;/script&gt;"), "它们以纯文本形式原样显示", xssHtml);

    console.log("\n--- 表格对齐（th 与 td） ---");
    const alignedHtml = mod.renderHtml({
      text: "| l | c | r |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |",
      base: "dark",
      onLink: noop,
    });
    for (const tag of ["th", "td"]) {
      const matches = [...alignedHtml.matchAll(new RegExp(`<${tag} style="text-align:(left|center|right)">`, "g"))].map((m) => m[1]);
      check(JSON.stringify(matches) === JSON.stringify(["left", "center", "right"]), `${tag} 左/中/右对齐`, alignedHtml);
    }

    console.log(`\n${failures === 0 ? "MARKDOWN VERIFY PASSED" : `${failures} FAILURE(S)`}`);
    process.exit(failures === 0 ? 0 : 1);
  } finally {
    cleanup();
  }
};

main().catch((error) => {
  console.error("VERIFY HARNESS ERROR:", error);
  process.exit(1);
});
