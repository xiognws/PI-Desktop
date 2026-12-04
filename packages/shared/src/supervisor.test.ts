import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUPERVISOR_MODE,
  DEFAULT_SUPERVISOR_RULE,
  SUPERVISOR_MAX_WORKERS,
  SUPERVISOR_MODES,
  isSupervisorMode,
  resolveSupervisorActors,
  resolveSupervisorMaxWorkers,
  resolveSupervisorMode,
  resolveSupervisorRules,
  resolveSupervisorWatchdog,
  supervisorPolicy,
  supervisorPolicySettings,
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

describe("supervisor policy settings", () => {
  it("defaults to one prefix rule rather than to no rules", () => {
    expect(DEFAULT_SUPERVISOR_RULE).toBe("desktop:*");
    // An absent setting is "the default rule", not "no rules": a person who turned
    // the supervisor on asked for it to work, and an empty list would silently make
    // `active` behave like `observe`.
    expect(resolveSupervisorRules(undefined)).toEqual(["desktop:*"]);
    expect(resolveSupervisorRules(null)).toEqual(["desktop:*"]);
    expect(resolveSupervisorRules("desktop:*")).toEqual(["desktop:*"]);
  });

  it("reads a hand-edited string as rules, not as no rules", () => {
    expect(resolveSupervisorRules("desktop:*")).toEqual(["desktop:*"]);
    expect(resolveSupervisorRules("desktop:*, internal:ci-*")).toEqual([
      "desktop:*",
      "internal:ci-*",
    ]);
    expect(resolveSupervisorRules("a\nb")).toEqual(["a", "b"]);
  });

  it("honours an explicitly emptied rule list", () => {
    // Narrowing authority rule by rule is the point of the setting.
    expect(resolveSupervisorRules([])).toEqual([]);
    expect(resolveSupervisorRules("")).toEqual([]);
  });

  it("cleans a typed list without changing what it means", () => {
    expect(resolveSupervisorRules(["  desktop:*  ", "", "  ", "internal:ci-*", "desktop:*"])).toEqual([
      "desktop:*",
      "internal:ci-*",
    ]);
  });

  it("clamps the worker ceiling to the range the kernel enforces", () => {
    expect(SUPERVISOR_MAX_WORKERS).toMatchObject({ min: 1, max: 64 });
    expect(resolveSupervisorMaxWorkers(undefined)).toBe(SUPERVISOR_MAX_WORKERS.default);
    expect(resolveSupervisorMaxWorkers(0)).toBe(1);
    expect(resolveSupervisorMaxWorkers(999)).toBe(64);
    expect(resolveSupervisorMaxWorkers(3.6)).toBe(4);
    expect(resolveSupervisorMaxWorkers("8")).toBe(SUPERVISOR_MAX_WORKERS.default);
    expect(resolveSupervisorMaxWorkers(Number.NaN)).toBe(SUPERVISOR_MAX_WORKERS.default);
  });

  it("accepts anyone when no actor is named", () => {
    expect(resolveSupervisorActors(undefined)).toEqual([]);
    expect(resolveSupervisorActors([" xiongws ", ""])).toEqual(["xiongws"]);
  });

  it("builds the policy the kernel is configured with, and nothing when off", () => {
    const settings = supervisorPolicySettings({
      supervisorRules: ["internal:ci-*"],
      supervisorActors: ["xiongws"],
      supervisorMaxWorkers: 8,
    });
    expect(settings).toEqual({
      rules: ["internal:ci-*"],
      actors: ["xiongws"],
      maxWorkers: 8,
      watchdog: true,
    });

    expect(supervisorPolicy("off", settings)).toEqual({});
    expect(supervisorPolicy("observe", settings)).toEqual({
      policy: { autonomy: "record_only", rules: ["internal:ci-*"], actors: ["xiongws"] },
      maxWorkers: 8,
    });
    expect(supervisorPolicy("active", settings)).toEqual({
      policy: { autonomy: "rule_allowlist", rules: ["internal:ci-*"], actors: ["xiongws"] },
      maxWorkers: 8,
    });
  });
});

describe("supervisor watchdog switch", () => {
  it("is on unless it was turned off", () => {
    // It only exists inside an enabled supervisor, so a person who turned the
    // supervisor on asked for a worker that stopped moving to be noticed.
    expect(resolveSupervisorWatchdog(undefined)).toBe(true);
    expect(resolveSupervisorWatchdog(null)).toBe(true);
    expect(resolveSupervisorWatchdog("no")).toBe(true);
    expect(resolveSupervisorWatchdog(false)).toBe(false);
  });

  it("travels with the settings a policy push carries", () => {
    expect(supervisorPolicySettings({ supervisorWatchdog: false }).watchdog).toBe(false);
    expect(supervisorPolicySettings({}).watchdog).toBe(true);
  });
});
