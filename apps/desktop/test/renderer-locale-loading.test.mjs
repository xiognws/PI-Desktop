import assert from "node:assert/strict";
import { register } from "node:module";
import i18n from "i18next";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { catalogs, flattenCatalog } = await import("@pi-desktop/i18n");
const { applyAppLanguage } = await import("../src/lib/renderer-language.ts");
const { loadRendererCatalog, loadRendererResources } = await import("../src/lib/renderer-catalogs.ts");

test("renderer locale resources load English fallback and the selected catalog", async () => {
  const resources = await loadRendererResources("zh-CN");

  assert.equal(
    resources.en.translation["app.shellName"],
    catalogs.en.app.shellName,
  );
  assert.equal(
    resources["zh-CN"].translation["app.shellName"],
    catalogs["zh-CN"].app.shellName,
  );
  assert.deepEqual(await loadRendererCatalog("zh-CN"), catalogs["zh-CN"]);
});

test("changing the renderer language loads its catalog before switching", async (t) => {
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: { lang: "en" } };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  await i18n.init({
    lng: "en",
    fallbackLng: "en",
    resources: {
      en: { translation: flattenCatalog(catalogs.en) },
    },
    interpolation: { escapeValue: false },
  });

  await applyAppLanguage("zh-CN");

  assert.equal(i18n.language, "zh-CN");
  assert.equal(i18n.t("app.shellName"), catalogs["zh-CN"].app.shellName);
  assert.equal(globalThis.document.documentElement.lang, "zh-CN");
});
