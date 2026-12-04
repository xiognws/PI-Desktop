/**
 * Boot failures that no restart can fix and the UI should name outright:
 *
 * - `ARCH_MISMATCH`: the installed build is not native to this CPU (typically
 *   the Intel macOS build on Apple Silicon under Rosetta). It runs, but slower,
 *   so the UI points at the matching download instead of staying silent.
 *
 * A local database written by a newer build used to be a third case: host-core
 * refused to open it and this module turned that refusal line into "install the
 * newer build". Host-core now opens a newer file instead (schema changes are
 * additive), so there is no refusal left to parse.
 */
import { execFileSync } from "node:child_process";
import { machine as osMachine } from "node:os";

export const ARCH_MISMATCH_STATUS = "ARCH_MISMATCH";

export type RuntimeArch = {
  platform: string;
  /** Node's `process.arch` for the running build. */
  processArch: string;
  /** Architecture of the CPU actually executing it, when it can be told apart. */
  machineArch: string;
  /** True when the build is not native to the machine. */
  mismatch: boolean;
};

export function normalizeMachineArch(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value === "x86_64" || value === "amd64" || value === "x64") return "x64";
  if (value === "arm64" || value === "aarch64") return "arm64";
  if (value === "i386" || value === "i686" || value === "x86") return "ia32";
  return value;
}

/** `sysctl.proc_translated` is 1 only for x64 processes under Rosetta 2. */
function readDarwinTranslated(): boolean {
  try {
    const out = execFileSync("/usr/sbin/sysctl", ["-n", "sysctl.proc_translated"], {
      encoding: "utf8",
      timeout: 1_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() === "1";
  } catch {
    return false;
  }
}

export type RuntimeArchProbe = {
  platform?: string;
  processArch?: string;
  machine?: string;
  /** Override for tests; production reads `sysctl.proc_translated`. */
  darwinTranslated?: boolean;
};

export function detectRuntimeArch(probe: RuntimeArchProbe = {}): RuntimeArch {
  const platform = probe.platform ?? process.platform;
  const processArch = probe.processArch ?? process.arch;
  let machineArch = normalizeMachineArch(probe.machine ?? osMachine());
  if (platform === "darwin") {
    // Rosetta reports the emulated uname, so ask the kernel directly.
    const translated = probe.darwinTranslated ?? readDarwinTranslated();
    machineArch = translated ? "arm64" : processArch;
  }
  return {
    platform,
    processArch,
    machineArch,
    mismatch: machineArch !== processArch,
  };
}
