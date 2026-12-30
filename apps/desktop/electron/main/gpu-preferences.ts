/**
 * GPU preferences the main process reads before app ready.
 *
 * Hardware acceleration can only be disabled before Electron finishes
 * starting (TASK-disable-hardware-acceleration), so the flag lives in a
 * small JSON file inside the user-data directory next to the GPU fallback
 * crash marker instead of the host settings database. Missing or malformed
 * files read as the default (hardware acceleration enabled).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface GpuPreferences {
  /** Disable hardware acceleration for the app window. */
  disableHardwareAcceleration: boolean;
}

export const DEFAULT_GPU_PREFERENCES: GpuPreferences = {
  disableHardwareAcceleration: false,
};

const GPU_PREFERENCES_FILE = "gpu-settings.json";

function gpuPreferencesPath(dataDir: string): string {
  return join(dataDir, GPU_PREFERENCES_FILE);
}

function parsePreferences(raw: string): GpuPreferences {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_GPU_PREFERENCES };
    }
    const value = (parsed as Record<string, unknown>).disableHardwareAcceleration;
    return { disableHardwareAcceleration: value === true };
  } catch {
    return { ...DEFAULT_GPU_PREFERENCES };
  }
}

export function readGpuPreferences(dataDir: string): GpuPreferences {
  try {
    return parsePreferences(readFileSync(gpuPreferencesPath(dataDir), "utf8"));
  } catch {
    return { ...DEFAULT_GPU_PREFERENCES };
  }
}

export function isHardwareAccelerationDisabled(dataDir: string): boolean {
  return readGpuPreferences(dataDir).disableHardwareAcceleration;
}

/**
 * Best-effort atomic write (temp file + rename) so an interrupted save can
 * never leave a truncated preference file behind.
 */
export function writeGpuPreferences(dataDir: string, preferences: GpuPreferences): void {
  const target = gpuPreferencesPath(dataDir);
  const temporary = `${target}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(preferences, null, 2)}\n`, "utf8");
    renameSync(temporary, target);
  } catch {
    // Best-effort, like the other early-boot preference files.
  }
}

function readRawObject(dataDir: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(gpuPreferencesPath(dataDir), "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to the defaults below.
  }
  return { ...DEFAULT_GPU_PREFERENCES };
}

export function setHardwareAccelerationDisabled(dataDir: string, disabled: boolean): void {
  writeGpuPreferences(dataDir, {
    ...readRawObject(dataDir),
    disableHardwareAcceleration: disabled,
  });
}
