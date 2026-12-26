/**
 * Smart mode: one conversation served by a pair of models instead of one.
 *
 * The main model keeps the conversation — planning, hard reasoning, the answer a
 * person reads. The sub model is the cheaper one: mechanical turns run on it,
 * and mechanical work inside a main turn is delegated to it. Two rules make that
 * a token saving rather than a coin flip, and both live here because both the
 * renderer and Electron main have to agree on them:
 *
 * - **Routing is deterministic.** No classifier call, no extra request: the
 *   signals that decide a tier are the ones already in hand before dispatch
 *   (prompt text, attachments, staged mode, session history). A turn that costs
 *   nothing to classify is the only kind of classification that can pay for
 *   itself.
 * - **Cheap first, escalate on evidence.** A turn starts on the sub model only
 *   when the signals say it is mechanical; the kernel escalates it to the main
 *   model when the work itself proves otherwise (tool errors, budget). The
 *   escalation reuses the transcript, so nothing is paid for twice except one
 *   re-send to the stronger model.
 *
 * Everything in this module is pure: no storage, no provider access, no I/O.
 * Electron main owns credential resolution and the kernel owns the in-turn
 * escalation; this module only says *which tier* and *why*.
 */

/** One provider/model binding, spelled the way every other model surface does. */
export type SmartBinding = {
  providerId: string;
  modelId: string;
};

/** Which model serves the turn. `main` is the strong one, `sub` the cheap one. */
export type SmartTier = "main" | "sub";

/**
 * Why a turn landed on its tier. Stable strings: they are logged, shown in the
 * transcript's routing notice and counted in the token report, so renaming one
 * is a data migration rather than a refactor.
 */
export type SmartRouteReason =
  /**
   * The turn stays on the main model: no snapshot, or turn routing disabled.
   * The name predates the supervisor/worker split and is kept because these
   * strings are logged and counted.
   */
  | "smart-off"
  /** The user named the tier for this turn. */
  | "user-override"
  /** Attachments need a model that can read them, and the pair does not guarantee it. */
  | "attachments"
  /** A staged plan/goal run: the run's own definition decides, not the router. */
  | "staged-mode"
  /** The first turn of a session is usually an instruction, not a hard task. */
  | "first-turn"
  /** A recent turn escalated, so the next one starts strong. */
  | "sticky-main"
  /** The sub binding cannot be resolved (missing key, disabled provider). */
  | "sub-unavailable"
  /** The prompt is longer than a mechanical turn is expected to be. */
  | "long-prompt"
  /** Code, a stack trace or a file path: the strong model reads it. */
  | "code-prompt"
  /** Words that ask for judgement rather than transformation. */
  | "heavy-intent"
  /** Words that ask for a mechanical transformation, with no tool intent. */
  | "mechanical-intent"
  /** Words that will need tools; a small model can run them, and escalate if stuck. */
  | "tool-intent"
  /** The previous turn used tools, so this one continues that work. */
  | "tool-followup"
  /**
   * The previous turn was long enough to be work, so this one is supervised even
   * when the prompt is three words. `steps` is the only measure of what a turn
   * actually cost, and it survives in the router's own state.
   */
  | "work-followup"
  /**
   * The prompt says "continue" and the previous turn did real work, so this one is the
   * middle of that work and is supervised.
   */
  | "continuation-main"
  /** The turn needs eyes or an image and the cheap half has them: cheap wins. */
  | "capability-sub"
  /** The turn needs eyes or an image and the cheap half has not: only the strong half can do it. */
  | "capability-main"
  /** Short, no tool intent, and the previous turn needed no tools either. */
  | "simple-turn"
  /** Nothing argued for the cheap model, so quality wins. */
  | "default-main";

/**
 * Tool calls in one turn above which the *next* turn is supervised.
 *
 * Measured, not guessed: the turn that motivated this spent 758 steps and 135 tool
 * errors on the cheap half while the strong half never saw the work. A turn of forty
 * calls is already a session of work, and a follow-up to it is never a chat turn.
 */
