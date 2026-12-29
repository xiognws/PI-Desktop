import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

/**
 * 预览字号档位（Issue #2014）。
 *
 * 宿主把 docked 插件页整页缩放成 `fontScale × windowZoom`
 * （apps/desktop/electron/main/plugin-view-scale.ts），所以插件这边只能把宿主字号
 * 映射成**离散档位**：档位只挑一个 px 位移，绝不能乘 fontScale，否则就是双重放大。
 * 这里钉住那条映射，以及「默认档位不写内联变量、回落到 :root 的 0px」。
 */

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("./src/lib/typeScale.ts", import.meta.url))],
  format: "esm",
  write: false,
});
const { TYPE_SHIFT_VARIABLE, applyTypeTier, typeTierOf } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

assert.equal(TYPE_SHIFT_VARIABLE, "--fm-type-shift");

// 缺字段 / 非数字 / 非正值一律按 1（默认档）：宿主还没给 fontScale 时预览保持原字号。
for (const missing of [undefined, null, "", "1.25", true, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
  assert.equal(typeTierOf(missing), "default", `fontScale ${String(missing)} must fall back to the default tier`);
}

// 阈值落在宿主预设之间（0.85 / 1 / 1.15 / 1.25，范围 0.8–1.5）。
const cases = [
  [0.8, "compact"],
  [0.85, "compact"],
  [0.95, "default"],
  [1, "default"],
  [1.1, "large"],
  [1.15, "large"],
  [1.25, "large"],
  [1.35, "xl"],
  [1.5, "xl"],
];
for (const [scale, tier] of cases) {
  assert.equal(typeTierOf(scale), tier, `fontScale ${scale} must map to the "${tier}" tier`);
}

/** 假的 documentElement：只保留 setProperty / removeProperty。 */
function fakeRoot() {
  const properties = new Map();
  return {
    properties,
    style: {
      setProperty(name, value) {
        properties.set(name, value);
      },
      removeProperty(name) {
        properties.delete(name);
      },
    },
  };
}

const shifts = new Map();
for (const tier of ["compact", "default", "large", "xl"]) {
  const root = fakeRoot();
  applyTypeTier(tier, root);
  shifts.set(tier, root.properties.get(TYPE_SHIFT_VARIABLE) ?? null);
}

assert.equal(shifts.get("compact"), "-0.5px");
assert.equal(shifts.get("large"), "1px");
assert.equal(shifts.get("xl"), "2px");
assert.equal(
  shifts.get("default"),
  null,
  "默认档位必须清掉内联变量，回落到 :root 的 --fm-type-shift: 0px",
);

// 单次位移的量级必须远小于宿主的整页缩放：0.8–1.5 的 fontScale 只允许 ±2px 的微调，
// 一旦有人把这里改成乘法，档位差会立刻变大，这条断言会先失败。
for (const [tier, shift] of shifts) {
  const magnitude = shift === null ? 0 : Math.abs(Number.parseFloat(shift));
  assert.ok(Number.isFinite(magnitude) && magnitude <= 2, `tier "${tier}" must stay a sub-pixel-class nudge`);
}

// 档位单调：宿主字号变大，档位只能不变或更大。
const order = ["compact", "default", "large", "xl"];
let previous = -1;
for (const scale of [0.8, 0.85, 1, 1.15, 1.25, 1.5]) {
  const index = order.indexOf(typeTierOf(scale));
  assert.ok(index >= previous, `tier must not go down when fontScale rises (${scale})`);
  previous = index;
}

// 幂等：同一档位重复应用只留一套变量。
const root = fakeRoot();
applyTypeTier("xl", root);
applyTypeTier("xl", root);
assert.equal(root.properties.size, 1);

console.log("TYPE SCALE VERIFY PASSED: discrete host tiers, default tier clears the inline shift");
