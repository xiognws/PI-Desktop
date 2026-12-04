import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUPERVISOR_MODE,
  SUPERVISOR_MODES,
  isSupervisorMode,
  resolveSupervisorMode,
} from "./supervisor.js";

describe("supervisor mode", () => {
  it("is off unless a stored value says otherwise", () => {
    expect(DEFAULT_SUPERVISOR_MODE).toBe("off");
    // Every shape a missing or hand-edited setting can take resolves to off.
    for (const value of [undefined, null, "", "on", "Off", "ACTIVE", 1, true, {}, []]) {
      expect(resolveSupervisorMode(value)).toBe("off");
    }
  });

  it("names exactly the three modes the kernel can be configured with", () => {
    expect([...SUPERVISOR_MODES]).toEqual(["off", "observe", "active"]);
    for (const mode of SUPERVISOR_MODES) {
      expect(isSupervisorMode(mode)).toBe(true);
      expect(resolveSupervisorMode(mode)).toBe(mode);
    }
  });

  it("rejects near misses instead of coercing them", () => {
    for (const value of ["observing", "observ", "active ", " record_only"]) {
      expect(isSupervisorMode(value)).toBe(false);
      expect(resolveSupervisorMode(value)).toBe("off");
    }
  });
});
