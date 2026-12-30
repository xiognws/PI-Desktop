/**
 * Run from the repository root:
 *
 *   node --test plugins/autotest-shell/test/repo-merge.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  confirmationPhrase,
  isApplyConfirmed,
  normalizeMergeConflict,
} from "../src/repo-merge.ts";

test("normalises the backend 409 MERGE_REQUIRED payload", () => {
  const conflict = normalizeMergeConflict({
    code: "MERGE_REQUIRED",
    detail: "远端仓库已更新",
    files: [
      {
        path: "target/项目A/test_x.py",
        base: "base",
        local: "local",
        remote: "remote",
      },
      { path: "", base: "ignored" },
    ],
  });
  assert.ok(conflict);
  assert.equal(conflict.detail, "远端仓库已更新");
  assert.deepEqual(conflict.files, [
    { path: "target/项目A/test_x.py", base: "base", local: "local", remote: "remote" },
  ]);
});

test("other errors are not treated as merge conflicts", () => {
  assert.equal(normalizeMergeConflict({ code: "REPO_MISSING", detail: "未下载" }), null);
  assert.equal(normalizeMergeConflict(undefined), null);
});

test("missing sides become empty strings", () => {
  const conflict = normalizeMergeConflict({
    code: "MERGE_REQUIRED",
    files: [{ path: "target/a.py" }],
  });
  assert.ok(conflict);
  assert.deepEqual(conflict.files[0], {
    path: "target/a.py",
    base: "",
    local: "",
    remote: "",
  });
  assert.match(conflict.detail, /远端仓库已更新/);
});

test("apply requires the exact user phrase", () => {
  const phrase = confirmationPhrase();
  assert.equal(isApplyConfirmed({ confirm: true, confirmationText: phrase }), true);
  assert.equal(isApplyConfirmed({ confirm: true, confirmationText: ` ${phrase} ` }), true);
  assert.equal(isApplyConfirmed({ confirm: true, confirmationText: "合并" }), false);
  assert.equal(isApplyConfirmed({ confirm: false, confirmationText: phrase }), false);
  assert.equal(isApplyConfirmed({ confirmationText: phrase }), false);
});