export const WORK_TURN_STEPS = 40;

/** Turn-level policy. Every field has a default; the renderer edits a copy. */
export type SmartModePolicy = {
  /**
   * Route whole turns to the sub model. On — the default — a turn that argues for
   * no judgement is answered by the worker end to end, and the main model opens
   * only the turns that argue for one. Off keeps every turn on the main model,
   * which then supervises and delegates the execution through `Task`; that shape
   * is the more expensive one, and it stays available.
   *
   * `decideTurnTier` decides, and the rule table is ordered quality-first: long
   * prompts, planning and diagnosis, code and tool work, staged runs and
   * continuations of real work are all evaluated before any cheapness rule, so the
   * only turns that reach the worker are the ones nothing argued for. A worker turn
   * is not unsupervised either: the escalation brake hands it back to the main
   * model on tool-failure or step evidence, and the next turns stay there.
   */
  turnRouting: boolean;
  /** Consecutive tool failures inside a sub turn that escalate it. */
  escalateAfterToolErrors: number;
  /**
   * Total tool failures in a sub turn that escalate it, consecutive or not.
   *
   * Measured on a live turn: 135 failures, none of them in a row, so the consecutive
   * trigger never fired while the turn burned two and a half hours.
   */
  escalateAfterTotalToolErrors: number;
  /** Steps a sub turn may spend at all before it hands over. */
  escalateAfterSteps: number;
  /** Fraction of the step budget (0–1) after which a sub turn escalates. */
  escalateAfterBudgetUsed: number;
  /** Turns held on the main model after an escalation. */
  stickyMainTurns: number;
  /** Character count above which a prompt is never a "simple turn". */
  simplePromptChars: number;
  /**
   * Character count above which the turn goes to the strong model no matter what
   * the words say. Separate from `simplePromptChars` because length alone is not
   * difficulty: a two-line prompt that asks for a 300-line file is the hard case,
   * and a long paste that says "summarize" is not.
   */
  mainPromptChars: number;
  /** `Task` without `model` runs the delegate on the sub model. */
  delegateToSub: boolean;
};

/**
 * The policy this build shipped before the thresholds were re-measured.
 *
 * A session snapshots its policy, which is what keeps an edited template from rewriting
 * conversations that already exist. It also means a session that never changed anything
 * would keep a rule this build no longer believes in. A policy identical to this one is
 * therefore read as "nobody chose these numbers" and carried forward; anything else is a
 * decision someone made and is left exactly as it is.
 *
 * Templates are not migrated: a template is a saved artifact the user can see and edit in
 * settings, so its numbers are theirs even when they match the old defaults.
 */
const PREVIOUS_DEFAULT_POLICY: SmartModePolicy = {
  turnRouting: true,
  escalateAfterToolErrors: 2,
  escalateAfterTotalToolErrors: 8,
  escalateAfterSteps: 120,
  escalateAfterBudgetUsed: 0.6,
  stickyMainTurns: 1,
  simplePromptChars: 600,
  mainPromptChars: 1800,
  delegateToSub: true,
};

/**
 * Carry an untouched session policy forward; leave a customised one alone.
 *
 * Two shapes count as "nobody chose these numbers": the thresholds this build shipped
 * before they were re-measured, and the routing default it shipped until whole-turn
 * routing was put back on. A session that froze either shape is re-decided; a session
 * that differs in any single field keeps what it stored.
 */
export function migrateSmartPolicy(policy: SmartModePolicy): SmartModePolicy {
  const keys = Object.keys(DEFAULT_SMART_POLICY) as (keyof SmartModePolicy)[];
  const superseded = [PREVIOUS_DEFAULT_POLICY, SUPERSEDED_DEFAULT_POLICY];
  const untouched = superseded.some((fingerprint) =>
    keys.every((key) => policy[key] === fingerprint[key]),
  );
  return untouched ? { ...DEFAULT_SMART_POLICY } : policy;
}

