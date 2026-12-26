import { describe, expect, it } from "vitest";
import { WORK_TURN_STEPS,
  DEFAULT_SMART_POLICY,
  decideTurnTier,
  migrateSmartPolicy,
  isSmartModeOptedOut,
  normalizeSmartPolicy,
  normalizeSmartSnapshot,
  normalizeSmartTemplate,
  shouldEscalate,
  smartPairIsDegenerate,
  smartTemplateFromSettings,
  snapshotFromTemplate,
  type SmartModeTemplate,
  type SmartTurnSignals,
  withSmartPair,
} from "./smart-mode.js";

const template: SmartModeTemplate = {
  id: "smart-default",
  name: "Smart",
  main: { providerId: "strong", modelId: "strong-1" },
  sub: { providerId: "cheap", modelId: "cheap-1" },
  policy: DEFAULT_SMART_POLICY,
};

const signals = (patch: Partial<SmartTurnSignals> = {}): SmartTurnSignals => ({
  prompt: "谢谢，很有帮助",
  attachments: 0,
  stagedMode: false,
  turnIndex: 3,
  stickyMain: 0,
  previousTurnUsedTools: false,
  subAvailable: true,
  ...patch,
});

/**
 * The router as it ships.
 *
 * Whole-turn routing is on by default together with delegation; `ROUTING_OFF` is
 * the shape a user gets by picking one model, and the rules below are the same
 * under both policies.
 */
const ROUTING_ON = { ...DEFAULT_SMART_POLICY, turnRouting: true };
const routeTurn = (patch: Partial<SmartTurnSignals> = {}) =>
  decideTurnTier(signals(patch), ROUTING_ON);

describe("smart mode policy normalization", () => {
  it("keeps defaults for a missing policy and clamps an unreasonable one", () => {
    expect(normalizeSmartPolicy(null)).toEqual(DEFAULT_SMART_POLICY);
    const clamped = normalizeSmartPolicy({
      escalateAfterToolErrors: 0,
      escalateAfterBudgetUsed: 5,
      stickyMainTurns: -3,
      simplePromptChars: 10,
    });
    expect(clamped.escalateAfterToolErrors).toBe(1);
    expect(clamped.escalateAfterBudgetUsed).toBe(1);
    expect(clamped.stickyMainTurns).toBe(0);
    expect(clamped.simplePromptChars).toBe(80);
    expect(clamped.turnRouting).toBe(DEFAULT_SMART_POLICY.turnRouting);
    expect(clamped.delegateToSub).toBe(DEFAULT_SMART_POLICY.delegateToSub);
  });

  it("refuses half a pair instead of inventing the missing model", () => {
    expect(normalizeSmartTemplate({ id: "x", main: template.main })).toBeNull();
    expect(normalizeSmartTemplate({ id: "x", main: template.main, sub: { providerId: " " , modelId: "" } })).toBeNull();
    expect(normalizeSmartTemplate(null)).toBeNull();
    expect(normalizeSmartTemplate({ ...template, name: "" })?.name).toBe("smart-default");
  });

  it("freezes the pair into a session snapshot", () => {
    const snapshot = snapshotFromTemplate(template);
    template.sub.modelId = "mutated-later";
    expect(snapshot.sub.modelId).toBe("cheap-1");
    expect(normalizeSmartSnapshot(snapshot)).toEqual(snapshot);
    expect(smartPairIsDegenerate({ ...snapshot, sub: { ...snapshot.main } })).toBe(true);
    expect(smartPairIsDegenerate(snapshot)).toBe(false);
  });
});

