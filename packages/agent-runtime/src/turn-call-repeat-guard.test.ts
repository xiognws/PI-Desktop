import { afterEach, describe, expect, it } from "vitest";
import { TurnCallRepeatGuard } from "./turn-call-repeat-guard.js";

const originalEnv = process.env.PI_TURN_CALL_REPEAT_GUARD;

afterEach(() => {
  if (originalEnv === undefined) delete process.env.PI_TURN_CALL_REPEAT_GUARD;
  else process.env.PI_TURN_CALL_REPEAT_GUARD = originalEnv;
});

const read = (path: string, extra: Record<string, unknown> = {}) => ({
  name: "Read",
  arguments: { path, ...extra },
});

/** A call that ran to completion, the way the runtime reports it. */
function executed(
  guard: TurnCallRepeatGuard,
  call: { id?: string; name: string; arguments?: unknown },
): void {
  expect(guard.refuse(call)).toBeUndefined();
  guard.confirm(call);
}

describe("TurnCallRepeatGuard", () => {
  it("refuses an identical read-only call that already completed", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, read("a.ts"));
    const refusal = guard.refuse(read("a.ts"));
    expect(refusal?.block).toBe(true);
    expect(refusal?.reason).toContain("completed step 1");
    expect(refusal?.reason).toContain("use it instead of calling again");
  });

  it("allows the same tool with different arguments", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, read("a.ts"));
    expect(guard.refuse(read("a.ts", { offset: 20 }))).toBeUndefined();
    expect(guard.refuse({ name: "Grep", arguments: { pattern: "x" } })).toBeUndefined();
  });

  it("does not refuse a call that never completed", () => {
    const guard = new TurnCallRepeatGuard();
    // Refused by another gate or a permission check: no result reached the model.
    expect(guard.refuse(read("a.ts"))).toBeUndefined();
    expect(guard.refuse(read("a.ts"))).toBeUndefined();
  });

  it("does not record its own refusal as a completed call", () => {
    const guard = new TurnCallRepeatGuard();
    const call = { id: "call-2", ...read("a.ts") };
    executed(guard, { id: "call-1", ...read("a.ts") });
    expect(guard.refuse(call)?.block).toBe(true);
    guard.confirm(call);
    // Still the first call's step, not a second recorded copy.
    expect(guard.refuse(read("a.ts"))?.reason).toContain("completed step 1");
  });

  it("treats argument key order as irrelevant", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, { name: "Read", arguments: { path: "a.ts", offset: 1 } });
    expect(guard.refuse({ name: "Read", arguments: { offset: 1, path: "a.ts" } })?.block).toBe(true);
  });

  it("forgets earlier reads once any other tool runs", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, read("a.ts"));
    expect(guard.refuse({ name: "Bash", arguments: { command: "touch a.ts" } })).toBeUndefined();
    expect(guard.refuse(read("a.ts"))).toBeUndefined();
  });

  it("forgets earlier reads after a non-read tool such as Task", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, read("a.ts"));
    expect(guard.refuse({ name: "Task", arguments: { agent: "explorer" } })).toBeUndefined();
    expect(guard.refuse(read("a.ts"))).toBeUndefined();
  });

  it("does not confuse two different read-only tools with identical arguments", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, { name: "Glob", arguments: { pattern: "*.ts" } });
    expect(guard.refuse({ name: "Grep", arguments: { pattern: "*.ts" } })).toBeUndefined();
  });

  it("can be disabled by environment", () => {
    process.env.PI_TURN_CALL_REPEAT_GUARD = "0";
    const guard = new TurnCallRepeatGuard();
    executed(guard, read("a.ts"));
    expect(guard.refuse(read("a.ts"))).toBeUndefined();
  });

  it("keeps the refusal text actionable rather than silent", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, { name: "Grep", arguments: { pattern: "foo" } });
    const refusal = guard.refuse({ name: "Grep", arguments: { pattern: "foo" } });
    expect(refusal?.reason).toContain("Grep");
    expect(refusal?.reason).toContain("no write or shell command has run since");
    expect(refusal?.reason).toContain("Only repeat the call if the arguments change");
  });

  it("bounds its own memory for very long requests", () => {
    const guard = new TurnCallRepeatGuard();
    for (let index = 0; index < 300; index += 1) executed(guard, read(`file-${index}.ts`));
    expect(guard.refuse(read("file-299.ts"))?.block).toBe(true);
    expect(guard.refuse(read("file-0.ts"))).toBeUndefined();
  });

  it("forgets the previous request once the next one starts", () => {
    const guard = new TurnCallRepeatGuard();
    executed(guard, read("a.ts"));
    expect(guard.refuse(read("a.ts"))?.block).toBe(true);
    guard.reset();
    expect(guard.refuse(read("a.ts"))).toBeUndefined();
    executed(guard, read("a.ts"));
    expect(guard.refuse(read("a.ts"))?.reason).toContain("completed step 1 of this request");
  });
});
