import { describe, expect, it } from "vitest";
import { orderCommandShellChoicesForDisplay } from "./command-shells.js";

describe("orderCommandShellChoicesForDisplay", () => {
  const windowsCatalog = [
    { id: "windows-powershell", isDefault: false },
    { id: "windows-pwsh", isDefault: false },
    { id: "cmd", isDefault: false },
    { id: "git-bash", isDefault: true },
  ];

  it("puts the default shell first for the settings dropdown", () => {
    expect(
      orderCommandShellChoicesForDisplay(windowsCatalog).map((c) => c.id),
    ).toEqual(["git-bash", "windows-powershell", "windows-pwsh", "cmd"]);
  });

  it("keeps the remaining choices in host catalog order", () => {
    const ordered = orderCommandShellChoicesForDisplay([
      { id: "windows-pwsh", isDefault: false },
      { id: "git-bash", isDefault: true },
      { id: "windows-powershell", isDefault: false },
      { id: "cmd", isDefault: false },
    ]);
    expect(ordered.map((c) => c.id)).toEqual([
      "git-bash",
      "windows-pwsh",
      "windows-powershell",
      "cmd",
    ]);
  });

  it("does not mutate the catalog — host order also encodes fallback priority", () => {
    const before = windowsCatalog.map((c) => c.id);
    orderCommandShellChoicesForDisplay(windowsCatalog);
    expect(windowsCatalog.map((c) => c.id)).toEqual(before);
  });

  it("handles empty and single-choice catalogs", () => {
    expect(orderCommandShellChoicesForDisplay([])).toEqual([]);
    const bash = [{ id: "bash", isDefault: true }];
    expect(orderCommandShellChoicesForDisplay(bash)).toEqual(bash);
  });
});
