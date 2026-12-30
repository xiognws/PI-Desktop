/**
 * `electron/autotest/workbench-view.ts` — the view the AutoTest surface embeds.
 *
 * The rules worth pinning are the ones that are invisible until they fail: a
 * hide must not reload the page (the workbench is a stateful app), a re-show
 * must reuse it, a port change must reload it, a rect the renderer has not
 * measured yet must not attach a zero-sized view over the surface, and a route
 * the page opened itself must be what `location()` reports — the shell's menu
 * is enabled from it.
 *
 * Electron is injected, so this runs without an Electron process.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const { AutotestWorkbenchView, scaleWorkbenchBounds, boundsAreUsable } = await import(
  "../autotest/workbench-view.ts"
);

/**
 * `events` supplies a `webContents.on` seam, so a test can emit the navigation
 * events a real page produces; `liveUrl` supplies `getURL()`, which is where a
 * client-side route change actually shows up.
 */
function harness({ zoom = 1, events = false, liveUrl = false } = {}) {
  const state = { added: 0, removed: 0, attached: 0, closed: 0 };
  const loads = [];
  const bounds = [];
  const css = [];
  const scripts = [];
  const makeView = () => {
    const node = {
      url: "",
      handlers: {},
    };
    node.webContents = {
      loadURL(url) {
        loads.push(url);
        // A real load commits and becomes the document URL.
        node.url = url;
        return Promise.resolve();
      },
      isDestroyed: () => state.closed > 0,
      close: () => {
        state.closed += 1;
      },
      insertCSS(text) {
        css.push(text);
        return Promise.resolve("key");
      },
      executeJavaScript(code) {
        scripts.push(code);
        return Promise.resolve(true);
      },
    };
    if (liveUrl) node.webContents.getURL = () => node.url;
    if (events) {
      node.webContents.on = (event, listener) => {
        node.handlers[event] = listener;
      };
    }
    node.setBounds = (rect) => {
      bounds.push(rect);
    };
    return node;
  };
  const created = [];
  const view = new AutotestWorkbenchView({
    addView: () => {
      state.added += 1;
      state.attached += 1;
    },
    removeView: () => {
      state.removed += 1;
      state.attached -= 1;
    },
    zoomFactor: () => zoom,
    createView: () => {
      const next = makeView();
      created.push(next);
      return next;
    },
  });
  /** The view the module is driving, as the test sees it. */
  const page = () => created.at(-1);
  /** Fire one of the events Electron would fire, with Electron's arguments. */
  const emit = (event, ...args) => page().handlers[event]?.(...args);
  return { view, state, loads, bounds, created, css, scripts, page, emit };
}

const RECT = { x: 48, y: 0, width: 900, height: 700 };

test("scales a CSS rect by the window zoom factor", () => {
  assert.deepEqual(scaleWorkbenchBounds(RECT, 1), RECT);
  assert.deepEqual(scaleWorkbenchBounds(RECT, 1.5), {
    x: 72,
    y: 0,
    width: 1350,
    height: 1050,
  });
  // A malformed factor must not produce NaN bounds.
  assert.deepEqual(scaleWorkbenchBounds(RECT, 0), RECT);
});

test("treats an unmeasured or collapsed pane as unusable", () => {
  assert.equal(boundsAreUsable(null), false);
  assert.equal(boundsAreUsable({ x: 0, y: 0, width: 20, height: 700 }), false);
  assert.equal(boundsAreUsable({ x: 0, y: 0, width: 900, height: 10 }), false);
  assert.equal(boundsAreUsable(RECT), true);
});

test("a show without usable bounds attaches nothing", () => {
  const { view, state, loads } = harness();
  view.show("http://127.0.0.1:4000/", { x: 0, y: 0, width: 0, height: 0 });
  assert.equal(state.added, 0);
  assert.equal(loads.length, 0);
  assert.equal(view.isAttached(), false);
});

test("show loads the loopback page, attaches once, and places it", () => {
  const { view, state, loads, bounds } = harness({ zoom: 2 });
  view.show("http://127.0.0.1:4000/", RECT);
  assert.deepEqual(loads, ["http://127.0.0.1:4000/"]);
  assert.equal(state.added, 1);
  assert.equal(view.isAttached(), true);
  assert.deepEqual(bounds, [{ x: 96, y: 0, width: 1800, height: 1400 }]);
});

test("hiding detaches without reloading, and showing again reuses the page", () => {
  const { view, state, loads } = harness();
  const url = "http://127.0.0.1:4000/";
  view.show(url, RECT);
  view.hide();
  assert.equal(state.removed, 1);
  assert.equal(view.isAttached(), false);
  view.show(url, RECT);
  assert.equal(state.added, 2);
  // Same URL, same page: the workbench keeps its in-page state.
  assert.deepEqual(loads, [url]);
});

