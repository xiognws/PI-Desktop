import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readMainModule, readMainModuleSync } from "./helpers/source-contracts.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("installation bootstrap disables hardware acceleration when the user opted out", async () => {
  const installation = await readMainModule("installation.ts");
  assert.match(
    installation,
    /isHardwareAccelerationDisabled\(app\.getPath\("userData"\)\)/,
    "the early-boot check reads the persisted user opt-out",
  );
  assert.match(installation, /app\.disableHardwareAcceleration\(\)/);
});

test("the user opt-out is evaluated next to the GPU fallback marker, before ready", async () => {
  const installation = await readMainModule("installation.ts");
  const markerAt = installation.indexOf('hasGpuFallbackMarker(app.getPath("userData"))');
  const optOutAt = installation.indexOf('isHardwareAccelerationDisabled(app.getPath("userData"))');
  assert.ok(markerAt !== -1, "the fallback marker check is present");
  assert.ok(optOutAt > markerAt, "the user opt-out is evaluated right next to the marker check");
});

test("the app IPC registers hardware acceleration get/set with validation", () => {
  const source = readMainModuleSync("ipc/app-ipc.ts");
  assert.match(source, /IPC\.invoke\.appHardwareAccelerationGet/);
  assert.match(source, /IPC\.invoke\.appHardwareAccelerationSet/);
  assert.match(source, /typeof disabled !== "boolean"/, "the setter validates the flag");
  const protocol = readFileSync(join(here, "../../../packages/shared/src/protocol.ts"), "utf8");
  assert.match(protocol, /appHardwareAccelerationGet: "pi-desktop\/app\/hardwareAcceleration\/get"/);
  assert.match(protocol, /appHardwareAccelerationSet: "pi-desktop\/app\/hardwareAcceleration\/set"/);
});

test("the crash-loop wiring feeds the persisted opt-out into the fallback", () => {
  const wiring = readMainModuleSync("bootstrap/renderer-crash-loop-window.ts");
  assert.match(
    wiring,
    /hardwareAccelerationDisabled: isHardwareAccelerationDisabled\(app\.getPath\("userData"\)\)/,
  );
});
