import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const { build } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const storageDirectory = fileURLToPath(new URL("../electron/main/storage/", import.meta.url));
const bundle = await build({
  stdin: {
    contents: 'export { recoverMissingDefaultStorage } from "./startup-recovery";\nexport * from "./preferences";',
    resolveDir: storageDirectory,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [{
    name: "startup-recovery-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /^@pi-desktop\/i18n$/ }, () => ({
        path: fileURLToPath(new URL("../../../packages/i18n/src/index.ts", import.meta.url)),
      }));
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "recovery-test" }));
      builder.onLoad({ filter: /.*/, namespace: "recovery-test" }, () => ({
        contents:
          "export const app = globalThis.__recoveryHarness.app;\nexport const dialog = globalThis.__recoveryHarness.dialog;",
      }));
    },
  }],
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`;

/**
 * The bundle binds `app`/`dialog` when it is imported, so the harness object has
 * to be installed before the import and steered through its own fields.
 */
const harness = {
  selection: null,
  messageResponses: [],
  app: { getLocale: () => "en", whenReady: async () => {} },
  dialog: {
    showOpenDialog: async () => ({
      canceled: harness.selection === null,
      filePaths: harness.selection === null ? [] : [harness.selection],
    }),
    // First prompt: pick "use an existing storage location" (button 1); the
    // invalid-folder prompt: quit (button 1).
    showMessageBox: async () => ({ response: harness.messageResponses.shift() ?? 1 }),
  },
};
globalThis.__recoveryHarness = harness;
const { recoverMissingDefaultStorage } = await import(moduleUrl);

async function profileRoot(prefix, databaseNames) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(root, "data"), { recursive: true });
  for (const name of databaseNames) {
    await writeFile(join(root, "data", name), "database");
  }
  return root;
}

test("a storage root holding only the legacy database is accepted as an existing profile", async () => {
  const root = await profileRoot("recovery-legacy-root-", ["nubo.sqlite"]);
  const file = join(root, "storage.json");
  const defaults = { data: join(root, "fresh", "data"), browser: join(root, "fresh", "browser") };
  harness.selection = root;
  harness.messageResponses = [1];

  const recovered = await recoverMissingDefaultStorage(file, defaults, { roots: defaults });

  assert.ok(recovered, "the legacy root is accepted instead of offering the picker again");
  assert.equal(recovered.roots.data, join(root, "data"));
  assert.equal(JSON.parse(await readFile(file, "utf8")).roots.data, join(root, "data"));
});

test("a folder with no profile database is still rejected", async () => {
  const root = await profileRoot("recovery-empty-root-", []);
  const file = join(root, "storage.json");
  const defaults = { data: join(root, "fresh", "data"), browser: join(root, "fresh", "browser") };
  harness.selection = root;
  harness.messageResponses = [1, 1];

  const recovered = await recoverMissingDefaultStorage(file, defaults, { roots: defaults });

  assert.equal(recovered, null);
});