describe("turn routing", () => {
  it("routes by default: simple turns open on the worker, judgement turns on the strong half", () => {
    // The pair is a partition of labour, not a supervisor that opens every turn: the
    // strong half is paid for judgement (planning, multi-step work, code, tools, long
    // prompts), and every turn that argues for none of those is answered by the worker.
    expect(DEFAULT_SMART_POLICY.turnRouting).toBe(true);
    expect(DEFAULT_SMART_POLICY.delegateToSub).toBe(true);
    // A plain conversation turn is answered by the worker outright.
    expect(decideTurnTier(signals())).toEqual({ tier: "sub", reason: "simple-turn" });

    // The classifier still pulls judgement turns back to the strong half.
    expect(decideTurnTier(signals({ prompt: "跑一下测试" }), ROUTING_ON)).toEqual({
      tier: "main",
      reason: "tool-intent",
    });
    expect(routeTurn({ prompt: "重构这个模块的分层" })).toEqual({
      tier: "main",
      reason: "heavy-intent",
    });
  });

  const cases: Array<[string, Partial<SmartTurnSignals>, string]> = [
    ["an explicit tier outranks every rule", { override: "sub", prompt: "重构整个模块" }, "sub"],
    ["the first turn starts cheap", { turnIndex: 0, prompt: "你好" }, "sub"],
    ["attachments need a model that reads them", { attachments: 2, prompt: "这是什么" }, "main"],
    ["a staged run owns its own definition", { stagedMode: true, prompt: "继续" }, "main"],
    ["a recent escalation sticks", { stickyMain: 1, prompt: "谢谢" }, "main"],
  ];

  it.each(cases)("%s", (_label, patch, tier) => {
    expect(routeTurn(patch).tier).toBe(tier);
  });

  it("routes a short mechanical prompt to the cheap model", () => {
    expect(routeTurn({ prompt: "把这段话翻译成英文：今天天气不错" })).toEqual({
      tier: "sub",
      reason: "mechanical-intent",
    });
    expect(routeTurn({ prompt: "谢谢，很有帮助" })).toEqual({
      tier: "sub",
      reason: "simple-turn",
    });
  });

  it("keeps judgement on the strong model", () => {
    expect(routeTurn({ prompt: "为什么这个测试会间歇失败" })).toEqual({
      tier: "main",
      reason: "heavy-intent",
    });
    expect(routeTurn({ prompt: "重构这个模块的分层" }).tier).toBe("main");
    expect(routeTurn({ prompt: "design a migration for the settings store" }).tier).toBe("main");
  });

  it("orchestrates code and tool work on the strong model", () => {
    // A work turn is dispatched and judged, not typed by the paid half: the strong
    // model plans, hands each package to the worker, and verifies the report. That
    // keeps the shell, the edits and the test runs on the free half while the paid
    // half spends a few steps on judgement instead of the whole turn on typing.
    expect(routeTurn({ prompt: "看看 src/app.ts 里的实现" })).toEqual({
      tier: "main",
      reason: "code-prompt",
    });
    expect(routeTurn({ prompt: "```ts\nconst a = 1\n```" }).tier).toBe("main");
    expect(routeTurn({ prompt: "跑一下测试" })).toEqual({
      tier: "main",
      reason: "tool-intent",
    });
    expect(routeTurn({ prompt: "谢谢", previousTurnUsedTools: true })).toEqual({
      tier: "sub",
      reason: "tool-followup",
    });
    // The first turn is an instruction, not a hard task.
    expect(routeTurn({ prompt: "先看看仓库结构", turnIndex: 0 })).toEqual({
      tier: "sub",
      reason: "first-turn",
    });
  });

  it("sends a picture to the half that can see it, and nothing else there", () => {
    // Ability outranks economy: a text-only model cannot read a photo no matter how
    // cheap it is, and answering about an image it never saw is worse than paying.
    const seeingCheap = { vision: true, imageGeneration: false };
    const blindCheap = { vision: false, imageGeneration: false };

    expect(routeTurn({ prompt: "这张图里是什么", imageAttachments: 1, subCapabilities: seeingCheap })).toEqual({
      tier: "sub",
      reason: "capability-sub",
    });
    expect(routeTurn({ prompt: "这张图里是什么", imageAttachments: 1, subCapabilities: blindCheap })).toEqual({
      tier: "main",
      reason: "capability-main",
    });
    // Unknown capabilities are not permission: the pair must not guess.
    expect(routeTurn({ prompt: "这张图里是什么", imageAttachments: 1 }).tier).toBe("main");

    // An image the turn is asked to produce is the same question.
    const drawingCheap = { vision: false, imageGeneration: true };
    expect(routeTurn({ prompt: "帮我画一张猫", subCapabilities: drawingCheap })).toEqual({
      tier: "sub",
      reason: "capability-sub",
    });
    expect(routeTurn({ prompt: "帮我画一张猫", subCapabilities: blindCheap })).toEqual({
      tier: "main",
      reason: "capability-main",
    });
    // Merely mentioning an image is not asking for one.
    // (A prompt with a judgement word in it goes to the strong half for that reason,
    // not for this one, so the case uses a plain statement about images.)
    expect(routeTurn({ prompt: "图片查看器空白了", subCapabilities: seeingCheap })).toEqual({
      tier: "sub",
      reason: "simple-turn",
    });
  });

  it("treats a continuation after real work as the middle of that work", () => {
    // "继续会话id=…" is twenty characters and can stand for hundreds of tool calls. Every
    // VVSP-Next turn of this shape was routed cheap today, thirteen in a row in one
    // session, and eight of those turns were aborted.
    expect(routeTurn({ prompt: "继续会话id=4cc6ae0a 的后面做", previousTurnSteps: 3 })).toEqual({
      tier: "main",
      reason: "continuation-main",
    });
    expect(routeTurn({ prompt: "接着做吧", previousTurnSteps: 12 })).toEqual({
      tier: "main",
      reason: "continuation-main",
    });
    // With nothing behind it there is nothing to continue: the phrase is conversation.
    expect(routeTurn({ prompt: "继续", previousTurnSteps: 0 })).toEqual({
      tier: "sub",
      reason: "simple-turn",
    });
  });

  it("supervises the turn after a long one, however short the prompt is", () => {
    // The live case: "继续会话…" started a 758-step, 135-tool-error turn on the cheap
    // half. Words cannot see that; the previous turn's step count can.
    expect(routeTurn({ prompt: "继续", previousTurnSteps: WORK_TURN_STEPS })).toEqual({
      tier: "main",
      reason: "work-followup",
    });
    // One call short of the threshold is still a follow-up, not work. The prompt here is
    // deliberately not a continuation word, or the rule below would claim it instead.
    expect(routeTurn({ prompt: "谢谢", previousTurnSteps: WORK_TURN_STEPS - 1 })).toEqual({
      tier: "sub",
      reason: "simple-turn",
    });
    // An unusable cheap half must say so rather than claim it routed there.
    expect(
      decideTurnTier(signals({ prompt: "继续", previousTurnSteps: WORK_TURN_STEPS, subAvailable: false }), ROUTING_ON),
    ).toEqual({ tier: "main", reason: "work-followup", downgradedFrom: "sub" });
  });

  it("pays for size only when the prompt is genuinely a big job", () => {
    expect(routeTurn({ prompt: "x".repeat(700) }).tier).toBe("sub");
    expect(routeTurn({ prompt: "x".repeat(DEFAULT_SMART_POLICY.mainPromptChars + 1) })).toEqual({
      tier: "main",
      reason: "long-prompt",
    });
  });

  it("pays for orchestration on work turns and nothing on conversation", () => {
    // The split the pair is tuned for: a turn that changes the workspace is
    // *dispatched* by the strong half (plan, hand a package to the worker, judge the
    // report), while a turn that only talks stays free. The paid half therefore does
    // a few steps of judgement per work turn instead of the whole turn of typing.
    const work = [
      "跑一下测试",
      "看看 src/app.ts 里的实现",
      "Commit 这些改动",
      "为什么会间歇失败",
      "重构 registry 的分层",
      "帮我把这个函数改名",
    ];
    for (const prompt of work) {
      const decision = routeTurn({ prompt, turnIndex: 2 });
      expect({ prompt, tier: decision.tier }).toEqual({ prompt, tier: "main" });
    }
    const conversation = [
      "先看看仓库结构",
      "把这段话翻译成英文：今天天气不错",
      "总结一下这个会话",
      "谢谢",
    ];
    for (const prompt of conversation) {
      const decision = routeTurn({ prompt, turnIndex: 2 });
      expect({ prompt, tier: decision.tier }).toEqual({ prompt, tier: "sub" });
    }
  });

  it("stays on the strong model when the cheap half is unusable", () => {
    const decision = routeTurn({ prompt: "谢谢", subAvailable: false });
    expect(decision).toEqual({ tier: "main", reason: "simple-turn", downgradedFrom: "sub" });
    // An explicit override is the user's call, not the router's to overrule.
    expect(routeTurn({ prompt: "谢谢", subAvailable: false, override: "sub" }).tier).toBe("sub");
  });

  it("turns routing off without turning smart mode off", () => {
    const decision = decideTurnTier(signals(), { ...DEFAULT_SMART_POLICY, turnRouting: false });
    expect(decision).toEqual({ tier: "main", reason: "smart-off" });
  });
});

