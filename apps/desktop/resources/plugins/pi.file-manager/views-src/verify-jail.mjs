/**
 * 文件管理插件主进程（main.js）在「项目组里选中的那个文件夹」上的校验。
 *
 * 0.5.0 起，包含基点由 prefs.projectRoots 推导：项目关联了多个文件夹时，基点
 * 是用户选中的那一个，而不是工作区根。这件事是**越狱**行为，不看代码只看结果：
 * 所以这里用桩宿主驱动真实的 main.js（onLoad + onPanelInvoke），把基点当成可观
 * 测量来断言——列出的是哪个文件夹的目录、根相对读取解析到哪、兄弟文件夹的绝对
 * 路径算不算「组内」。
 *
 * 脚本放在 views-src：打包是把仓库副本的 views-src 整个删掉之后再打的（ADR 0241
 * 的发布流程），所以它不会变成包里的未知文件。
 *
 * 用法：pnpm verify:jail
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginMain = join(here, "..", "main.js");
const require = createRequire(pluginMain);

const root = mkdtempSync(join(tmpdir(), "pifm-jail-"));
const alpha = join(root, "alpha");
const beta = join(root, "beta");

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${label} ${detail}`);
}

async function main() {
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  writeFileSync(join(alpha, "only-in-alpha.txt"), "alpha\n");
  // issue #14：`.env` 不再是凭据黑名单的一部分；`.netrc` 仍然是。
  writeFileSync(join(alpha, ".env"), "SECRET=1\n");
  writeFileSync(join(alpha, ".netrc"), "machine example.invalid\n");
  writeFileSync(join(beta, "only-in-beta.txt"), "beta\n");
  writeFileSync(join(beta, ".env"), "SECRET=1\n");
  writeFileSync(join(beta, ".netrc"), "machine example.invalid\n");
  writeFileSync(join(root, "outside.txt"), "outside\n");

  let settings = { fmPrefs: {} };
  let prefsWrites = 0;
  // 项目组：alpha 是主根（工作区就是它），beta 是同一个项目里的另一个文件夹。
  const workspace = {
    path: alpha,
    name: "alpha",
    projectId: "grp-1",
    roots: [
      { path: alpha, name: "alpha", primary: true },
      { path: beta, name: "beta", primary: false },
    ],
  };

  globalThis.pi = {
    workspace: { get: async () => workspace },
    plugin: {
      getDataPath: async () => join(root, "data"),
      getSettings: async () => settings,
      setSettings: async (value) => {
        settings = value;
        prefsWrites += 1;
        return true;
      },
    },
    ui: { showToast: () => {} },
    fs: { openInBrowser: async () => {} },
  };

  const { onLoad, onPanelInvoke } = require(pluginMain);
  await onLoad();

  const scratch = join(root, "scratch");
  mkdirSync(scratch);
  writeFileSync(join(scratch, "only-in-alpha.txt"), "session copy");
  const directory = { sessionId: "one", path: scratch, projectPath: alpha };
  globalThis.pi.session = { getActiveDirectory: async () => directory };
  const scope = { sessionDirectory: directory, path: "only-in-alpha.txt" };
  check("session directory is separate from project roots", (await onPanelInvoke("fm.hello")).root.sessionDirectory?.path === scratch);
  check("session selection reads the session copy", (await onPanelInvoke("fm.read", scope)).text === "session copy");
  check("a parallel project request still reads the project copy", (await onPanelInvoke("fm.read", { path: scope.path })).text === "alpha\n");
  check("session selection retains path containment", (await onPanelInvoke("fm.read", { ...scope, path: "../outside.txt" })).code === "ESCAPE");
  check("a forged session root cannot be used", !(await onPanelInvoke("fm.list", { sessionDirectory: { ...directory, path: root } })).ok);
  globalThis.pi.session.getActiveDirectory = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  for (const channel of ['fm.hello', 'fm.workspace']) {
    check(`${channel} preserves the project when scratch is unavailable`, (await onPanelInvoke(channel)).root?.path === alpha);
  }
  check('a discovery error never redirects a session save', !(await onPanelInvoke('fm.write', { ...scope, text: 'stale' })).ok);
  check('a stale project request cannot read a sibling', (await onPanelInvoke('fm.read', { path: scope.path, expectedRoot: beta })).code === 'WORKSPACE_CHANGED');
  globalThis.pi.workspace.get = async () => null;
  check('unavailable scratch does not invent a project', !(await onPanelInvoke('fm.workspace')).root);
  globalThis.pi.session.getActiveDirectory = async () => ({ ...directory, projectPath: null });
  check("a temporary session has its own workspace", (await onPanelInvoke("fm.hello")).root?.path === scratch);
  globalThis.pi.session.getActiveDirectory = async () => null;
  check("a stale save never falls through to the project", (await onPanelInvoke("fm.write", { ...scope, text: "stale" })).code === "WORKSPACE_CHANGED");
  delete globalThis.pi.session;
  globalThis.pi.workspace.get = async () => workspace;
  const saveSettings = globalThis.pi.plugin.setSettings;
  globalThis.pi.plugin.setSettings = async () => { throw new Error('settings unavailable'); };
  check('failed root persistence is reported', !(await onPanelInvoke('fm.prefs.set', { partial: { projectRoots: { 'p:grp-1': beta } } })).ok);
  check('failed persistence keeps the active root', (await onPanelInvoke('fm.read', { path: scope.path, expectedRoot: alpha })).text === 'alpha\n');
  globalThis.pi.plugin.setSettings = saveSettings;

  console.log("1. 初始基点 = 主根");
  const hello = await onPanelInvoke("fm.hello", {});
  check("hello 报的是主根（工作区）", hello.root.path === alpha, hello.root.path);
  check("hello 暴露内置 Browser 能力", hello.capabilities?.openHtmlInBrowser === true);
  check("hello 带上了组里的全部文件夹", hello.root.roots?.length === 2);
  check("主根带 primary 标记", hello.root.roots?.[0]?.primary === true);
  delete globalThis.pi.fs.openInBrowser;
  const legacyHello = await onPanelInvoke("fm.hello", {});
  check("旧宿主不暴露内置 Browser 能力", legacyHello.capabilities?.openHtmlInBrowser === false);
  globalThis.pi.fs.openInBrowser = async () => {};
  const alphaListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "主根列出自己的文件",
    alphaListing.entries?.some((entry) => entry.name === "only-in-alpha.txt"),
    JSON.stringify(alphaListing).slice(0, 160),
  );

  mkdirSync(join(alpha, 'incoming'));
  mkdirSync(join(alpha, 'outgoing'));
  writeFileSync(join(alpha, 'move.txt'), 'old');
  const snapshot = (await onPanelInvoke('fm.list', { path: '' })).entries;
  const move = (from, options = {}) => onPanelInvoke('fm.move', {
    from, toDir: 'incoming', expectedRoot: alpha, expectedSource: snapshot.find(entry => entry.path === from), ...options,
  });
  writeFileSync(join(alpha, 'move.txt'), 'changed after cut');
  check('reject a changed source', (await move('move.txt')).code === 'STALE_MOVE');
  check('reject a different root', (await move('move.txt', { expectedRoot: beta })).code === 'WORKSPACE_CHANGED');
  check('do not move a directory into itself', !(await move('incoming', { toDir: 'incoming' })).entry);
  writeFileSync(join(alpha, 'outgoing', 'child.txt'), 'new child');
  check('adding a child does not invalidate the directory', (await move('outgoing')).ok);
  check('move retains children', readFileSync(join(alpha, 'incoming/outgoing/child.txt'), 'utf8') === 'new child');
  check('reject replacement directory identity', (await move('incoming', { toDir: '', from: 'incoming/outgoing' })).code === 'STALE_MOVE');

  console.log("\n2. 切到兄弟文件夹后基点跟着走");
  // 视图就是这样写的：一份「项目键 → 绝对路径」的记忆。
  await onPanelInvoke("fm.prefs.set", { partial: { projectRoots: { "p:grp-1": beta } } });
  check("选择被落盘", prefsWrites > 0 && settings.fmPrefs.projectRoots["p:grp-1"] === beta);
  // hello 报的是**工作区**（主根 + 组），不是「当前在看哪个」：后者是独立状态，
  // 可观测的是基点，所以断基点而不是从载荷里读一个选中项出来。
  const helloBeta = await onPanelInvoke("fm.hello", {});
  check("hello 仍然报主根", helloBeta.root.path === alpha);
  check("文件夹列表不变", helloBeta.root.roots?.length === 2);
  const betaListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "兄弟文件夹列出自己的文件",
    betaListing.entries?.some((entry) => entry.name === "only-in-beta.txt"),
    JSON.stringify(betaListing).slice(0, 160),
  );
  check(
    "主根的文件不再出现",
    !betaListing.entries?.some((entry) => entry.name === "only-in-alpha.txt"),
  );
  const siblingRead = await onPanelInvoke("fm.read", { path: "only-in-beta.txt" });
  check("根相对读取按选中的文件夹解析", siblingRead.ok === true, JSON.stringify(siblingRead).slice(0, 160));
  const primaryRead = await onPanelInvoke("fm.read", { path: "only-in-alpha.txt" });
  check(
    "主根的文件不能从兄弟文件夹根相对读到",
    primaryRead.ok === false,
    JSON.stringify(primaryRead).slice(0, 160),
  );

  console.log("\n3. 包含校验与凭据黑名单照旧");
  const escape = await onPanelInvoke("fm.read", { path: "../outside.txt" });
  check("向上一级被拒绝", escape.ok === false && escape.code === "ESCAPE", JSON.stringify(escape));
  const denied = await onPanelInvoke("fm.read", { path: ".netrc" });
  check("凭据文件被拒绝", denied.ok === false && denied.code === "DENIED_PATH", JSON.stringify(denied));
  // issue #14：.env 是普通的可编辑项目文件——列得出来、读得到、写得进。
  const envListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "`.env` 出现在目录树里",
    envListing.entries?.some((entry) => entry.name === ".env") === true,
    JSON.stringify(envListing.entries?.map((entry) => entry.name)),
  );
  check(
    "`.netrc` 不出现在目录树里",
    !envListing.entries?.some((entry) => entry.name === ".netrc"),
  );
  const envRead = await onPanelInvoke("fm.read", { path: ".env" });
  check("`.env` 读得到", envRead.ok === true && String(envRead.text ?? "").includes("SECRET"), JSON.stringify(envRead).slice(0, 160));
  const envWrite = await onPanelInvoke("fm.write", {
    path: ".env",
    text: "SECRET=2\n",
    expectedMtimeMs: envRead.mtimeMs,
    expectedSize: envRead.size,
  });
  check("`.env` 写得进", envWrite.ok === true, JSON.stringify(envWrite).slice(0, 160));

  console.log("\n4. 已注册文件夹下的绝对路径被归一化");
  // ADR 0249 §5：落在另一个已注册根里的绝对路径可以用那个根当基点。
  // 宿主送给视图的兄弟文件夹文件就是这个形状。
  const canonical = await onPanelInvoke("fm.read", { path: join(alpha, "only-in-alpha.txt") });
  check(
    "另一个已注册文件夹的文件按组内读取，不需要 external",
    canonical.ok === true && String(canonical.text ?? "").includes("alpha"),
    JSON.stringify(canonical).slice(0, 160),
  );
  const outsideAbsolute = await onPanelInvoke("fm.read", { path: join(root, "outside.txt") });
  check(
    "组外绝对路径被拒绝",
    outsideAbsolute.ok === false,
    JSON.stringify(outsideAbsolute).slice(0, 160),
  );
  const externalDenied = await onPanelInvoke("fm.read", { path: join(beta, ".netrc"), external: true });
  check("外部路径同样过凭据黑名单", externalDenied.ok === false && externalDenied.code === "DENIED_PATH");

  console.log("\n5. 按项目记忆");
  await onPanelInvoke("fm.prefs.set", { partial: { projectRoots: { "p:grp-1": alpha } } });
  const backToListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "切回来也记得住",
    backToListing.entries?.some((entry) => entry.name === "only-in-alpha.txt") === true,
    JSON.stringify(backToListing).slice(0, 160),
  );

  // 视图的写入形状：每次把「自己的有界记忆 + 当前项目」整份发过来（当前项目在
  // 末尾）。照同样顺序走 22 个项目，模拟用户先后在这些项目里切换过文件夹。
  let memory = { "p:grp-1": alpha };
  for (let index = 2; index <= 22; index += 1) {
    memory = { ...memory, [`p:grp-${index}`]: beta };
    if (Object.keys(memory).length > 20) {
      const keys = Object.keys(memory);
      memory = Object.fromEntries(keys.slice(keys.length - 20).map((key) => [key, memory[key]]));
    }
    await onPanelInvoke("fm.prefs.set", { partial: { projectRoots: memory } });
  }
  await onPanelInvoke("fm.prefs.set", { partial: { projectRoots: { ...memory, "p:grp-1": beta } } });
  const afterCap = Object.keys(settings.fmPrefs.projectRoots);
  check("记忆上限 20 个项目", afterCap.length === 20, `got ${afterCap.length}`);
  check("当前项目还在记忆里", afterCap.includes("p:grp-1"));
  check("最旧的那条被挤掉", !afterCap.includes("p:grp-2"));
  check("当前项目是最后一条（写入顺序 = 淘汰顺序）", afterCap.at(-1) === "p:grp-1");
  const afterCapListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "淘汰之后基点仍然是记住的那个文件夹",
    afterCapListing.entries?.some((entry) => entry.name === "only-in-beta.txt") === true,
    JSON.stringify(afterCapListing).slice(0, 160),
  );
  // 合并语义：只带一个键的写入（视图在偏好到手之前的那次点击）不能抹掉别的项目。
  await onPanelInvoke("fm.prefs.set", { partial: { projectRoots: { "p:grp-1": beta } } });
  check(
    "单键写入不影响别的项目",
    Object.keys(settings.fmPrefs.projectRoots).length === 20 && settings.fmPrefs.projectRoots["p:grp-22"] === beta,
  );

  console.log("\n6. 记忆指向已经不在组里的目录时退回主根");
  await onPanelInvoke("fm.prefs.set", { partial: { projectRoots: { "p:grp-1": join(root, "gone") } } });
  const staleListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "组外的旧记忆退回主根",
    staleListing.entries?.some((entry) => entry.name === "only-in-alpha.txt") === true,
    JSON.stringify(staleListing).slice(0, 160),
  );
  console.log("\n7. 宿主用正斜杠报目录（真实宿主就是这样），基点照样跟着记忆走");
  // 之前这一节不存在，用例里的桩宿主用的是反斜杠，形状太「一致」，于是掩盖了
  // 「记忆写盘时被 path.resolve 变成反斜杠、宿主却报正斜杠」这条真实链路。
  workspace.projectId = "grp-1";
  workspace.path = alpha.replace(/\\/g, "/");
  workspace.roots = [
    { path: alpha.replace(/\\/g, "/"), name: "alpha", primary: true },
    { path: beta.replace(/\\/g, "/"), name: "beta", primary: false },
  ];
  await onPanelInvoke("fm.prefs.set", {
    partial: { projectRoots: { "p:grp-1": beta.replace(/\\/g, "/") } },
  });
  const slashListing = await onPanelInvoke("fm.list", { path: "" });
  check(
    "切到兄弟文件夹后列的是它自己的文件",
    slashListing.entries?.some((entry) => entry.name === "only-in-beta.txt") === true,
    JSON.stringify(slashListing).slice(0, 160),
  );
  check(
    "主根的文件不再出现",
    !slashListing.entries?.some((entry) => entry.name === "only-in-alpha.txt"),
  );



  console.log("\n8. 老宿主（不带 roots / projectId）照旧");
  workspace.path = alpha;
  workspace.roots = undefined;
  workspace.projectId = undefined;
  const legacy = await onPanelInvoke("fm.hello", {});
  check("载荷里还是 path 与 name", legacy.root.path === alpha && legacy.root.name === "alpha");
  check("不报文件夹列表", legacy.root.roots === undefined);
  const legacyRead = await onPanelInvoke("fm.read", { path: "only-in-alpha.txt" });
  check("单根读取仍然能解析", legacyRead.ok === true);

  console.log("\nWorkbench preferences");
  await onPanelInvoke("fm.prefs.set", { partial: { wrapLines: false, sidebarWidth: 337.3, tablePageSize: 500 } });
  const workbenchPrefs = (await onPanelInvoke("fm.hello", {})).prefs;
  check("wrap, width and table size round-trip", workbenchPrefs.wrapLines === false && workbenchPrefs.sidebarWidth === 337 && workbenchPrefs.tablePageSize === 500);
  await onPanelInvoke("fm.prefs.set", { partial: { wrapLines: "true", sidebarWidth: 999 } });
  const clampedPrefs = (await onPanelInvoke("fm.hello", {})).prefs;
  check("invalid wrap is ignored; width is clamped", clampedPrefs.wrapLines === false && clampedPrefs.sidebarWidth === 520);

  console.log("\n9. xlsx 只读预览");
  writeFileSync(join(alpha, "book.xlsx"), xlsxBuffer());
  writeFileSync(join(alpha, "broken.xlsx"), Buffer.from("not a workbook"));
  const workbook = await onPanelInvoke("fm.read", { path: "book.xlsx" });
  check("xlsx 按文本返回，不再当成二进制", workbook.ok === true && workbook.kind === "text", JSON.stringify(workbook).slice(0, 180));
  check(
    "共享字符串、内联文字、数字和两张表都在",
    typeof workbook.text === "string" &&
      workbook.text.includes("# 明细") &&
      workbook.text.includes("名称\t数量") &&
      workbook.text.includes("甲\t2") &&
      workbook.text.includes("# 汇总") &&
      workbook.text.includes("合计"),
    String(workbook.text).slice(0, 180),
  );
  const broken = await onPanelInvoke("fm.read", { path: "broken.xlsx" });
  check("损坏的 xlsx 仍是不支持预览", broken.ok === true && broken.kind === "binary", JSON.stringify(broken).slice(0, 180));
  check("工作簿是只读的", workbook.readOnly === true, String(workbook.readOnly));
  check(
    "主进程不往表格里塞提示文案（文案由视图本地化）",
    !String(workbook.text).includes("预览已截断") && workbook.workbook === undefined,
    String(workbook.text).slice(-80),
  );

  // 视图的「编辑 → 保存」曾经能把派生文本写回 .xlsx，把工作簿变成纯文本。
  const bytesBefore = readFileSync(join(alpha, "book.xlsx"));
  const refused = await onPanelInvoke("fm.write", {
    path: "book.xlsx",
    text: String(workbook.text),
    expectedMtimeMs: workbook.mtimeMs,
    expectedSize: workbook.size,
  });
  check("fm.write 拒绝写工作簿", refused.ok === false && refused.code === "READ_ONLY", JSON.stringify(refused).slice(0, 160));
  check("工作簿字节没被改动", Buffer.compare(bytesBefore, readFileSync(join(alpha, "book.xlsx"))) === 0);

  writeFileSync(join(alpha, "rows.xlsx"), bigSheetWorkbook(5001));
  const rowsRead = await onPanelInvoke("fm.read", { path: "rows.xlsx" });
  check(
    "行数超上限时标记截断，并把上限数字交给视图",
    rowsRead.ok === true &&
      rowsRead.workbook?.truncated === true &&
      rowsRead.workbook?.limits?.rows === 5000 &&
      String(rowsRead.text).split("\n").length === 5000,
    JSON.stringify({ workbook: rowsRead.workbook, lines: String(rowsRead.text).split("\n").length }),
  );

  writeFileSync(join(alpha, "bomb.xlsx"), bombWorkbook(40));
  const bombRead = await onPanelInvoke("fm.read", { path: "bomb.xlsx" });
  check(
    "部件解压超上限按「读不全」处理，不把几十 MB 文本交出去",
    bombRead.ok === true &&
      bombRead.kind === "text" &&
      bombRead.workbook?.incomplete === true &&
      String(bombRead.text).length < 4096,
    JSON.stringify({ kind: bombRead.kind, workbook: bombRead.workbook, length: String(bombRead.text).length }),
  );

  writeFileSync(join(alpha, "missing.xlsx"), missingSheetWorkbook());
  const missingRead = await onPanelInvoke("fm.read", { path: "missing.xlsx" });
  check(
    "工作表部件缺失标记「读不全」，不谎报行列截断",
    missingRead.ok === true && missingRead.workbook?.incomplete === true && missingRead.workbook?.truncated !== true,
    JSON.stringify(missingRead.workbook ?? null),
  );

  writeFileSync(join(alpha, "reversed.xlsx"), reversedRelsWorkbook());
  const reversedRead = await onPanelInvoke("fm.read", { path: "reversed.xlsx" });
  check(
    "关系属性顺序反转也能找到正确的工作表",
    reversedRead.ok === true && reversedRead.text === "42" && reversedRead.workbook === undefined,
    JSON.stringify({ text: reversedRead.text, workbook: reversedRead.workbook }),
  );

  console.log(`\n${failures === 0 ? "JAIL VERIFY PASSED" : `${failures} FAILURE(S)`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main()
  .catch((error) => {
    console.error("JAIL VERIFY ERROR:", error);
    process.exitCode = 1;
  })
  .finally(() => {
    rmSync(root, { recursive: true, force: true });
  });

function zipStore(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const data = deflateRawSync(Buffer.from(file.text));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(file.text), 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(Buffer.concat([local, name, data]));
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(Buffer.byteLength(file.text), 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([entry, name]));
    offset += locals.at(-1).length;
  }
  const directory = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

function xlsxBuffer() {
  return zipStore([
    {
      name: "xl/sharedStrings.xml",
      text: "<sst><si><t>名称</t></si><si><t>甲</t></si><si><t>合计</t></si></sst>",
    },
    {
      name: "xl/worksheets/sheet1.xml",
      text: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>2</v></c></row></sheetData></worksheet>',
    },
    {
      name: "xl/worksheets/sheet2.xml",
      text: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>2</v></c></row></sheetData></worksheet>',
    },
    {
      name: "xl/workbook.xml",
      text: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="明细" sheetId="1" r:id="rId1"/><sheet name="汇总" sheetId="2" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    },
  ]);
}

// 一张表 5001 行：验证行上限确实生效，且上限数字交给视图。
function bigSheetWorkbook(rowCount) {
  const rows = [];
  for (let index = 1; index <= rowCount; index += 1) {
    rows.push(`<row r="${index}"><c r="A${index}"><v>${index}</v></c></row>`);
  }
  return zipStore([
    { name: "xl/worksheets/sheet1.xml", text: `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>` },
    { name: "xl/workbook.xml", text: '<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
  ]);
}

// 压缩炸弹：几十 KB 的包解压出几十 MB 的 sharedStrings（压缩比 1000:1 量级）。
function bombWorkbook(megabytes) {
  return zipStore([
    { name: "xl/sharedStrings.xml", text: `<sst><si><t>${"a".repeat(megabytes * 1024 * 1024)}</t></si></sst>` },
    {
      name: "xl/worksheets/sheet1.xml",
      text: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    },
    { name: "xl/workbook.xml", text: '<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
  ]);
}

// workbook.xml 列了两张表，但第二张的部件在压缩包里根本不存在。
function missingSheetWorkbook() {
  return zipStore([
    {
      name: "xl/worksheets/sheet1.xml",
      text: '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
    },
    {
      name: "xl/workbook.xml",
      text: '<workbook><sheets><sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet9.xml"/></Relationships>',
    },
  ]);
}

// 属性顺序反转：Target 写在 Id 前面。XML 属性顺序没有语义，靠正则吃固定顺序的
// 实现会静默退回 sheet1.xml、读到一张错表。
function reversedRelsWorkbook() {
  return zipStore([
    {
      name: "xl/worksheets/sheet7.xml",
      text: '<worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>',
    },
    { name: "xl/workbook.xml", text: '<workbook><sheets><sheet name="R" sheetId="1" r:id="rId9"/></sheets></workbook>' },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: '<Relationships><Relationship Target="worksheets/sheet7.xml" Id="rId9"/></Relationships>',
    },
  ]);
}