test("a new port is a new page", () => {
  const { view, loads } = harness();
  view.show("http://127.0.0.1:4000/", RECT);
  view.show("http://127.0.0.1:4100/", RECT);
  assert.deepEqual(loads, ["http://127.0.0.1:4000/", "http://127.0.0.1:4100/"]);
});

test("re-attaching has to place the route the page is on, not the root", () => {
  const { view, loads } = harness();
  const url = "http://127.0.0.1:4000/";
  view.show(url, RECT);
  // The surface detaches while a natively drawn route is on screen; the page it
  // left is what has to come back, so the caller asks where it is.
  view.navigate("/project/p1/cases");
  assert.equal(view.currentUrl(4000), "http://127.0.0.1:4000/project/p1/cases");
  // A different origin is not this page: a restarted service has a new port.
  assert.equal(view.currentUrl(4100), null);
  assert.equal(view.currentUrl(null), null);
  // Showing the remembered URL re-attaches without a second load.
  view.hide();
  view.show(view.currentUrl(4000) ?? url, RECT);
  assert.deepEqual(loads, [url, "http://127.0.0.1:4000/project/p1/cases"]);
  // Hiding keeps the page warm, so the route survives until `reload()` discards
  // it — that is what makes a switch away and back land where the user was.
  view.reload();
  assert.equal(view.currentUrl(4000), null, "a discarded page has no route left");
});

test("setBounds moves an attached view and is ignored while detached", () => {
  const { view, bounds } = harness();
  view.setBounds(RECT);
  assert.deepEqual(bounds, []);
  view.show("http://127.0.0.1:4000/", RECT);
  view.setBounds({ ...RECT, width: 800 });
  assert.deepEqual(bounds.at(-1), { ...RECT, width: 800 });
  view.hide();
  view.setBounds({ ...RECT, width: 700 });
  assert.deepEqual(bounds.at(-1), { ...RECT, width: 800 });
});

test("reload discards the page and forgets where it was loaded from", () => {
  const { view, state, loads } = harness();
  const url = "http://127.0.0.1:4000/";
  view.show(url, RECT);
  view.reload();
  assert.equal(state.removed, 1);
  assert.equal(state.closed, 1);
  assert.equal(view.hasView(), false);
  view.show(url, RECT);
  assert.deepEqual(loads, [url, url]);
});

test("a load failure is reported and does not attach a broken page twice", () => {
  const messages = [];
  const view = new AutotestWorkbenchView({
    addView: () => undefined,
    removeView: () => undefined,
    zoomFactor: () => 1,
    createView: () => ({
      webContents: { loadURL: () => Promise.reject(new Error("net::ERR_CONNECTION_REFUSED")) },
      setBounds: () => undefined,
    }),
    log: (message) => messages.push(message),
  });
  view.show("http://127.0.0.1:4000/", RECT);
  // The load settles through one `.then` (palette) before the rejection is
  // reported, so let the whole microtask queue drain.
  return new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
    assert.equal(messages.length, 1);
    assert.match(messages[0], /ERR_CONNECTION_REFUSED/);
    assert.equal(view.hasView(), true);
  });
});