describe("in-turn escalation", () => {
  it("only escalates a turn that is actually running cheap", () => {
    expect(shouldEscalate({ onSub: false, consecutiveToolErrors: 9, steps: 99, stepBudget: 100 }))
      .toEqual({ escalate: false });
  });

  it("waits for evidence: repeated tool failures or a spent budget", () => {
    expect(shouldEscalate({ onSub: true, consecutiveToolErrors: 2, steps: 1, stepBudget: 100 }))
      .toEqual({ escalate: false });
    // Three in a row: at a measured ten percent failure rate, two in a row is ordinary
    // in any turn of twenty steps, and it used to end the cheap attempt (75 of 92
    // hand-overs over eight days came from this one rule).
    expect(shouldEscalate({ onSub: true, consecutiveToolErrors: 3, steps: 1, stepBudget: 100 }))
      .toEqual({ escalate: true, reason: "tool-errors" });
    expect(shouldEscalate({ onSub: true, consecutiveToolErrors: 0, steps: 60, stepBudget: 100 }))
      .toEqual({ escalate: true, reason: "budget" });
    // A turn with no declared budget never escalates on a ratio it cannot compute; the
    // absolute step ceiling still governs it, and 80 is where that now sits.
    expect(shouldEscalate({ onSub: true, consecutiveToolErrors: 0, steps: 79, stepBudget: 0 }))
      .toEqual({ escalate: false });
    expect(shouldEscalate({ onSub: true, consecutiveToolErrors: 0, steps: 90, stepBudget: 0 }))
      .toEqual({ escalate: true, reason: "steps" });
  });

  it("stops a turn whose failures are spread out, or that simply runs too long", () => {
    // 135 failures, none of them in a row: the consecutive trigger never fired on the
    // live turn. Total failures and an absolute step ceiling are what can fire.
    expect(
      shouldEscalate({ onSub: true, consecutiveToolErrors: 1, totalToolErrors: 12, steps: 3, stepBudget: 0 }),
    ).toEqual({ escalate: true, reason: "tool-errors-total" });
    expect(
      shouldEscalate({ onSub: true, consecutiveToolErrors: 0, totalToolErrors: 1, steps: 80, stepBudget: 0 }),
    ).toEqual({ escalate: true, reason: "steps" });
    // Under both limits the turn keeps its cheap attempt.
    expect(
      shouldEscalate({ onSub: true, consecutiveToolErrors: 1, totalToolErrors: 11, steps: 79, stepBudget: 0 }),
    ).toEqual({ escalate: false });
  });
});

