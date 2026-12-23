/**
 * Spring curves for renderer motion.
 *
 * Ported from the PiBot settings surface (`pi-bot-vsd269/renderer/upstream/
 * motion.mjs`), which in turn ports DeepSeek-Bot 0.1.7 `client/motion.js`
 * (Apache-2.0). The values are ported verbatim so the two surfaces settle on
 * the same feel; only the plumbing around them differs.
 *
 * Two shapes are exposed, because they answer different questions:
 *  - `springEasing()` samples a damped spring into a CSS `linear()` easing for
 *    one-shot transitions, which the compositor can run on its own.
 *  - `liveSprings()` steps the same spring once per frame for a value whose
 *    target can move while it is still travelling. A CSS transition would
 *    restart from rest on every retarget and read as a stutter; a spring keeps
 *    its velocity and turns.
 */

export type SpringCurve = {
  /** Milliseconds until the curve settles within 0.1%. */
  readonly duration: number;
  readonly easing: string;
  readonly stiffness: number;
  readonly damping: number;
};

/** `(prefers-reduced-motion: reduce)` — every caller degrades a glide to a jump. */
export function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches === true
  );
}

/**
 * A damped spring (mass 1) sampled into 25 points of a CSS `linear()` easing.
 *
 * The sampling point where the curve comes within 0.1% of its target becomes
 * the duration, so a spring is a complete CSS timing function rather than a
 * curve with a guessed length.
 */
export function springEasing(stiffness: number, damping: number): SpringCurve {
  const w0 = Math.sqrt(stiffness);
  const zeta = damping / (2 * w0);
  const at = (t: number) => {
    if (zeta >= 1) return 1 - (1 + w0 * t) * Math.exp(-w0 * t);
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    return (
      1 -
      Math.exp(-zeta * w0 * t) *
        (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t))
    );
  };
  let end = 0.05;
  while (end < 2 && Math.abs(1 - at(end)) > 0.001) end += 0.01;
  const points = Array.from({ length: 25 }, (_, index) =>
    (index === 24 ? 1 : at((end * index) / 24)).toFixed(4),
  );
  return {
    duration: Math.round(end * 1000),
    easing: `linear(${points.join(",")})`,
    stiffness,
    damping,
  };
}

// A thumb's two edges: the one in front runs the fast spring, the one behind
// the slower one, so the thumb stretches into the move and settles behind it
// within about a third of a second.
export const SPRING_LEAD = springEasing(784, 48.2);
export const SPRING_TRAIL = springEasing(289, 29.2);
// A highlight that follows the keyboard and pointer down a list keeps up on
// stiffer edges.
export const QUICK_EDGES = {
  lead: springEasing(900, 51),
  trail: springEasing(400, 34),
} as const;

/**
 * Which spring each edge of a moving highlight runs.
 *
 * Moving forward, the leading edge overshoots first and the trailing edge
 * catches up; moving back the roles swap. Without the swap the thumb would
 * lead with its far edge on the return trip and look like it is being pulled,
 * not pushed.
 */
export function thumbCurves(
  forward: boolean,
  quick = false,
): { start: SpringCurve; end: SpringCurve } {
  const lead = quick ? QUICK_EDGES.lead : SPRING_LEAD;
  const trail = quick ? QUICK_EDGES.trail : SPRING_TRAIL;
  return forward ? { start: trail, end: lead } : { start: lead, end: trail };
}

export type SpringTargets = Readonly<Record<string, number>>;
export type SpringCurves = Readonly<Record<string, { stiffness: number; damping: number }>>;

export type LiveSprings = {
  /** Current targets, or null before the first `set`. */
  target: () => SpringTargets | null;
  set: (targets: SpringTargets, curves: SpringCurves, jump?: boolean) => void;
  stop: () => void;
};

/**
 * Springs stepped once per frame. A new target keeps the current velocity, so
 * a value sent somewhere else mid-move turns smoothly instead of starting
 * over. Each frame covers the whole time since the last one, so a busy page
 * delays the motion instead of slowing it down.
 */
export function liveSprings(
  apply: (values: Readonly<Record<string, number>>) => void,
): LiveSprings {
  const values = new Map<string, { x: number; v: number; to: number; k: number; c: number }>();
  let frame = 0;
  let last = 0;
  const read = (): Record<string, number> =>
    Object.fromEntries([...values].map(([key, value]) => [key, value.x]));

  const step = (now: number) => {
    const dt = Math.min(0.5, Math.max(0.001, (now - last) / 1000));
    last = now;
    const steps = Math.ceil(dt * 240);
    const h = dt / steps;
    let moving = false;
    for (const value of values.values()) {
      for (let index = 0; index < steps; index += 1) {
        value.v += (-value.k * (value.x - value.to) - value.c * value.v) * h;
        value.x += value.v * h;
      }
      if (Math.abs(value.x - value.to) < 0.05 && Math.abs(value.v) < 1) {
        value.x = value.to;
        value.v = 0;
      } else {
        moving = true;
      }
    }
    apply(read());
    frame = moving ? requestAnimationFrame(step) : 0;
  };

  return {
    target: () =>
      values.size
        ? Object.fromEntries([...values].map(([key, value]) => [key, value.to]))
        : null,
    set(targets, curves, jump = false) {
      for (const [key, to] of Object.entries(targets)) {
        const value = values.get(key);
        const { stiffness: k, damping: c } = curves[key];
        if (!value || jump) values.set(key, { x: to, v: 0, to, k, c });
        else Object.assign(value, { to, k, c });
      }
      if (jump) {
        cancelAnimationFrame(frame);
        frame = 0;
        apply(read());
        return;
      }
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(step);
      }
    },
    stop: () => {
      cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}
