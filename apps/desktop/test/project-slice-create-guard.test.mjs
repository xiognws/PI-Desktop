import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { api } = await import("../src/lib/api.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createProjectSlice } = await import("../src/stores/slices/project-slice.ts");
const {
  promoteProjectPath,
  removeProjectPath,
  upsertWorkspace,
  withProjectDisplayName,
  withoutRecordKey,
} = await import("../src/stores/helpers/store-helpers.ts");

// `rememberProject` keeps the recent-project list in the webview's localStorage.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {}, removeItem() {} },
});

/**
 * "New project, then open it" runs createProjectFromFolders, which trusts the
 * `createProjectGroup` IPC result as `{ group: ProjectGroupRecord }`. That type
 * is a compile-time assertion over `invoke` with no runtime validation, so a host
 * or transport answering with another shape used to crash the caller with
 * `Cannot read properties of undefined`. These tests drive the real project store
 * slice and assert the guarded behavior on both the happy and the broken shape.
 */
function fixture() {
  const createdRequests = [];
  const setProjectRequests = [];
  let resets = 0;
  let resetWorkPanelContext = () => {
    resets += 1;
  };
  let state = {
    activeProjectPath: null,
    openProjectPaths: [],
    openProjects: [],
    projectMeta: {},
    workspace: null,
    onboarding: null,
    page: "home",
    settingsOpen: false,
    createProjectDialogOpen: true,
    createProjectDialogRemoteHostKey: "local",
    sessions: [],
    sessionMeta: {},
    runningSessions: {},
    activeSessionId: null,
    messages: [],
    isRunning: false,
    resetWorkPanelContext: () => resetWorkPanelContext(),
    showToast: () => {},
    restoreProject: () => {},
    renameProject: () => {},
  };
  const get = () => state;
  const set = (patch) => {
    const next = typeof patch === "function" ? patch(state) : patch;
    state = { ...state, ...next };
  };
  const runtime = createSessionRuntime({ get, set });
  const slice = createProjectSlice({
    get,
    set,
    runtime,
    persistCurrentSidebar: () => {},
    promoteProjectPath,
    removeProjectPath,
    upsertWorkspace,
    withProjectDisplayName,
    withoutRecordKey,
  });
  state = { ...state, ...slice };

  api.listProjectGroups = async () => ({ groups: [] });
  api.getOnboarding = async () => ({ completed: true });
  api.createProjectGroup = async (name, folders) => {
    createdRequests.push({ name, folders });
    return { group: { id: "group-1", name, primaryPath: folders[0], folders } };
  };
  api.setProject = async (path) => {
    setProjectRequests.push(path);
    return { workspace: { path, name: path.split("/").pop() } };
  };

  return {
    get: () => state,
    patched: slice,
    createdRequests,
    setProjectRequests,
    resets: () => resets,
    setResetWorkPanelContext: (fn) => {
      resetWorkPanelContext = fn;
    },
  };
}

test("creates and opens a project when the host returns a well-formed group", async () => {
  const fx = fixture();

  await fx.patched.createProjectFromFolders({
    name: "New project",
    folders: ["/synthetic/new-project"],
    primaryPath: "/synthetic/new-project",
  });

  assert.deepEqual(fx.createdRequests, [
    { name: "New project", folders: ["/synthetic/new-project"] },
  ]);
  assert.deepEqual(fx.setProjectRequests, ["/synthetic/new-project"]);
  assert.equal(fx.get().activeProjectPath, "/synthetic/new-project");
  assert.equal(fx.get().workspace.path, "/synthetic/new-project");
  assert.equal(fx.get().page, "chat");
  assert.equal(fx.get().createProjectDialogOpen, false);
});

test("reports a readable error instead of crashing when createProjectGroup returns undefined", async () => {
  const fx = fixture();
  let calls = 0;
  api.createProjectGroup = async () => {
    calls += 1;
    return undefined;
  };

  await assert.rejects(
    () =>
      fx.patched.createProjectFromFolders({
        name: "New project",
        folders: ["/synthetic/new-project"],
      }),
    (error) => {
      assert.ok(error instanceof Error, "rejects with an Error");
      assert.ok(
        !(error instanceof TypeError),
        "does not surface a TypeError from reading the missing group",
      );
      assert.doesNotMatch(error.message, /Cannot read properties of undefined/);
      assert.match(
        error.message,
        /projectCreateResultIncomplete|项目信息不完整|incomplete project data/i,
      );
      return true;
    },
  );

  assert.equal(calls, 1);
  // The failed create must not reach activation or corrupt visible state.
  assert.deepEqual(fx.setProjectRequests, []);
  assert.equal(fx.get().activeProjectPath, null);
  assert.equal(fx.get().workspace, null);
  assert.equal(fx.get().createProjectDialogOpen, true);
});

test("reports a readable error when the result has no group member", async () => {
  const fx = fixture();
  api.createProjectGroup = async () => ({});

  await assert.rejects(
    () =>
      fx.patched.createProjectFromFolders({
        name: "New project",
        folders: ["/synthetic/new-project"],
      }),
    /projectCreateResultIncomplete|项目信息不完整|incomplete project data/i,
  );

  assert.deepEqual(fx.setProjectRequests, []);
  assert.equal(fx.get().activeProjectPath, null);
});

test("falls back to the chosen folder when the group primaryPath is empty", async () => {
  const fx = fixture();
  api.createProjectGroup = async () => ({
    group: { id: "group-1", primaryPath: "", folders: [] },
  });

  await fx.patched.createProjectFromFolders({
    name: "New project",
    folders: ["/synthetic/fallback"],
    primaryPath: "/synthetic/fallback",
  });

  assert.deepEqual(fx.setProjectRequests, ["/synthetic/fallback"]);
  assert.equal(fx.get().activeProjectPath, "/synthetic/fallback");
  // No empty path may reach the downstream activation calls.
  assert.ok(fx.setProjectRequests.every((path) => path.trim().length > 0));
});