describe("the app-wide pair", () => {
  it("needs both halves, and reads settings defensively", () => {
    expect(smartTemplateFromSettings(null)).toBeNull();
    expect(
      smartTemplateFromSettings({
        smartModeMainProviderId: "strong",
        smartModeMainModelId: "strong-1",
        smartModeSubProviderId: "cheap",
        smartModeSubModelId: "  ",
      }),
    ).toBeNull();
  });

  it("builds a frozen pair whose policy follows the two switches", () => {
    const template = smartTemplateFromSettings({
      smartModeMainProviderId: " strong ",
      smartModeMainModelId: "strong-1",
      smartModeSubProviderId: "cheap",
      smartModeSubModelId: "cheap-1",
      smartModeTurnRouting: false,
      smartModeDelegateToSub: false,
    });
    expect(template?.main).toEqual({ providerId: "strong", modelId: "strong-1" });
    expect(template?.policy.turnRouting).toBe(false);
    expect(template?.policy.delegateToSub).toBe(false);
    // An explicit `false` is honoured; only an unset switch takes the default.
    const fromSettings = smartTemplateFromSettings({
      smartModeMainProviderId: "a",
      smartModeMainModelId: "a-1",
      smartModeSubProviderId: "b",
      smartModeSubModelId: "b-1",
    });
    // Unset switches keep the defaults: routing on, with delegation.
    expect(fromSettings?.policy.turnRouting).toBe(true);
    expect(fromSettings?.policy.delegateToSub).toBe(true);
  });

  it("re-points a session that still names the previous pair", () => {
    // The reported failure: the pair was edited to the free cheap model, the
    // settings page showed it, and an older session kept delegating to the model
    // it had frozen months of turns ago. A launch reconciles the session against
    // the settings, so this is the value it must produce.
    const frozen = snapshotFromTemplate({
      ...template,
      main: { providerId: "old-strong", modelId: "old-strong-1" },
      sub: { providerId: "old-cheap", modelId: "old-cheap-1" },
    });
    const live = smartTemplateFromSettings({
      smartModeMainProviderId: "workbuddy",
      smartModeMainModelId: "deepseek-v4.1-flash",
      smartModeSubProviderId: "workbuddy",
      smartModeSubModelId: "hy4flash-free",
    });
    const reconciled = withSmartPair(frozen, { main: live!.main, sub: live!.sub });
    expect(reconciled.main).toEqual({ providerId: "workbuddy", modelId: "deepseek-v4.1-flash" });
    expect(reconciled.sub).toEqual({ providerId: "workbuddy", modelId: "hy4flash-free" });
    // The session's own policy and label travel with the snapshot: only the two
    // bindings are the settings' business.
    expect(reconciled.policy).toEqual(frozen.policy);
    expect(reconciled.templateId).toBe(frozen.templateId);
    expect(reconciled).not.toBe(frozen);
    expect(frozen.sub).toEqual({ providerId: "old-cheap", modelId: "old-cheap-1" });
  });

  it("leaves a session that already matches alone, by identity", () => {
    const current = snapshotFromTemplate(template);
    // Identity is the signal the launch uses to decide whether a repair is due;
    // a copy would make every turn rewrite every session.
    expect(withSmartPair(current, { main: template.main, sub: template.sub })).toBe(current);
    expect(
      withSmartPair(current, { main: template.main, sub: { providerId: "cheap", modelId: "other" } }),
    ).not.toBe(current);
  });
});

