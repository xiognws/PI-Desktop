/**
 * #7 of the ergonomics review: a disabled control has to say why it is disabled.
 *
 * The browser walkthrough checks this at runtime for the pages it happens to load
 * (`disabled_buttons_say_why`, `stages_disabled_buttons_say_why`); this file is the
 * cheap static half so a new `:disabled` on any page cannot quietly ship without a
 * reason. `<tag>` bodies are walked with quote awareness because several titles
 * contain `<=` comparisons (`:title="page <= 1 ? …"`), which a naive regex cuts in
 * half.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const uiRoot = join(here, "..", "..", "..", "services", "autotest", "ui", "src");

function vueFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...vueFiles(full));
    else if (full.endsWith(".vue")) out.push(full);
  }
  return out;
}

/** Everything inside `<template>` only — a `<script>` string is not markup. */
function templateOf(file) {
  const src = readFileSync(file, "utf8");
  const start = src.indexOf("<template>");
  const end = src.lastIndexOf("</template>");
  return start === -1 ? "" : src.slice(start, end);
}

/** Split start tags, honouring quoted attribute values that contain `>` or `<`. */
function startTags(markup) {
  const tags = [];
  for (let i = 0; i < markup.length; i += 1) {
    if (markup[i] !== "<" || !/[A-Za-z]/.test(markup[i + 1] ?? "")) continue;
    let j = i + 1;
    let quote = null;
    for (; j < markup.length; j += 1) {
      const ch = markup[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    tags.push({ text: markup.slice(i, j + 1), index: i });
    i = j;
  }
  return tags;
}

function attrsOf(tag) {
  const body = tag.slice(tag.indexOf(" ") + 1, -1);
  const names = new Set();
  const re = /([@:][\w.:-]*|[\w-]+)(?==|\s|$)/g;
  let m;
  while ((m = re.exec(body))) names.add(m[1]);
  return names;
}

test("every disabled control carries a title (static or bound)", () => {
  const offenders = [];
  for (const file of vueFiles(uiRoot)) {
    const markup = templateOf(file);
    for (const tag of startTags(markup)) {
      const attrs = attrsOf(tag.text);
      if (!attrs.has("disabled") && !attrs.has(":disabled") && !attrs.has("v-bind:disabled")) continue;
      if (attrs.has("title") || attrs.has(":title") || attrs.has("v-bind:title")) continue;
      const line = markup.slice(0, tag.index).split("\n").length;
      offenders.push(`${relative(uiRoot, file).replace(/\\/g, "/")} ${tag.text.replace(/\s+/g, " ").slice(0, 90)}`);
      void line;
    }
  }
  assert.deepEqual(offenders, [], `disabled without a reason:\n${offenders.join("\n")}`);
});

test("the pipeline says why a step cannot run, in visible text", () => {
  const pipeline = readFileSync(join(uiRoot, "views", "Pipeline.vue"), "utf8");
  assert.match(pipeline, /v-if="blocker\(step\.key\)"/, "the blocked reason must be rendered, not only in title");
  assert.match(pipeline, /还不能执行：\{\{ blocker\(step\.key\) \}\}/);
  // The button's disabled state and the reason come from the same function.
  assert.match(pipeline, /:disabled="Boolean\(busy\) \|\| Boolean\(blocker\(step\.key\)\)"/);
});

test("the walkthrough asserts the visible pipeline reason", () => {
  const check = readFileSync(join(here, "..", "..", "..", "scripts", "autotest-ui-check.mjs"), "utf8");
  assert.match(check, /'pipeline_blocked_steps_show_reason'/);
});
