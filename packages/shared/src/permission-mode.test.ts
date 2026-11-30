import { describe, expect, it } from "vitest";
import { effectivePermissionMode } from "./types/permissions.js";

/**
 * `inherit` means "whatever the global setting says", and it is what most sessions carry.
 * Anything that acts on the mode has to resolve it first: a consumer that receives the
 * word `inherit` reads an unknown mode and takes the strictest interpretation, which is
 * how a session set to full automatic kept asking.
 */
describe("the mode a session actually runs with", () => {
  it("resolves inherit to the global default", () => {
    expect(effectivePermissionMode("inherit", "auto")).toBe("auto");
    expect(effectivePermissionMode("inherit", "accept-edits")).toBe("accept-edits");
    expect(effectivePermissionMode("inherit", "ask")).toBe("ask");
  });

  it("keeps a mode the session set itself", () => {
    expect(effectivePermissionMode("auto", "ask")).toBe("auto");
    expect(effectivePermissionMode("ask", "auto")).toBe("ask");
  });

  it("falls back to ask when neither side says anything readable", () => {
    expect(effectivePermissionMode(undefined, undefined)).toBe("ask");
    expect(effectivePermissionMode("nonsense", "nonsense")).toBe("ask");
    expect(effectivePermissionMode("inherit", null)).toBe("ask");
  });
});