describe("the opt-out marker", () => {
  it("tells a session that picked one model apart from one never configured", () => {
    expect(isSmartModeOptedOut({ enabled: false })).toBe(true);
    expect(isSmartModeOptedOut({ ...DEFAULT_SMART_POLICY, enabled: false })).toBe(true);
    expect(isSmartModeOptedOut(null)).toBe(false);
    expect(isSmartModeOptedOut(undefined)).toBe(false);
    expect(isSmartModeOptedOut(template ? snapshotFromTemplate(template) : null)).toBe(false);
  });
});

describe("smart-mode policy migration", () => {
  it("carries a session that never touched the thresholds forward", () => {
    // What every session stored before the thresholds were re-measured: nobody chose
    // any of these numbers.
    const stored = {
      ...DEFAULT_SMART_POLICY,
      escalateAfterToolErrors: 2,
      escalateAfterTotalToolErrors: 8,
      escalateAfterSteps: 120,
    };
    const migrated = migrateSmartPolicy(stored);
    expect(migrated.escalateAfterToolErrors).toBe(3);
    expect(migrated.escalateAfterTotalToolErrors).toBe(12);
    expect(migrated.escalateAfterSteps).toBe(80);
    expect(migrated.turnRouting).toBe(true);
  });

  it("carries a session that only froze the previous routing default", () => {
    // The shipped default until it was reverted: every number equal to the current
    // default, with `turnRouting` off. Only that exact shape is re-decided, so a
    // session that edited any one number keeps what it stored.
    const stored = { ...DEFAULT_SMART_POLICY, turnRouting: false };
    expect(migrateSmartPolicy(stored)).toEqual(DEFAULT_SMART_POLICY);

    const edited = { ...DEFAULT_SMART_POLICY, turnRouting: false, escalateAfterSteps: 200 };
    expect(migrateSmartPolicy(edited)).toEqual(edited);
  });

  it("leaves a policy someone actually chose alone", () => {
    const chosen = {
      ...DEFAULT_SMART_POLICY,
      escalateAfterToolErrors: 2,
      escalateAfterTotalToolErrors: 20,
      escalateAfterSteps: 120,
    };
    expect(migrateSmartPolicy(chosen)).toEqual(chosen);
  });

  it("reaches a session through the snapshot a session actually loads", () => {
    const snapshot = normalizeSmartSnapshot({
      templateId: "t",
      templateName: "T",
      main: { providerId: "p", modelId: "m" },
      sub: { providerId: "q", modelId: "n" },
      policy: {
        ...DEFAULT_SMART_POLICY,
        turnRouting: true,
        escalateAfterToolErrors: 2,
        escalateAfterTotalToolErrors: 8,
        escalateAfterSteps: 120,
      },
    });
    expect(snapshot?.policy.escalateAfterSteps).toBe(80);
  });

  it("does not rewrite a saved template", () => {
    const stored = normalizeSmartTemplate({
      id: "t",
      name: "T",
      main: { providerId: "p", modelId: "m" },
      sub: { providerId: "q", modelId: "n" },
      policy: {
        ...DEFAULT_SMART_POLICY,
        escalateAfterToolErrors: 2,
        escalateAfterTotalToolErrors: 8,
        escalateAfterSteps: 120,
      },
    });
    expect(stored?.policy.escalateAfterSteps).toBe(120);
  });
});

