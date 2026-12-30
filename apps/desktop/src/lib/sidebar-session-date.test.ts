import { describe, expect, it } from "vitest";

import { formatSessionLastReplyDate } from "./sidebar-session-date";

const now = new Date("2026-03-10T12:00:00.000Z");
const updatedAgo = (ms: number) => new Date(now.getTime() - ms).toISOString();

describe("formatSessionLastReplyDate", () => {
  it("keeps minute resolution inside the first hour", () => {
    expect(formatSessionLastReplyDate(updatedAgo(30 * 1000), now, "zh-CN")).toBe("0分钟前");
    expect(formatSessionLastReplyDate(updatedAgo(5 * 60 * 1000), now, "zh-CN")).toBe("5分钟前");
    expect(formatSessionLastReplyDate(updatedAgo(59 * 60 * 1000), now, "zh-CN")).toBe("59分钟前");
  });

  it("steps up to hours, then days", () => {
    expect(formatSessionLastReplyDate(updatedAgo(60 * 60 * 1000), now, "zh-CN")).toBe("1小时前");
    expect(formatSessionLastReplyDate(updatedAgo(5 * 60 * 60 * 1000), now, "zh-CN")).toBe(
      "5小时前",
    );
    expect(formatSessionLastReplyDate(updatedAgo(23 * 60 * 60 * 1000), now, "zh-CN")).toBe(
      "23小时前",
    );
    expect(formatSessionLastReplyDate(updatedAgo(25 * 60 * 60 * 1000), now, "zh-CN")).toBe("1天前");
  });

  it("falls back to a calendar date past a week", () => {
    expect(formatSessionLastReplyDate(updatedAgo(9 * 24 * 60 * 60 * 1000), now, "zh-CN")).toBe(
      "3月1日",
    );
  });

  it("returns nothing without a usable timestamp", () => {
    expect(formatSessionLastReplyDate(undefined, now, "zh-CN")).toBe("");
    expect(formatSessionLastReplyDate("not-a-date", now, "zh-CN")).toBe("");
  });
});