/**
 * The pair is a worker and a judge, and the default spends the judge only where it
 * earns its cost.
 *
 * A turn that argues for no judgement — a short question, small talk, a single-step
 * transformation, the first turn of a session — is answered by the sub model end to
 * end (`turnRouting`, on by default). The main model opens only the turns that argue
 * for it: a long or multi-step request, planning or diagnosis, code and tool work, a
 * continuation of real work, a staged run. When it does open one, it scopes the work,
 * dispatches the mechanics through `Task` and judges each report (`delegateToSub`).
 *
 * The two mechanisms compose: routing decides which half owns the turn, delegation
 * decides how a turn the strong half owns is carved up. An earlier build shipped
 * routing on with a classifier that had no strong-half rules worth the name and no
 * supervision of the cheap turns (one audit: 70 of 93 turns on the worker, 29
 * aborted). What makes it safe now is the rule table below — every quality rule is
 * evaluated before any cheapness rule — plus the escalation brake, which hands a
 * worker turn back to the strong half on tool-failure or step evidence.
 *
 * `turnRouting: false` keeps every turn on the strong half, which still delegates the
 * mechanics. That is the more expensive shape, and it stays available.
 */
export const DEFAULT_SMART_POLICY: SmartModePolicy = {
  // On: a turn that argues for no judgement is the worker's, and the strong half is
  // paid for the turns that carry one (see the rules in `decideTurnTier`).
  turnRouting: true,
  // Two consecutive failures handed the turn over on a rule the cheap half did not
  // deserve: measured over eight days, 75 of 92 hand-overs were this brake, and the
  // cheap half's tool-error rate (10.6%) was *lower* than the strong half's (14.4%).
  // At ten percent per call, two in a row is ordinary in any turn of twenty steps.
  escalateAfterToolErrors: 3,
  // Spread-out failures are still evidence, but eight of them is a short turn's worth
  // of ordinary flakiness. Twelve keeps the escape hatch for a genuinely stuck turn.
  escalateAfterTotalToolErrors: 12,
  // Past eighty steps the "cheap" attempt has been long enough to look like real work,
  // and every further step pays the full prompt again on the cheaper-but-slower half.
  escalateAfterSteps: 80,
  escalateAfterBudgetUsed: 0.6,
  stickyMainTurns: 1,
  simplePromptChars: 600,
  mainPromptChars: 1800,
  delegateToSub: true,
};

/**
 * The default this build shipped while whole-turn routing was off: identical to
 * {@link DEFAULT_SMART_POLICY} except for the switch itself.
 *
 * A session frozen with exactly this shape never chose it — the routing default was
 * flipped off, then on again — so {@link migrateSmartPolicy} re-decides it instead of
 * leaving an existing conversation on the expensive half forever. A session that
 * edited any field keeps what it stored, including one that deliberately turned
 * routing off together with some other threshold.
 */
const SUPERSEDED_DEFAULT_POLICY: SmartModePolicy = {
  ...DEFAULT_SMART_POLICY,
  turnRouting: false,
};

/**
 * A model template: the pair plus its policy, as the user saved it. Templates
 * live in app settings; a session keeps a {@link SmartModeSnapshot} instead so
 * editing a template never rewrites conversations that already exist.
 */
export type SmartModeTemplate = {
  /** Stable id, used as the session snapshot's `templateId`. */
  id: string;
  /** Display name; user-editable, defaults to the pair's own description. */
  name: string;
  main: SmartBinding;
  sub: SmartBinding;
  policy: SmartModePolicy;
};

/**
 * What a session stores. A snapshot, not a reference: the pair a conversation
 * ran on must not change because the template was edited afterwards.
 */
export type SmartModeSnapshot = {
  templateId: string;
  templateName: string;
  main: SmartBinding;
  sub: SmartBinding;
  policy: SmartModePolicy;
};

/**
 * Whether a stored Smart-mode value is the explicit "I picked one model" marker.
 *
 * A session that was never configured and a session the user switched away from
 * both read as "no pair", and the difference decides whether the settings pair may
 * be adopted on the next turn. The marker is a stored `{"enabled":false}` so the
 * two never blur again, and smart mode can then be on by default without
 * overruling a choice somebody already made.
 */
