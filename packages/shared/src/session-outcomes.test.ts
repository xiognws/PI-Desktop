import { describe, expect, it } from "vitest";
import type { AppNotification } from "./types/workspace.js";
import {
  latestSessionOutcomes,
  outcomeOfNotification,
  sessionOutcomeForErrorCode,
} from "./session-outcomes.js";

function notification(overrides: Partial<AppNotification> = {}): AppNotification {
  return {
    id: "n1",
    kind: "task.completed",
    sessionId: "s1",
    sessionTitle: "Session",
    turnId: "t1",
    createdAt: "2026-12-16T10:00:00.000Z",
    readAt: null,
    ...overrides,
  };
}

describe("session outcome mapping", () => {
  it("reads an interrupted error code as interrupted, not failed", () => {
    expect(sessionOutcomeForErrorCode("INTERRUPTED_TURN")).toBe("interrupted");
    expect(sessionOutcomeForErrorCode("PLAN_EXECUTION_INTERRUPTED")).toBe("interrupted");
    expect(sessionOutcomeForErrorCode("turn_aborted")).toBe("interrupted");
    expect(sessionOutcomeForErrorCode("PROVIDER_TRANSPORT")).toBe("failed");
    expect(sessionOutcomeForErrorCode(undefined)).toBe("failed");
  });

  it("maps a notification with the same code-aware rule the list refresh uses", () => {
    expect(outcomeOfNotification(notification({ kind: "task.completed" }))).toBe(
      "completed",
    );
    expect(
      outcomeOfNotification(
        notification({ kind: "task.failed", errorCode: "INTERRUPTED_TURN" }),
      ),
    ).toBe("interrupted");
    expect(
      outcomeOfNotification(
        notification({ kind: "task.failed", errorCode: "PROVIDER_ERROR" }),
      ),
    ).toBe("failed");
  });

  it("keeps the newest unread outcome per session and drops read rows", () => {
    expect(
      latestSessionOutcomes([
        notification({ id: "new", kind: "task.completed" }),
        notification({ id: "old", kind: "task.failed" }),
        notification({ id: "read", sessionId: "s2", readAt: "2026-12-16T11:00:00.000Z" }),
      ]),
    ).toEqual({ s1: "completed" });
  });
});