describe("intents the shell grew after the classifier was written", () => {
  const main = (prompt: string) => decideTurnTier(signals({ prompt }), ROUTING_ON);

  it("sends browser, hook, plugin and skill work to the main model", () => {
    for (const prompt of [
      "打开浏览器把这个页面的元素标注一下",
      "configure a PreToolUse hook that runs the license checker",
      "给这个插件加一个设置页",
      "把这个技能的描述改短一点",
      "annotate the element under the cursor",
    ]) {
      expect(main(prompt).tier, prompt).toBe("main");
      expect(main(prompt).reason, prompt).toBe("tool-intent");
    }
  });

  it("still keeps ordinary conversation on the cheap half", () => {
    for (const prompt of ["谢谢，很有帮助", "今天几号了", "这个功能挺不错的"]) {
      expect(main(prompt).tier, prompt).toBe("sub");
    }
  });
});

describe("the default policy partitions simple turns to the worker half", () => {
  // The deliverable of this matrix: with no explicit policy, a turn that argues for
  // judgement stays on the strong half and everything else is answered by the worker.
  const route = (patch: Partial<SmartTurnSignals>) => decideTurnTier(signals(patch));

  it("answers short questions and small talk on the worker", () => {
    for (const prompt of ["明天几点开会？", "好的，谢谢", "what does this error mean"]) {
      expect(route({ prompt }).tier, prompt).toBe("sub");
    }
    // Nothing else claimed the turn, so it fell through to the simplest shape.
    expect(route({ prompt: "谢谢，很有帮助" })).toEqual({ tier: "sub", reason: "simple-turn" });
  });

  it("hands a single-step transformation to the worker", () => {
    for (const prompt of [
      "把这段话翻译成英文：这段日志看不懂",
      "summarize this paragraph in one sentence",
    ]) {
      expect(route({ prompt }), prompt).toEqual({ tier: "sub", reason: "mechanical-intent" });
    }
  });
  it("keeps a multi-step task on the main model", () => {
    const prompt = `${"把会话恢复流程按时间顺序整理成文档，".repeat(120)}最后一节列出失败分支。`;
    expect(route({ prompt })).toEqual({ tier: "main", reason: "long-prompt" });
  });

  it("keeps tool work on the main model, which delegates the mechanics", () => {
    expect(route({ prompt: "跑一下测试" })).toEqual({ tier: "main", reason: "tool-intent" });
  });

  it("keeps planning and diagnosis on the main model", () => {
    expect(route({ prompt: "为什么这个测试偶发失败" })).toEqual({
      tier: "main",
      reason: "heavy-intent",
    });
  });

  it("lets an explicit model choice outrank the default", () => {
    expect(route({ prompt: "跑一下测试", override: "sub" })).toEqual({
      tier: "sub",
      reason: "user-override",
    });
    expect(route({ prompt: "谢谢", override: "main" })).toEqual({
      tier: "main",
      reason: "user-override",
    });
  });
});