export function isSmartModeOptedOut(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { enabled?: unknown }).enabled === false
  );
}

/** `providerId/modelId`, the key shape the delegation catalog already uses. */
export function smartBindingKey(binding: SmartBinding): string {
  return `${binding.providerId}/${binding.modelId}`;
}

export function sameSmartBinding(
  left: SmartBinding | null | undefined,
  right: SmartBinding | null | undefined,
): boolean {
  if (!left || !right) return false;
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const finiteOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/**
 * Coerce a stored or edited policy into a usable one.
 *
 * Settings rows are user-writable and old documents predate new fields, so a
 * missing or nonsensical value must fall back to the default instead of
 * disabling routing or setting a threshold that can never be reached.
 */
export function normalizeSmartPolicy(input?: Partial<SmartModePolicy> | null): SmartModePolicy {
  const source = input ?? {};
  return {
    turnRouting: source.turnRouting ?? DEFAULT_SMART_POLICY.turnRouting,
    escalateAfterToolErrors: Math.round(
      clamp(
        finiteOr(source.escalateAfterToolErrors, DEFAULT_SMART_POLICY.escalateAfterToolErrors),
        1,
        20,
      ),
    ),
    escalateAfterTotalToolErrors: Math.round(
      clamp(
        finiteOr(source.escalateAfterTotalToolErrors, DEFAULT_SMART_POLICY.escalateAfterTotalToolErrors),
        0,
        500,
      ),
    ),
    escalateAfterSteps: Math.round(
      clamp(
        finiteOr(source.escalateAfterSteps, DEFAULT_SMART_POLICY.escalateAfterSteps),
        0,
        5_000,
      ),
    ),
    escalateAfterBudgetUsed: clamp(
      finiteOr(source.escalateAfterBudgetUsed, DEFAULT_SMART_POLICY.escalateAfterBudgetUsed),
      0.1,
      1,
    ),
    stickyMainTurns: Math.round(
      clamp(finiteOr(source.stickyMainTurns, DEFAULT_SMART_POLICY.stickyMainTurns), 0, 10),
    ),
    simplePromptChars: Math.round(
      clamp(finiteOr(source.simplePromptChars, DEFAULT_SMART_POLICY.simplePromptChars), 80, 20000),
    ),
    mainPromptChars: Math.round(
      clamp(finiteOr(source.mainPromptChars, DEFAULT_SMART_POLICY.mainPromptChars), 200, 40000),
    ),
    delegateToSub: source.delegateToSub ?? DEFAULT_SMART_POLICY.delegateToSub,
  };
}

const isBinding = (value: unknown): value is SmartBinding =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as SmartBinding).providerId === "string" &&
  (value as SmartBinding).providerId.trim().length > 0 &&
  typeof (value as SmartBinding).modelId === "string" &&
  (value as SmartBinding).modelId.trim().length > 0;

/**
 * Build a template from untrusted input (settings JSON, a migrated snapshot).
 * Returns `null` when either half of the pair is missing: half a pair is not a
 * template, and silently inventing the other half would bill a model the user
 * never chose.
 */
