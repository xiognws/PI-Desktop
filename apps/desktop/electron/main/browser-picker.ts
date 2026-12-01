/**
 * Element picking for the embedded browser (G14, ADR 0423).
 *
 * The panel runs a `WebContentsView` owned by the main process; the page inside is
 * arbitrary third-party HTML, so nothing may be assumed about its framework, its
 * shadow DOM, or its event handlers. Three decisions follow:
 *
 *  * **The picker is injected, never preloaded.** A preload would run in every page
 *    the user browses; injection runs only while picking is armed, and the script is
 *    removed on the next navigation because the page it lived in is gone.
 *  * **The pick goes out through the console channel.** The view already forwards
 *    `console-message` to the log; one reserved prefix turns that existing pipe into
 *    the return path, so no polling timer and no preload are needed.
 *  * **The payload is data, not markup.** The annotation carries a selector, a tag,
 *    the text, the box and a few computed styles — enough for the agent to find the
 *    element and understand how it looks, and nothing that executes on re-read.
 *
 * This module is pure: the script is a string, the parse and the prompt are functions.
 * The view hands it `console-message` payloads and gets an `Annotation` back.
 */

/** Prefix that marks a console line as a pick rather than page noise. */
export const PICK_PREFIX = "__PI_PICK__";

/** Longest text excerpt carried into the annotation. */
export const MAX_PICK_TEXT_CHARS = 240;

/** Longest selector carried; a generated selector past this is not usable anyway. */
export const MAX_SELECTOR_CHARS = 400;

/** One element the user pointed at. */
export type Annotation = {
  /** CSS selector that resolves to the element in the current document. */
  selector: string;
  /** Lowercase tag name, e.g. `button`. */
  tag: string;
  /** `#id` or `.class` chain when the selector alone is not self-describing. */
  label: string;
  /** Trimmed visible text, bounded. Empty for elements without text. */
  text: string;
  /** Border box in CSS pixels, relative to the viewport. */
  box: { x: number; y: number; width: number; height: number };
  /** The few computed styles a visual change usually starts from. */
  style: Record<string, string>;
  /** Page URL the element was picked on. */
  url: string;
};

/**
 * The script injected while picking is armed.
 *
 * It is a single expression evaluating to `true`, so `executeJavaScript` can await
 * it and report that the picker installed. Everything it needs is inside the IIFE:
 * the page may define its own `$`, `document` helpers or global handlers.
 */
export const PICKER_SCRIPT = String.raw`(() => {
  const PREFIX = "__PI_PICK__";
  const OVERLAY_ID = "__pi_pick_overlay__";
  const MAX_TEXT = ${MAX_PICK_TEXT_CHARS};
  const MAX_SELECTOR = ${MAX_SELECTOR_CHARS};

  if (window.__piPickerInstalled) return true;
  window.__piPickerInstalled = true;

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.setAttribute("data-pi-picker", "overlay");
  overlay.style.cssText = [
    "position:fixed", "pointer-events:none", "z-index:2147483647",
    "border:2px solid #4c8dff", "border-radius:3px", "background:rgba(76,141,255,0.10)",
    "transition:all 60ms linear", "display:none"
  ].join(";");
  (document.body || document.documentElement).appendChild(overlay);

  const bounds = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top),
             width: Math.round(r.width), height: Math.round(r.height) };
  };

  const style = (el) => {
    const cs = window.getComputedStyle(el);
    const keys = ["display","position","color","background-color","font-size",
                  "font-weight","line-height","padding","margin","border-radius","gap"];
    const out = {};
    for (const key of keys) {
      const value = cs.getPropertyValue(key);
      if (value) out[key] = value.trim();
    }
    return out;
  };

  // A short, readable selector: an id when it is stable, otherwise a class chain,
  // otherwise the tag path. Never a positional nth-child chain the user cannot read.
  const selectorFor = (el) => {
    if (el.id && !/^[0-9]/.test(el.id)) return "#" + CSS.escape(el.id);
    const classes = Array.from(el.classList).filter((c) => c && c.length < 40).slice(0, 3);
    const tag = el.tagName.toLowerCase();
    const parent = el.parentElement;
    if (classes.length) {
      const own = tag + "." + classes.map((c) => CSS.escape(c)).join(".");
      if (!parent) return own;
      const siblings = Array.from(parent.children).filter(
        (child) => child.tagName === el.tagName && classes.every((c) => child.classList.contains(c))
      );
      return siblings.length > 1 ? own + ":nth-of-type(" + (Array.from(parent.children).indexOf(el) + 1) + ")" : own;
    }
    const path = [];
    let node = el;
    while (node && node.nodeType === 1 && path.length < 5) {
      const index = node.parentElement
        ? Array.from(node.parentElement.children).indexOf(node) + 1
        : 0;
      path.unshift(node.tagName.toLowerCase() + (index ? ":nth-child(" + index + ")" : ""));
      node = node.parentElement;
    }
    return path.join(" > ");
  };

  const labelFor = (el) => {
    if (el.id) return "#" + el.id;
    const classes = Array.from(el.classList).slice(0, 2);
    const tag = el.tagName.toLowerCase();
    return classes.length ? tag + "." + classes.join(".") : tag;
  };

  const onMove = (event) => {
    const target = event.target;
    if (!target || target === overlay || !target.getBoundingClientRect) return;
    const b = bounds(target);
    overlay.style.display = "block";
    overlay.style.left = b.x + "px";
    overlay.style.top = b.y + "px";
    overlay.style.width = b.width + "px";
    overlay.style.height = b.height + "px";
  };

  const onKey = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    stop();
    console.log(PREFIX + JSON.stringify({ kind: "cancel" }));
  };

  const onClick = (event) => {
    const target = event.target;
    event.preventDefault();
    event.stopPropagation();
    if (!target || target === overlay) return;
    const annotation = {
      selector: selectorFor(target).slice(0, MAX_SELECTOR),
      tag: target.tagName.toLowerCase(),
      label: labelFor(target),
      text: (target.innerText || target.value || "").trim().slice(0, MAX_TEXT),
      box: bounds(target),
      style: style(target),
      url: location.href,
    };
    console.log(PREFIX + JSON.stringify({ kind: "pick", annotation }));
    stop();
  };

  function stop() {
    window.removeEventListener("mousemove", onMove, true);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("keydown", onKey, true);
    overlay.remove();
    window.__piPickerInstalled = false;
  }

  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("click", onClick, true);
  window.addEventListener("keydown", onKey, true);
  return true;
})();`;

