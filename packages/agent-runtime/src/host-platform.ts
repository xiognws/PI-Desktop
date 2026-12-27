import type { CommandShellDialect, CommandShellId } from "@pi-desktop/shared";

/**
 * Host operating system facts embedded into agent instructions.
 *
 * The shell dialect alone is not enough: on Windows the default command shell
 * is often Git Bash, whose POSIX syntax reads as "Linux" to a model that is
 * only told about the dialect. Stating the operating system explicitly keeps
 * generated commands, scripts and tool calls on the platform that will actually
 * run them.
 */

export type HostPlatformId = "windows" | "macos" | "linux" | "other";

export type HostPlatformFacts = {
  id: HostPlatformId;
  /** Prompt-ready label such as `Windows (win32, x64)`. */
  label: string;
  /** Raw `process.platform` value the facts were derived from. */
  raw: string;
};

export type ShellDescriptor = {
  id: CommandShellId;
  label: string;
  dialect: CommandShellDialect;
};

const PLATFORM_NAMES: Record<HostPlatformId, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  other: "an unrecognized operating system",
};

/** Map `process.platform` to prompt facts. Detection is never hard-coded. */
export function detectHostPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): HostPlatformFacts {
  switch (platform) {
    case "win32":
      return { id: "windows", label: `Windows (win32, ${arch})`, raw: platform };
    case "darwin":
      return { id: "macos", label: `macOS (darwin, ${arch})`, raw: platform };
    case "linux":
      return { id: "linux", label: `Linux (linux, ${arch})`, raw: platform };
    default:
      return {
        id: "other",
        label: `${PLATFORM_NAMES.other} (${platform}, ${arch})`,
        raw: platform,
      };
  }
}

const WINDOWS_ONLY_RULES = [
  "Commands run as native Windows processes on the Windows filesystem, not on Linux.",
  "Do not use `sudo`, `apt-get`/`apt`, `yum`/`dnf`, `brew`, `systemctl`, or `service`; install with `winget` and inspect services with `sc.exe` or `Get-Service` when the task truly needs either.",
  "Do not use Linux paths such as `/tmp`, `/usr/bin`, `/etc`, or `/proc`; temporary files belong in the session scratch directory.",
  "Do not rely on Linux-only executables such as `python3`, `ldd`, or `strace`; use `python`/`py -3` and the Windows or PowerShell equivalent of the tool you wanted.",
];

const GIT_BASH_RULES = [
  "The Unix-style shell is only a wrapper: it cannot change the underlying operating system.",
  "Write Windows-drive paths as `/c/...` inside this shell, and keep backslash paths quoted when passing them to native executables.",
  "Stop a process with `taskkill //PID <pid> //F` (doubled slashes in Git Bash) or `powershell -NoProfile -Command \"Stop-Process -Id <pid> -Force\"`; `kill` only reaches MSYS processes, not Windows ones.",
  "Do not deliver scripts that depend on a shebang or an executable bit; prefer `.cmd`, `.ps1`, or a `node` entry point, and invoke interpreters explicitly.",
  "Assume CRLF line endings and UTF-8 output; PowerShell 5.1 reads files as UTF-16 without `-Encoding utf8`.",
];

const WINDOWS_NATIVE_SHELL_RULES = [
  "Prefer native Windows tools and PowerShell cmdlets over POSIX utilities.",
  "POSIX tools such as `grep`, `sed`, and `awk` exist only when Git for Windows tools are on PATH; verify before relying on them.",
];

function windowsGuidance(shell: ShellDescriptor, label: string): string {
  const rules = shell.dialect === "posix"
    ? [...WINDOWS_ONLY_RULES, ...GIT_BASH_RULES]
    : [...WINDOWS_ONLY_RULES, ...WINDOWS_NATIVE_SHELL_RULES];
  return [
    `The host operating system is ${label}, and ${shell.label} is the active command shell.`,
    ...rules,
  ].join(" ");
}

function posixHostGuidance(shell: ShellDescriptor, label: string): string {
  if (shell.dialect === "posix") {
    return `The host operating system is ${label}: POSIX tools and POSIX paths are correct here, and no Windows path or Windows-only command applies.`;
  }
  return [
    `The host operating system is ${label}, even though ${shell.label} provides ${shell.dialect} syntax.`,
    "Prefer POSIX tools and POSIX paths where the task allows, and do not assume Windows path semantics or Windows-only executables exist.",
  ].join(" ");
}

/**
 * Platform paragraph appended to the shell guidance. Deliberately short: it
 * states the operating system once and then only the traps that OS creates.
 */
export function hostPlatformGuidance(
  shell: Pick<ShellDescriptor, "id" | "label" | "dialect">,
  platform: string = process.platform,
): string {
  const facts = detectHostPlatform(platform);
  switch (facts.id) {
    case "windows":
      return windowsGuidance(shell, facts.label);
    case "macos":
    case "linux":
      return posixHostGuidance(shell, facts.label);
    default:
      return `The host operating system is ${facts.label}; inspect the available shell before assuming POSIX or Windows behaviour.`;
  }
}