export function normalizeSmartTemplate(input: unknown): SmartModeTemplate | null {
  if (typeof input !== "object" || input === null) return null;
  const raw = input as Partial<SmartModeTemplate>;
  if (!isBinding(raw.main) || !isBinding(raw.sub)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  return {
    id,
    name,
    main: { providerId: raw.main.providerId, modelId: raw.main.modelId },
    sub: { providerId: raw.sub.providerId, modelId: raw.sub.modelId },
    policy: normalizeSmartPolicy(raw.policy),
  };
}

/** Normalize a stored session snapshot, keeping the pair it actually ran on. */
export function normalizeSmartSnapshot(input: unknown): SmartModeSnapshot | null {
  if (typeof input !== "object" || input === null) return null;
  const raw = input as Partial<SmartModeSnapshot>;
  if (!isBinding(raw.main) || !isBinding(raw.sub)) return null;
  return {
    templateId: typeof raw.templateId === "string" ? raw.templateId : "",
    templateName: typeof raw.templateName === "string" ? raw.templateName : "",
    main: { providerId: raw.main.providerId, modelId: raw.main.modelId },
    sub: { providerId: raw.sub.providerId, modelId: raw.sub.modelId },
    policy: migrateSmartPolicy(normalizeSmartPolicy(raw.policy)),
  };
}

/** Freeze a template into the snapshot a session stores. */
export function snapshotFromTemplate(template: SmartModeTemplate): SmartModeSnapshot {
  return {
    templateId: template.id,
    templateName: template.name,
    main: { ...template.main },
    sub: { ...template.sub },
    policy: { ...normalizeSmartPolicy(template.policy) },
  };
}

/**
 * A pair that names the same model twice saves nothing and hides the fact that
 * nothing was configured, so it is reported instead of being silently "on".
 */
export function smartPairIsDegenerate(snapshot: SmartModeSnapshot): boolean {
  return sameSmartBinding(snapshot.main, snapshot.sub);
}

/**
 * Re-point a frozen snapshot at the pair the settings hold.
 *
 * The policy travels with the snapshot and the template label is cosmetic, so
 * only the two bindings move. A snapshot that already matches is returned as the
 * same object, which is what lets a caller test "did this change anything?" by
 * identity and skip the repair entirely.
 */
export function withSmartPair(
  snapshot: SmartModeSnapshot,
  pair: { main: SmartBinding; sub: SmartBinding },
): SmartModeSnapshot {
  if (sameSmartBinding(snapshot.main, pair.main) && sameSmartBinding(snapshot.sub, pair.sub)) {
    return snapshot;
  }
  return { ...snapshot, main: { ...pair.main }, sub: { ...pair.sub } };
}

/** Everything the router is allowed to look at. All of it exists before dispatch. */
/** The two capabilities a routing decision has to respect. */
export type SmartCapabilities = {
  /** Reads images as input. */
  vision: boolean;
  /** Is a model an image is generated by, not a chat model. */
  imageGeneration: boolean;
};

export type SmartTurnSignals = {
  /** Raw prompt text as the user typed it. */
  prompt: string;
  /** Number of attachments that reached the turn (images, documents, files). */
  attachments: number;
  /** A staged plan/goal run owns this turn's definition. */
  stagedMode: boolean;
  /** Zero-based turn index inside the session's live transcript. */
  turnIndex: number;
  /** Turns left over from a recent escalation. */
  stickyMain: number;
  /** The user named a tier for this turn. */
  override?: SmartTier;
  /** The previous turn in this session called a tool. */
  previousTurnUsedTools: boolean;
  /** Tool calls the previous turn spent; 0 when unknown or there was none. */
  previousTurnSteps?: number;
  /** Images attached to this turn, which somebody has to be able to see. */
  imageAttachments?: number;
  /**
   * What the cheap binding can actually do. Absent means "assume nothing": a pair
   * whose capabilities were not resolved must not quietly hand a picture to a model
   * that cannot read it.
   */
  subCapabilities?: SmartCapabilities;
  /** The sub binding resolved to a usable provider, model and credential. */
  subAvailable: boolean;
};

export type SmartTurnDecision = {
  tier: SmartTier;
  reason: SmartRouteReason;
  /** Set when the router wanted the sub model but could not use it. */
  downgradedFrom?: SmartTier;
};

/**
 * Prompts that ask for judgement. Kept as separate tables rather than one
 * scoring function: a rule a person can read is a rule a person can overrule,
 * and every hit is reported with its reason code.
 */
const HEAVY_INTENT = [
  "refactor", "architect", "design", "debug", "root cause", "diagnose",
  "why does", "review", "optimi", "migrat", "trade-off", "tradeoff", "strategy",
  "security", "concurren",
  "重构", "架构", "设计", "排查", "定位", "为什么", "根因", "评审", "优化", "迁移",
  "权衡", "规划", "安全", "并发",
] as const;

/**
 * Prompts that continue existing work instead of starting a new request.
 *
 * These are the ones a length-based rule cannot see: "继续会话id=…" is twenty characters
 * and costs nothing to type, and the work behind it can be hundreds of tool calls. On the
 * live audit every VVSP-Next turn of this shape was routed `simple-turn` to the free model,
 * including thirteen in a row in one session.
 */
const CONTINUATION_INTENT = [
  "继续", "接着", "后续", "往下做", "接着做", "继续做", "做下去", "继续吧", "然后呢",
  "continue", "carry on", "go on", "next step", "keep going", "resume",
] as const;

/**
 * Prompts that ask for a picture to be produced.
 *
 * Narrow on purpose: a word that merely mentions images ("what does this image show",
 * "the image viewer is blank") must not be read as "draw me one", or the strong half
 * gets paid for image generation it was never asked to do.
 */
const IMAGE_GENERATION_INTENT = [
  "draw me", "draw a", "draw an", "generate an image", "generate a picture",
  "create an image", "create a picture", "make an image", "make a picture",
  "image of", "picture of", "illustrate", "illustration of", "paint a",
  "画一张", "画个", "画一个", "画幅", "生成图片", "生成一张图", "生成图像", "绘画",
  "出图", "文生图", "图生图", "帮我画", "给我画", "配图", "插图", "绘制",
] as const;

/** Prompts that ask for a transformation with no judgement involved. */
const MECHANICAL_INTENT = [
  "translate", "summarize", "summarise", "rewrite", "reformat", "format this", "rename",
  "typo", "capitalize", "convert", "shorter", "list the", "what time", "what day",
  "翻译", "润色", "总结", "摘要", "改写", "格式化", "重命名", "改写为", "改成", "列一下",
  "列个", "缩写", "扩充", "校对", "错别字", "几点", "星期几", "多少字",
] as const;

/** Prompts that will need tools, which means the strong model is worth paying for. */
const TOOL_INTENT = [
  "run ", "test", "build", "install", "git ", "commit", "push", "grep", "search the repo",
  "open the file", "read the file", "edit", "write the file", "delete", "execute",
  "运行", "测试", "构建", "编译", "安装", "提交", "推送", "搜索", "查一下代码", "打开",
  "读取", "修改", "删除", "执行", "跑一下", "跑一下测试", "改名", "重命名", "重构一下",
  // Surfaces the shell grew after this list was written. Each is driven through tools the
  // cheap half would then be trusted with unsupervised: a browser it has to navigate, a
  // hook whose command it would approve, a plugin manifest it would edit.
  "browser", "web page", "element", "annotate", "hook", "webhook", "plugin", "skill",
  "workbench", "autotest",
  "浏览器", "网页", "页面元素", "标注", "钩子", "插件", "技能", "工作台", "自动化测试",
] as const;

const CODE_MARKERS = ["```", "Traceback", "Exception", " at ", "\n    at ", "SELECT ", "def ", "function ", "class "] as const;

const containsAny = (haystack: string, needles: readonly string[]): boolean =>
  needles.some((needle) => haystack.includes(needle));

/** A file path with a known source extension: code, not prose. */
const FILE_PATH = /(?:^|\s)[\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|swift|sh|ps1|sql|json|ya?ml|toml|md)\b/i;

/**
 * Decide the tier for one turn.
 *
 * Order is the design: every rule that argues for quality runs before any rule
 * that argues for cheapness, so the cheap model only ever gets a turn that
 * nothing objected to. The user's own override outranks all of it.
 */
export function decideTurnTier(
  signals: SmartTurnSignals,
  policy: SmartModePolicy = DEFAULT_SMART_POLICY,
): SmartTurnDecision {
  const useMain = (reason: SmartRouteReason): SmartTurnDecision => ({ tier: "main", reason });
  const degraded = (reason: SmartRouteReason): SmartTurnDecision =>
    signals.subAvailable ? useMain(reason) : { tier: "main", reason, downgradedFrom: "sub" };

  if (signals.override) {
    return { tier: signals.override, reason: "user-override" };
  }
  if (!policy.turnRouting) {
    return useMain("smart-off");
  }
  // Ability before economy, and before every other rule: sticky turns, long prompts and
  // code markers are all *quality* arguments, and none of them can make a text-only model
  // read a photo. When the cheap half can do it, it does it — that is the whole point of
  // asking this first.
  {
    const prompt = signals.prompt ?? "";
    const needsVision = (signals.imageAttachments ?? 0) > 0;
    const needsImage = containsAny(prompt.toLowerCase(), IMAGE_GENERATION_INTENT);
    if (needsVision || needsImage) {
      const capable = signals.subCapabilities;
      const fits =
        Boolean(capable) &&
        (!needsVision || capable?.vision === true) &&
        (!needsImage || capable?.imageGeneration === true);
      // An unusable cheap binding is a different failure from an incapable one, and the
      // log has to tell them apart: `downgradedFrom` says "would have, could not reach".
      if (fits && signals.subAvailable) {
        return { tier: "sub", reason: "capability-sub" };
      }
      return signals.subAvailable ? useMain("capability-main") : degraded("capability-main");
    }
  }
  if (signals.attachments > 0) {
    return useMain("attachments");
  }
  if (signals.stagedMode) {
    return useMain("staged-mode");
  }
  if (signals.stickyMain > 0) {
    return useMain("sticky-main");
  }

  const prompt = signals.prompt ?? "";
  const text = prompt.toLowerCase();
  // Only a prompt too large to be a quick exchange is quality work by size alone;
  // length is not difficulty, and a cheap turn that stalls escalates by itself.
  if (prompt.length > policy.mainPromptChars) {
    return degraded("long-prompt");
  }
  if (containsAny(text, HEAVY_INTENT)) {
    return degraded("heavy-intent");
  }
  // A request to change code or run something is a *work* turn, and work turns are
  // orchestrated: the strong half plans, dispatches each package to the worker, and
  // judges the report before the next package starts. The shell, the file edits and
  // the test runs still happen on the worker, so the paid half spends a handful of
  // steps on judgement rather than the whole turn on typing — which is cheaper than
  // handing the turn to the worker unsupervised and discovering a wrong path or a
  // half-finished edit afterwards.
  if (containsAny(prompt, CODE_MARKERS) || FILE_PATH.test(prompt)) {
    return degraded("code-prompt");
  }
  if (containsAny(text, TOOL_INTENT)) {
    return degraded("tool-intent");
  }
  // What the previous turn cost outranks what this prompt says: "继续" after a long
  // working turn is the middle of that work, not a chat message. This is the only
  // signal that survives a short prompt, and the only one that knows how the last
  // turn actually went.
  if ((signals.previousTurnSteps ?? 0) >= WORK_TURN_STEPS) {
    return degraded("work-followup");
  }
  // "继续" is a continuation only when there is something to continue: with no work
  // behind it, the phrase is ordinary conversation and stays cheap.
  if ((signals.previousTurnSteps ?? 0) > 0 && containsAny(text, CONTINUATION_INTENT)) {
    return degraded("continuation-main");
  }
  // Everything below starts cheap. The pair's whole point is that the strong half
  // is paid for judgement, not for running commands: a small model that gets stuck
  // escalates inside the turn, which costs one hand-over instead of a strong turn
  // up front on every mechanical request.
  if (containsAny(text, MECHANICAL_INTENT)) {
    return signals.subAvailable
      ? { tier: "sub", reason: "mechanical-intent" }
      : degraded("mechanical-intent");
  }
  if (signals.turnIndex <= 0) {
    return signals.subAvailable
      ? { tier: "sub", reason: "first-turn" }
      : degraded("first-turn");
  }
  if (signals.previousTurnUsedTools) {
    return signals.subAvailable
      ? { tier: "sub", reason: "tool-followup" }
      : degraded("tool-followup");
  }
  return signals.subAvailable
    ? { tier: "sub", reason: "simple-turn" }
    : degraded("simple-turn");
}

/** What the kernel watches inside a running turn to decide an escalation. */
export type SmartEscalationSignals = {
  /** The turn is currently running on the sub model. */
  onSub: boolean;
  /** Tool failures in a row, reset by any success. */
  consecutiveToolErrors: number;
  /** Tool failures so far in this turn, consecutive or not. */
  totalToolErrors?: number;
  /** Steps spent so far. */
  steps: number;
  /** Steps this turn may spend. */
  stepBudget: number;
};

export type SmartEscalationDecision = {
  escalate: boolean;
  reason?: "tool-errors" | "tool-errors-total" | "steps" | "budget";
};

/**
 * Whether a running sub turn should hand over to the main model.
 *
 * An escalation is not free — the main model re-reads the transcript — so it
 * takes evidence that the turn is stuck rather than one unlucky call.
 */
export function shouldEscalate(
  signals: SmartEscalationSignals,
  policy: SmartModePolicy = DEFAULT_SMART_POLICY,
): SmartEscalationDecision {
  if (!signals.onSub) return { escalate: false };
  if (signals.consecutiveToolErrors >= policy.escalateAfterToolErrors) {
    return { escalate: true, reason: "tool-errors" };
  }
  if (
    policy.escalateAfterTotalToolErrors > 0 &&
    (signals.totalToolErrors ?? 0) >= policy.escalateAfterTotalToolErrors
  ) {
    return { escalate: true, reason: "tool-errors-total" };
  }
  if (policy.escalateAfterSteps > 0 && signals.steps >= policy.escalateAfterSteps) {
    return { escalate: true, reason: "steps" };
  }
  if (signals.stepBudget > 0 && signals.steps / signals.stepBudget >= policy.escalateAfterBudgetUsed) {
    return { escalate: true, reason: "budget" };
  }
  return { escalate: false };
}

/**
 * The app-wide pair, as settings store it.
 *
 * Settings are user-writable JSON, so every field is read defensively: a pair
 * with a missing or blank half is `null`, not a template with an empty model.
 */
export type SmartModeSettings = {
  smartModeMainProviderId?: string | null;
  smartModeMainModelId?: string | null;
  smartModeSubProviderId?: string | null;
  smartModeSubModelId?: string | null;
  smartModeTurnRouting?: boolean;
  smartModeDelegateToSub?: boolean;
};

const clean = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/**
 * Build the template the composer's smart entry selects.
 *
 * Returns `null` unless both halves are configured: half a pair would send a
 * turn to a model the user never picked, and a silent default is worse than no
 * smart mode at all.
 */
export function smartTemplateFromSettings(
  settings: SmartModeSettings | null | undefined,
  name = "Smart",
): SmartModeTemplate | null {
  const mainProviderId = clean(settings?.smartModeMainProviderId);
  const mainModelId = clean(settings?.smartModeMainModelId);
  const subProviderId = clean(settings?.smartModeSubProviderId);
  const subModelId = clean(settings?.smartModeSubModelId);
  if (!mainProviderId || !mainModelId || !subProviderId || !subModelId) return null;
  return {
    id: "default",
    name,
    main: { providerId: mainProviderId, modelId: mainModelId },
    sub: { providerId: subProviderId, modelId: subModelId },
    policy: normalizeSmartPolicy({
      // Unset takes the policy default: supervision, with the work delegated.
      turnRouting: settings?.smartModeTurnRouting,
      delegateToSub: settings?.smartModeDelegateToSub,
    }),
  };
}

/** Badge text parts for the composer and the transcript notice. */
export function smartSnapshotLabel(snapshot: SmartModeSnapshot): {
  name: string;
  main: string;
  sub: string;
} {
  const name = snapshot.templateName || snapshot.templateId;
  return {
    name,
    main: smartBindingKey(snapshot.main),
    sub: smartBindingKey(snapshot.sub),
  };
}
