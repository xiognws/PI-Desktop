import { expect, it } from "vitest";
import {
  detectHostPlatform,
  hostPlatformGuidance,
  type ShellDescriptor,
} from "./host-platform.js";

const gitBash: ShellDescriptor = { id: "git-bash", label: "Git Bash", dialect: "posix" };
const powershell: ShellDescriptor = {
  id: "windows-powershell",
  label: "PowerShell",
  dialect: "powershell",
};
const bash: ShellDescriptor = { id: "bash", label: "bash", dialect: "posix" };

it("detects the host operating system from the running process", () => {
  expect(detectHostPlatform("win32", "x64")).toMatchObject({ id: "windows", raw: "win32" });
  expect(detectHostPlatform("win32", "x64").label).toBe("Windows (win32, x64)");
  expect(detectHostPlatform("darwin", "arm64").id).toBe("macos");
  expect(detectHostPlatform("linux", "x64").id).toBe("linux");
  expect(detectHostPlatform("freebsd", "x64").id).toBe("other");

  // No argument: the facts follow the platform this process actually runs on.
  expect(detectHostPlatform().raw).toBe(process.platform);
});

it("states the Windows host behind a Git Bash session", () => {
  const guidance = hostPlatformGuidance(gitBash, "win32");
  expect(guidance).toContain("The host operating system is Windows (win32");
  expect(guidance).toContain("Commands run as native Windows processes");
  expect(guidance).toContain("Do not use `sudo`");
  expect(guidance).toContain("`taskkill //PID <pid> //F`");
  expect(guidance).not.toContain("POSIX tools and POSIX paths are correct here");
});

it("uses native-shell rules for a PowerShell session on Windows", () => {
  const guidance = hostPlatformGuidance(powershell, "win32");
  expect(guidance).toContain("Prefer native Windows tools and PowerShell cmdlets");
  expect(guidance).toContain("POSIX tools such as `grep`");
  expect(guidance).not.toContain("taskkill //PID");
});

it("keeps POSIX hosts free of the Windows traps", () => {
  const guidance = hostPlatformGuidance(bash, "linux");
  expect(guidance).toContain("The host operating system is Linux (linux");
  expect(guidance).toContain("POSIX tools and POSIX paths are correct here");
  expect(guidance).not.toContain("taskkill");
  expect(guidance).not.toContain("The host operating system is Windows");
});

it("warns when a Windows shell dialect runs on a POSIX host", () => {
  const guidance = hostPlatformGuidance(powershell, "darwin");
  expect(guidance).toContain("The host operating system is macOS (darwin");
  expect(guidance).toContain("even though PowerShell provides powershell syntax");
  expect(guidance).toContain("do not assume Windows path semantics");
});