/** The script that removes the picker from the current document. */
export const PICKER_STOP_SCRIPT = String.raw`(() => {
  const overlay = document.getElementById("__pi_pick_overlay__");
  if (overlay) overlay.remove();
  window.__piPickerInstalled = false;
  return true;
})();`;

/**
 * Read one console line as a pick.
 *
 * `console-message` carries page noise too, so anything without the prefix — or with
 * a payload that does not match the expected shape — is not a pick. A malformed
 * payload returns `null` rather than a half-filled annotation: the agent must never
 * receive an element it cannot resolve.
 */
export function parsePick(message: string): { kind: "pick"; annotation: Annotation } | { kind: "cancel" } | null {
  if (!message.startsWith(PICK_PREFIX)) return null;
  const raw = message.slice(PICK_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.kind === "cancel") return { kind: "cancel" };
  if (record.kind !== "pick") return null;

  const annotation = record.annotation;
  if (!annotation || typeof annotation !== "object") return null;
  const fields = annotation as Record<string, unknown>;
  const text = (key: string): string => (typeof fields[key] === "string" ? (fields[key] as string) : "");
  const selector = text("selector");
  const tag = text("tag");
  if (!selector || !tag) return null;

  const box = (fields.box ?? {}) as Record<string, unknown>;
  const number = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
  const style: Record<string, string> = {};
  if (fields.style && typeof fields.style === "object") {
    for (const [key, value] of Object.entries(fields.style as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim() && Object.keys(style).length < 16) {
        style[key] = value.trim();
      }
    }
  }

  return {
    kind: "pick",
    annotation: {
      selector: selector.slice(0, MAX_SELECTOR_CHARS),
      tag,
      label: text("label") || tag,
      text: text("text").slice(0, MAX_PICK_TEXT_CHARS),
      box: {
        x: number(box.x),
        y: number(box.y),
        width: number(box.width),
        height: number(box.height),
      },
      style,
      url: text("url"),
    },
  };
}

/**
 * The message the user's prompt gets when they point at an element.
 *
 * It is a context block, not a sentence: the user still writes what they want, and
 * the agent gets the element addressed precisely. Kept as Markdown because that is
 * what the transcript renders and what the model reads best.
 */
export function annotationPrompt(annotation: Annotation, instruction = ""): string {
  const box = `${annotation.box.width}×${annotation.box.height} @ ${annotation.box.x},${annotation.box.y}`;
  const styles = Object.entries(annotation.style)
    .slice(0, 8)
    .map(([key, value]) => `${key}: ${value}`)
    .join("; ");
  const lines = [
    `<selected-element url="${escapeAttribute(annotation.url)}">`,
    `selector: ${annotation.selector}`,
    `element: ${annotation.label}`,
    `box: ${box}`,
  ];
  if (annotation.text) lines.push(`text: ${singleLine(annotation.text)}`);
  if (styles) lines.push(`styles: ${styles}`);
  lines.push("</selected-element>");
  const trimmed = instruction.trim();
  return trimmed ? `${trimmed}\n\n${lines.join("\n")}` : lines.join("\n");
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
