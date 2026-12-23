import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  AgentSidecar as RuntimeAgentSidecar,
  type StderrHandler,
} from "@pi-desktop/host-runtime";
import { redactValue } from "./logger";
import { getModuleDirectory } from "./module-path";
import { ocrImageBytesCached } from "./image-ocr-cache.ts";
import { prepareImagePrompt } from "./image-prompt";

export type {
  ExpertSidecarBridge,
  LocalToolHandler,
  LocalToolResult,
  ProjectInstructionResolver,
  SidecarNotificationHandler,
  TrustedExtensionSidecarBridge,
  VendorAuthResolver,
} from "@pi-desktop/host-runtime";

function resolveSidecarEntry(): string {
  const candidates = [
    join(process.resourcesPath || "", "agent-runtime/sidecar.js"),
    join(
      getModuleDirectory(import.meta.url),
      "../../../agent-runtime/dist/sidecar.js",
    ),
    join(
      getModuleDirectory(import.meta.url),
      "../../../../packages/agent-runtime/dist/sidecar.js",
    ),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return join(
    getModuleDirectory(import.meta.url),
    "../../../../packages/agent-runtime/dist/sidecar.js",
  );
}

function fallbackStderrLogger(text: string): void {
  console.error(
    `[agent/runtime] ${JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      channel: "agent",
      category: "runtime",
      event: "child.process.stderr",
      message: "child process stderr",
      data: { output: redactValue(text.trimEnd()) },
    })}`,
  );
}

/**
 * The desktop's agent sidecar: the shared stdio transport from
 * `@pi-desktop/host-runtime`, launched the only way Electron can run Node
 * code out of process — its own executable with `ELECTRON_RUN_AS_NODE` — on
 * the sidecar bundle this build ships.
 */
export class AgentSidecar extends RuntimeAgentSidecar {
  constructor(onStderr?: StderrHandler) {
    super({
      launch: {
        command: process.execPath,
        // Keep the OS trust store available to the sidecar. On macOS the
        // Electron 43 build applies `--use-system-ca` by replacing the
        // bundled roots instead of adding them (its keychain enumeration
        // misses public anchors like GlobalSign Root CA - R3, issue #1187),
        // so there the sidecar merges bundled + system + extra CAs itself
        // (agent-runtime system-ca) and this launcher omits the flag. On
        // Windows and Linux the flag behaves as documented and stays.
        // Never bypass TLS verification.
        args: [
          "--max-old-space-size=2048",
          ...(process.platform === "darwin" ? [] : ["--use-system-ca"]),
          resolveSidecarEntry(),
        ],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
      onStderr: onStderr ?? fallbackStderrLogger,
    });
  }

  /**
   * Image policy runs before the request leaves Main: every prompt image is
   * read by local OCR first, and only an in-session complaint promotes the
   * turn back to the vision model.
   */
  override async call<T = unknown>(
    method: string,
    params: unknown = {},
    timeoutOverride?: number,
  ): Promise<T> {
    // Main's prompt IPC already applied the image policy for this turn; drop
    // the marker before the request reaches the sidecar.
    if (
      method === "agent.prompt" &&
      typeof params === "object" &&
      params !== null &&
      !Array.isArray(params) &&
      (params as Record<string, unknown>).__imagePromptPrepared === true
    ) {
      const { __imagePromptPrepared: _prepared, ...rest } = params as Record<string, unknown>;
      return super.call<T>(method, rest, timeoutOverride);
    }
    if (method === "agent.prompt") {
      const prepared = await prepareImagePrompt(params, (data, mimeType) =>
        ocrImageBytesCached(data, mimeType),
      );
      params = prepared.params;
      if (prepared.ocrCount || prepared.failedCount || prepared.visionRetry) {
        console.error(
          `[agent/image] ${JSON.stringify({
            event: "image.prompt.prepared",
            ocr: prepared.ocrCount,
            failed: prepared.failedCount,
            visionRetry: prepared.visionRetry,
          })}`,
        );
      }
    }
    return super.call<T>(method, params, timeoutOverride);
  }
}