test("the host palette reaches the page once, and the theme flips on every show", () => {
  const { view, css, scripts } = harness();
  const url = "http://127.0.0.1:4000/";
  view.applyTheme("dark");
  // Nothing to apply to before the page exists: no crash, no phantom view.
  assert.equal(css.length, 0);

  view.show(url, RECT);
  return Promise.resolve().then(() => {
    assert.equal(css.length, 1, "the palette is injected once per page");
    assert.match(css[0], /--surface: #212121/);
    assert.ok(
      scripts.some((code) => code.includes('classList.toggle("dark", true)')),
      "the page is switched into dark mode",
    );

    view.applyTheme("light");
    assert.ok(
      scripts.some((code) => code.includes('classList.toggle("dark", false)')),
      "a light window hands the page a light palette",
    );
    assert.equal(css.length, 1, "re-theming must not stack stylesheets");

    // Hiding and showing again re-applies the class, because the page may have
    // reloaded itself in between.
    const before = scripts.length;
    view.hide();
    view.show(url, RECT);
    assert.ok(scripts.length > before);
    assert.equal(css.length, 1);
  });
});

test("a discarded page gets the palette again", () => {
  const { view, css } = harness();
  const url = "http://127.0.0.1:4000/";
  view.applyTheme("dark");
  view.show(url, RECT);
  return Promise.resolve()
    .then(() => {
      assert.equal(css.length, 1);
      view.reload();
      view.applyTheme("dark");
      view.show(url, RECT);
      return Promise.resolve();
    })
    .then(() => {
      assert.equal(css.length, 2, "a new page needs its own stylesheet");
    });
});

test("a route the page opened itself is where location() says it is", () => {
  const { view, loads, page, emit } = harness({ events: true, liveUrl: true });
  const url = "http://127.0.0.1:4000/";
  view.show(url, RECT);
  assert.equal(view.location(), "/");

  // A project card click: the workbench's Vue router pushes the route in place.
  // Nothing this module called learns about it, which is exactly the state that
  // left the surface's menu disabled over a project the user had just opened.
  page().url = "http://127.0.0.1:4000/project/p1/pipeline";
  emit("did-navigate-in-page", {}, "http://127.0.0.1:4000/project/p1/pipeline", true);

  assert.equal(view.location(), "/project/p1/pipeline");
  // An in-page route change is not a document load, so the page keeps its state.
  assert.deepEqual(loads, [url]);
  // Re-attaching lands on that route instead of sending the page home.
  assert.equal(view.currentUrl(4000), "http://127.0.0.1:4000/project/p1/pipeline");
});

test("location() reads the live URL even when no navigation event arrived", () => {
  // No `on` at all: this is the fake, but it is also a real Electron page whose
  // event was missed. `getURL()` alone has to answer.
  const { view, page } = harness({ liveUrl: true });
  view.show("http://127.0.0.1:4000/", RECT);
  page().url = "http://127.0.0.1:4000/project/p2/cases";
  assert.equal(view.location(), "/project/p2/cases");
  assert.equal(view.currentUrl(4000), "http://127.0.0.1:4000/project/p2/cases");
});

test("without a live URL the last navigation event is the fallback", () => {
  const { view, emit } = harness({ events: true });
  view.show("http://127.0.0.1:4000/", RECT);
  assert.equal(view.location(), "/");

  emit("did-navigate", {}, "http://127.0.0.1:4000/project/p3/scripts");
  assert.equal(view.location(), "/project/p3/scripts");

  // A sub-frame route change is not where the page is.
  emit("did-navigate-in-page", {}, "http://127.0.0.1:4000/project/other/reports", false);
  assert.equal(view.location(), "/project/p3/scripts");

  // Nothing outside loopback can become the page's address.
  emit("did-navigate", {}, "https://example.com/hijacked");
  assert.equal(view.location(), "/project/p3/scripts");
  assert.equal(view.currentUrl(4000), "http://127.0.0.1:4000/project/p3/scripts");
});

test("navigate() still anchors the path at the page's own origin", () => {
  const { view, loads, page } = harness({ liveUrl: true });
  view.show("http://127.0.0.1:4000/", RECT);

  // No leading slash is still accepted, and still lands under the origin.
  assert.equal(view.navigate("project/p1/cases"), "/project/p1/cases");
  assert.deepEqual(loads.at(-1), "http://127.0.0.1:4000/project/p1/cases");

  // An absolute URL is not a way out of the origin: it becomes a path on it.
  view.navigate("https://evil.example/takeover");
  assert.deepEqual(loads.at(-1), "http://127.0.0.1:4000/https://evil.example/takeover");

  // A page that routed itself elsewhere is still replaced, not compounded.
  page().url = "http://127.0.0.1:4000/project/p9/pipeline";
  view.navigate("/project/p1/wiki");
  assert.deepEqual(loads.at(-1), "http://127.0.0.1:4000/project/p1/wiki");
  assert.equal(view.location(), "/project/p1/wiki");
});

test("the host-served page keeps its route across an engine restart", () => {
  const { view, page, emit } = harness({ events: true, liveUrl: true });
  view.show("autotest://app/", RECT);
  page().url = "autotest://app/project/p1/pipeline";
  emit("did-navigate-in-page", {}, "autotest://app/project/p1/pipeline", true);

  assert.equal(view.location(), "/project/p1/pipeline");
  // No port to compare: the origin survives a service restart, so the route is
  // kept even when there is no port to match (null included).
  assert.equal(view.currentUrl(4000), "autotest://app/project/p1/pipeline");
  assert.equal(view.currentUrl(null), "autotest://app/project/p1/pipeline");
});

test("navigate() resolves against the scheme origin, not a null origin", () => {
  const { view, loads } = harness();
  view.show("autotest://app/project/p1/pipeline", RECT);
  assert.equal(view.navigate("/bugs?status=open"), "/bugs?status=open");
  assert.equal(loads.at(-1), "autotest://app/bugs?status=open");
});
