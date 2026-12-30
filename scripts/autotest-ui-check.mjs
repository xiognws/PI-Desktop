// Real click-through of the AutoTest "测试计划" and "步骤接入" pages against a
// freshly started pi-autotest with its own sandbox data dir.
//
//   node scripts/autotest-plans-ui-check.mjs
//
// It does not touch the user's installed app or its data: the service runs on
// a scratch data dir and a free port, the browser is a throwaway headless
// Edge profile. Evidence (JSON lines + screenshot) is printed and saved under
// <tmp>/autotest-plans-ui/.

import { execFileSync } from 'node:child_process'
import { startService } from './autotest-service.mjs'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Point these at a packaged tree to check the shipped build instead of a local
// cargo build: AUTOTEST_UI_CHECK_BIN / AUTOTEST_UI_CHECK_KEEP_UI=1 /
// AUTOTEST_UI_CHECK_OUT / AUTOTEST_UI_CHECK_PORT.
const BIN =
  process.env.AUTOTEST_UI_CHECK_BIN ||
  join(REPO, 'target', 'debug', process.platform === 'win32' ? 'pi-autotest.exe' : 'pi-autotest')
const UI_DIST = process.env.AUTOTEST_UI_CHECK_UI_DIST || join(REPO, 'services', 'autotest', 'ui', 'dist')
const KEEP_UI = process.env.AUTOTEST_UI_CHECK_KEEP_UI === '1'
const OUT = process.env.AUTOTEST_UI_CHECK_OUT || join(tmpdir(), 'autotest-plans-ui')
const DATA = join(OUT, 'data')
const PORT = Number(process.env.AUTOTEST_UI_CHECK_PORT || 4181)
const BASE = `http://127.0.0.1:${PORT}`

const steps = []
let failures = 0

function record(step, ok, detail) {
  steps.push({ step, ok, detail })
  if (!ok) failures += 1
  console.log(JSON.stringify({ step, ok, detail }))
}

function assert(step, ok, detail) {
  record(step, Boolean(ok), detail)
  if (!ok) throw new Error(`${step}: ${detail}`)
}

async function call(method, path, body, expect = [200]) {
  const response = await fetch(BASE + path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let payload = text
  try {
    payload = JSON.parse(text)
  } catch {
    // non-JSON body is kept as text
  }
  if (!expect.includes(response.status)) {
    throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 300)}`)
  }
  return { status: response.status, payload }
}

async function waitHealthy() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`)
      if (response.ok) return
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 250))
  }
  throw new Error('pi-autotest did not become healthy')
}

async function main() {
  if (!existsSync(BIN)) throw new Error(`missing binary: ${BIN} (cargo build -p autotest-core --locked)`)
  // The binary serves the UI from <exe dir>/ui/dist, the same layout the
  // packaging step produces.
  const servedUi = join(dirname(BIN), 'ui', 'dist')
  // 把 UI_DIST 指到打包树自己时不要「先删再拷」：源和目标同一个目录，
  // 删完就没得拷了（曾把打包产物的 ui/dist 清空）。
  const sameDir = resolve(servedUi) === resolve(UI_DIST)
  if (!KEEP_UI) {
    if (!sameDir) {
      rmSync(servedUi, { recursive: true, force: true })
      mkdirSync(dirname(servedUi), { recursive: true })
      const { cpSync } = await import('node:fs')
      cpSync(UI_DIST, servedUi, { recursive: true })
    }
  }
  assert('ui_dist_served', existsSync(join(servedUi, 'index.html')), servedUi)

  rmSync(DATA, { recursive: true, force: true })
  mkdirSync(DATA, { recursive: true })
  // 走查走「真数据」路径：先把框架仓库目录立起来（config.rs 用 repo_dir/.git 判
  // repo_ready），否则 POST /scripts 会 409 REPO_MISSING，只能手工往库里插行。
  // 有它之后项目 / 用例 / 脚本全走产品自己的接口，落盘与写行都由产品代码完成。
  const repoDir = join(DATA, 'AutoTest', 'frameworks')
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q'], { cwd: repoDir })
  const logPath = join(OUT, 'service.log')
  const started = startService({
    bin: BIN,
    port: PORT,
    cwd: REPO,
    env: {
      ...process.env,
      AUTOTEST_DATA_DIR: DATA,
      AUTOTEST_SETTINGS_FILE: join(OUT, 'settings.json'),
      AUTOTEST_PLATFORM_DB: join(OUT, 'platform.db'),
    },
    logPath,
  })
  const service = started.service

  let browser
  try {
    await waitHealthy()
    record('service_healthy', true, `${BASE} (data dir ${DATA})`)

    const project = await call('POST', '/api/projects', { name: '计划页走查' })
    const pid = project.payload.id
    const created = await call('POST', `/api/projects/${pid}/cases`, {
      name: '命令退出码为 0 时通过',
      steps: '1. 执行 echo hello-command',
      expected: '退出码 0',
    })
    const caseId = created.payload.id

    // 真实创建脚本：POST /scripts（产品自己写文件 + 写行），不再手工插 sqlite。
    const cmdScript = await call('POST', `/api/projects/${pid}/scripts`, {
      name: 'cmd_case.txt',
      case_id: caseId,
      language: 'command',
      content: 'echo hello-command',
    })
    const cmdScriptId = cmdScript.payload.id
    record('fixture_case', true, `${pid} / ${caseId} / ${cmdScriptId}`)

    // 夹具二：「f 跳到下一个失败步骤」要一条「一次执行多步、其中两步非通过」的记录。
    // 引擎每次按脚本建独立执行（一步），所以这里按 execution_events 的结构写一条
    // 三段步骤的执行（通过 / 失败 / 跳过）——和详情页读到的数据完全同形。
    // 项目目录由 repo_ready 决定：仓库目录存在后落在 <repo>/autotest-data/projects 下。
    const projectRoot = join(DATA, 'AutoTest', 'frameworks', 'autotest-data', 'projects', pid)
    const fixtureDb = new DatabaseSync(join(projectRoot, 'data.db'))
    const fixtureRun = fixtureDb
      .prepare(
        "INSERT INTO executions (plan_id, name, total, passed, failed, skipped, running, status, executor, channel) VALUES (NULL, '步骤键盘走查夹具', 3, 1, 1, 1, 0, '失败', 'command', 'ui')",
      )
      .run()
    const failExecId = Number(fixtureRun.lastInsertRowid)
    const fixtureRunId = 'run_fixture_keysteps'
    const fixtureNow = new Date().toISOString()
    const insertEvent = fixtureDb.prepare(
      'INSERT INTO execution_events (execution_id, seq, type, payload) VALUES (?, ?, ?, ?)',
    )
    const fixtureEvent = (seq, type, payload) =>
      insertEvent.run(
        failExecId,
        seq,
        type,
        JSON.stringify({ schemaVersion: 1, type, seq, ts: fixtureNow, runId: fixtureRunId, ...payload }),
      )
    fixtureEvent(0, 'run.start', { caseIds: [caseId], channel: 'ui', projectId: pid, startedAt: fixtureNow })
    fixtureEvent(1, 'case.start', { caseId, attempt: 1, startedAt: fixtureNow })
    fixtureEvent(2, 'step.start', { caseId, index: 0, kind: 'act', label: '步骤一：准备', stepId: 'step_a' })
    fixtureEvent(3, 'step.end', { caseId, stepId: 'step_a', status: 'pass', durationMs: 12 })
    fixtureEvent(4, 'step.start', { caseId, index: 1, kind: 'act', label: '步骤二：核对', stepId: 'step_b' })
    fixtureEvent(5, 'step.end', {
      caseId,
      stepId: 'step_b',
      status: 'fail',
      durationMs: 20,
      detail: { stderr: 'assert 1 == 2 failed' },
    })
    fixtureEvent(6, 'step.start', { caseId, index: 2, kind: 'assert', label: '步骤三：写入结果', stepId: 'step_c' })
    fixtureEvent(7, 'step.end', { caseId, stepId: 'step_c', status: 'skip', durationMs: 0 })
    fixtureEvent(8, 'case.end', { caseId, status: 'fail', failure: 'assert 1 == 2 failed' })
    fixtureEvent(9, 'run.end', { status: 'fail', counts: { pass: 1, fail: 1, skip: 1 }, durationMs: 32 })
    fixtureDb.close()
    record('fixture_failing_execution', failExecId > 0, `#${failExecId} 3 步（通过/失败/跳过）`)

    const bench = await call('POST', `/api/projects/${pid}/workflow/resources`, {
      name: 'bench_a',
      kind: 'bench',
    })
    record('fixture_resource', true, JSON.stringify(bench.payload).slice(0, 120))

    browser = await chromium.launch({ channel: 'msedge', headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() !== 'error') return
      const text = message.text()
      // The editor's optional Python LSP websocket is not served by this build
      // (no basedpyright in the pack); the browser logs the failed handshake
      // as a console error even though the editor handles it. Known benign.
      if (text.includes('/ws/lsp/')) return
      pageErrors.push(`console: ${text}`)
    })

    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: '测试计划' }).waitFor({ timeout: 15000 })
    assert('page_renders_empty_state', await page.getByText('还没有测试计划').isVisible(), 'empty state visible')

    await page.getByPlaceholder('夜间回归').fill('夜间回归')
    await page.getByPlaceholder('case_xxx, case_yyy').fill(caseId)
    await page.getByPlaceholder('bench_a').fill('bench_a')
    await page.getByRole('button', { name: '建计划' }).click()

    await page.getByText('已建计划：夜间回归').waitFor({ timeout: 10000 })
    const planCard = page.locator('article').first()
    const cardText = (await planCard.innerText()).replace(/\s+/g, ' ')
    assert('plan_created_in_ui', cardText.includes('夜间回归') && cardText.includes('1 条用例'), cardText.slice(0, 160))

    const nextRunBefore = await planCard.locator('span', { hasText: '下次' }).innerText()

    await planCard.getByRole('button', { name: '立即执行' }).click()
    const outcome = await page
      .getByText(/已触发|这一分钟已经触发过|触发失败/)
      .first()
      .waitFor({ timeout: 30000 })
      .then(() => page.getByText(/已触发|这一分钟已经触发过|触发失败/).first().innerText())
      .catch(async () => (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 400))
    assert('manual_fire_from_ui', /已触发「夜间回归」：1 个执行（pass）/.test(outcome), outcome)

    const nextRunAfter = await planCard.locator('span', { hasText: '下次' }).innerText()
    assert('manual_fire_keeps_schedule', nextRunAfter === nextRunBefore, `${nextRunBefore} -> ${nextRunAfter}`)

    // 同分钟重复触发是幂等拒绝；万一正好跨了分钟，再点一次就必然落在同一分钟里。
    let duplicateSeen = false
    for (let attempt = 0; attempt < 3 && !duplicateSeen; attempt += 1) {
      await planCard.getByRole('button', { name: '立即执行' }).click()
      duplicateSeen = await page
        .getByText(/这一分钟已经触发过/)
        .first()
        .waitFor({ timeout: 8000 })
        .then(() => true)
        .catch(() => false)
    }
    assert('second_fire_is_duplicate', duplicateSeen, '这一分钟已经触发过')

    assert('flaky_section_present', await page.getByText('没有 flaky 用例').isVisible(), 'flaky empty state visible')
    assert('no_page_errors', pageErrors.length === 0, pageErrors.join(' | ') || 'none')

    // Layout evidence that does not need a picture: the nav marks the page,
    // the summary strip shows all three counters, and nothing overflows.
    const layout = await page.evaluate(() => {
      const navLink = [...document.querySelectorAll('a')].find((link) => link.textContent?.trim() === '测试计划')
      const summary = document.body.innerText
      const overflow = [...document.querySelectorAll('main *')]
        .filter((element) => element.scrollWidth > element.clientWidth + 2 && element.clientWidth > 0)
        .map((element) => `${element.tagName.toLowerCase()}.${String(element.className).slice(0, 40)}`)
      return {
        navActive: Boolean(navLink && /router-link-active/.test(navLink.className)),
        counters: ['个计划', '个到期', '条 flaky'].filter((label) => summary.includes(label)),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overflow: overflow.slice(0, 5),
      }
    })
    assert('layout', layout.navActive && layout.counters.length === 3 && layout.docOverflow <= 1, JSON.stringify(layout))

    const screenshot = join(OUT, 'plans-page.png')
    await page.screenshot({ path: screenshot, fullPage: true })
    record('screenshot', existsSync(screenshot), screenshot)

    const executions = await call('GET', `/api/projects/${pid}/executions`)
    const row = executions.payload.executions[0]
    assert('execution_recorded', row && row.status === '已完成', JSON.stringify(row).slice(0, 200))

    // ---- 步骤接入页：把 exec 一步切给手工结果，再存一份判定 ----
    await page.goto(`${BASE}/project/${pid}/stages`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: '步骤接入' }).waitFor({ timeout: 15000 })
    // Only the three adapter cards carry a select; the prompt cards below do not.
    const cards = page.locator('article').filter({ has: page.locator('select') })
    const cardCount = await cards.count()
    const pageText = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 260)
    assert(
      'stages_listed',
      cardCount === 3,
      `${cardCount} stage cards | errors=${pageErrors.join(' ; ') || 'none'} | text=${pageText}`,
    )

    const execCard = cards.filter({ hasText: '脚本执行' })
    await execCard.locator('select').selectOption('manual')
    await execCard.getByRole('button', { name: '保存接入方式' }).click()
    await page.getByText('「exec」改由手工结果接管').waitFor({ timeout: 10000 })

    const manualBox = execCard.locator('textarea')
    await manualBox.waitFor({ timeout: 10000 })
    await manualBox.fill('{"status":"pass","message":"手工判定"}')
    await execCard.getByRole('button', { name: '保存手工结果' }).click()
    await page
      .getByText('「exec」的手工结果已保存')
      .waitFor({ timeout: 10000 })
      .catch(async () => {
        const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
        throw new Error(`manual-save status: ${text.slice(0, 260)}`)
      })

    const stagesRes = await fetch(`${BASE}/api/projects/${pid}/workflow/stages`)
    const stagesBody = await stagesRes.json()
    const execStage = (stagesBody?.data?.stages || []).find((item) => item.stage === 'exec')
    assert(
      'stage_adapter_saved_from_ui',
      execStage?.adapter?.kind === 'manual' && execStage?.manual?.status === 'pass',
      JSON.stringify(execStage?.adapter || {}),
    )

    // ---- 步骤接入页：HTTP 服务 / MCP 工具接法，并在计划页真跑一次 ----
    const { createServer } = await import('node:http')
    const hits = []
    const adapterServer = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        hits.push(`${req.url} ${body}`)
        res.setHeader('content-type', 'application/json')
        if (req.url === '/exec') {
          res.end(JSON.stringify({ status: 'pass', message: 'http 适配器看到脚本 cmd_case.txt' }))
          return
        }
        if (req.url === '/mcp') {
          const rpc = JSON.parse(body || '{}')
          if (rpc.method === 'initialize') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'bench', version: '0' } },
              }),
            )
            return
          }
          if (rpc.method === 'tools/call') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: { structuredContent: { status: 'fail', message: `mcp 工具 ${rpc.params?.name} 判定失败` } },
              }),
            )
            return
          }
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise((done) => adapterServer.listen(0, '127.0.0.1', done))
    const adapterPort = adapterServer.address().port
    const adapterUrl = `http://127.0.0.1:${adapterPort}`

    await page.reload({ waitUntil: 'networkidle' })
    await execCard.locator('select').selectOption('http')
    await execCard.getByPlaceholder('http://127.0.0.1:9100/mcp').fill(`${adapterUrl}/exec`)
    await execCard.getByRole('button', { name: '保存接入方式' }).click()
    await page.getByText(`「exec」改由 HTTP 服务接管：${adapterUrl}/exec`).waitFor({ timeout: 10000 })

    const afterHttp = await fetch(`${BASE}/api/projects/${pid}/workflow/stages`).then((r) => r.json())
    const httpStage = (afterHttp?.data?.stages || []).find((item) => item.stage === 'exec')
    assert('stage_http_adapter_saved_from_ui', httpStage?.adapter?.kind === 'http', JSON.stringify(httpStage?.adapter || {}))

    // 计划页「立即执行」：这次 exec 一步由 HTTP 服务判定，结论必须是 pass。
    // 用一张新计划，因为「夜间回归」这一分钟已经触发过（同分钟重复触发是幂等拒绝）。
    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    await page.getByPlaceholder('夜间回归').fill('HTTP 适配器回归')
    await page.getByPlaceholder('case_xxx, case_yyy').fill(caseId)
    await page.getByPlaceholder('bench_a').fill('bench_a')
    await page.getByRole('button', { name: '建计划' }).click()
    await page.getByText('已建计划：HTTP 适配器回归').waitFor({ timeout: 10000 })
    await page.locator('article').filter({ hasText: 'HTTP 适配器回归' }).getByRole('button', { name: '立即执行' }).click()
    await page.getByText(/已触发「HTTP 适配器回归」：1 个执行（pass）/).waitFor({ timeout: 30000 })
    const httpHit = hits.find((line) => line.startsWith('/exec '))
    assert(
      'http_adapter_judged_from_plans_page',
      Boolean(httpHit && httpHit.includes('cmd_case.txt')),
      httpHit ? httpHit.slice(0, 120) : 'no /exec hit',
    )

    // assert 卡片：从页面切成 HTTP 服务，再切回内置
    await page.goto(`${BASE}/project/${pid}/stages`, { waitUntil: 'networkidle' })
    const assertCard = cards.filter({ hasText: '契约断言生成' }).first()
    await assertCard.locator('select').selectOption('http')
    await assertCard.getByPlaceholder('http://127.0.0.1:9100/mcp').fill(`${adapterUrl}/assert`)
    await assertCard.getByRole('button', { name: '保存接入方式' }).click()
    await page.getByText(`「assert」改由 HTTP 服务接管：${adapterUrl}/assert`).waitFor({ timeout: 10000 })
    // 保存成功后组件还会重读阶段列表（busy 到那之后才清）——重读若在切下拉之后落地会把
    // 下拉重置回 http，于是第二次保存又发 http、toast 永远等不到「回到内置实现」。
    // 先等这张卡的保存按钮重新可用（busy 清了、重读落地了），再切回内置。
    const waitAdapterIdle = async (stageLabel) => {
      await page.waitForFunction(
        (label) => {
          const card = Array.from(document.querySelectorAll('article')).find((el) =>
            (el.textContent || '').includes(label),
          )
          const button = Array.from(card?.querySelectorAll('button') || []).find((el) =>
            (el.textContent || '').includes('保存接入方式'),
          )
          return Boolean(button) && !button.disabled
        },
        stageLabel,
        { timeout: 10000 },
      )
    }
    await waitAdapterIdle('契约断言生成')
    await assertCard.locator('select').selectOption('builtin')
    await assertCard.getByRole('button', { name: '保存接入方式' }).click()
    await page.getByText('「assert」回到内置实现').waitFor({ timeout: 10000 })
    await waitAdapterIdle('契约断言生成')
    const afterAssert = await fetch(`${BASE}/api/projects/${pid}/workflow/stages`).then((r) => r.json())
    const assertStage = (afterAssert?.data?.stages || []).find((item) => item.stage === 'assert')
    assert('stage_assert_card_switched_and_restored', assertStage?.adapter?.kind === 'builtin', JSON.stringify(assertStage?.adapter || {}))

    // ---- 显式「刷新」按服务端原样重置草稿：改下拉不保存 → 点刷新 → 下拉回到服务端值
    // （保存后的静默重读才保留手改草稿，见 lib/stageDrafts；这两条分支别互相串了）----
    await assertCard.locator('select').selectOption('command')
    const dirtyBeforeRefresh = await assertCard.locator('select').inputValue()
    await page.getByRole('button', { name: '刷新' }).click()
    await page
      .waitForFunction(
        () => {
          const card = Array.from(document.querySelectorAll('article')).find((el) =>
            (el.textContent || '').includes('契约断言生成'),
          )
          const select = card?.querySelector('select')
          return select?.value === 'builtin'
        },
        null,
        { timeout: 10000 },
      )
      .catch(() => '')
    await waitAdapterIdle('契约断言生成')
    const selectAfterRefresh = await assertCard.locator('select').inputValue()
    const refreshStage = await fetch(`${BASE}/api/projects/${pid}/workflow/stages`).then((r) => r.json())
    const assertAfterRefresh = (refreshStage?.data?.stages || []).find((item) => item.stage === 'assert')
    assert(
      'stage_refresh_resets_unsaved_draft',
      dirtyBeforeRefresh === 'command' &&
        selectAfterRefresh === 'builtin' &&
        assertAfterRefresh?.adapter?.kind === 'builtin',
      JSON.stringify({ dirtyBeforeRefresh, selectAfterRefresh, server: assertAfterRefresh?.adapter?.kind }),
    )

    // 换成 MCP 工具接法：选 mcp 后出现工具名输入
    await page.goto(`${BASE}/project/${pid}/stages`, { waitUntil: 'networkidle' })
    await execCard.locator('select').selectOption('mcp')
    await execCard.getByPlaceholder('http://127.0.0.1:9100/mcp').fill(`${adapterUrl}/mcp`)
    const toolBox = execCard.getByPlaceholder('run_case')
    await toolBox.waitFor({ timeout: 10000 })
    await toolBox.fill('judge')
    await execCard.getByRole('button', { name: '保存接入方式' }).click()
    await page.getByText(`「exec」改由 MCP 工具 judge 接管：${adapterUrl}/mcp`).waitFor({ timeout: 10000 })
    const afterMcp = await fetch(`${BASE}/api/projects/${pid}/workflow/stages`).then((r) => r.json())
    const mcpStage = (afterMcp?.data?.stages || []).find((item) => item.stage === 'exec')
    assert(
      'stage_mcp_adapter_saved_from_ui',
      mcpStage?.adapter?.kind === 'mcp' && mcpStage?.adapter?.args?.[0] === 'judge',
      JSON.stringify(mcpStage?.adapter || {}),
    )
    const cardShowsMcp = (await execCard.innerText()).replace(/\s+/g, ' ')
    assert('stage_mcp_badge_in_ui', cardShowsMcp.includes('MCP 工具'), cardShowsMcp.slice(0, 120))

    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    await page.getByPlaceholder('夜间回归').fill('MCP 适配器回归')
    await page.getByPlaceholder('case_xxx, case_yyy').fill(caseId)
    await page.getByPlaceholder('bench_a').fill('bench_a')
    await page.getByRole('button', { name: '建计划' }).click()
    await page.getByText('已建计划：MCP 适配器回归').waitFor({ timeout: 10000 })
    await page.locator('article').filter({ hasText: 'MCP 适配器回归' }).getByRole('button', { name: '立即执行' }).click()
    await page.getByText(/已触发「MCP 适配器回归」：1 个执行（fail）/).waitFor({ timeout: 30000 })
    const mcpHit = hits.find((line) => line.startsWith('/mcp ') && line.includes('tools/call'))
    assert(
      'mcp_adapter_judged_from_plans_page',
      Boolean(mcpHit && mcpHit.includes('"judge"')),
      mcpHit ? mcpHit.slice(0, 160) : 'no tools/call hit',
    )
    adapterServer.close()

    // 回到步骤接入页（后面截这张图时 exec 一步由 MCP 接管）
    await page.goto(`${BASE}/project/${pid}/stages`, { waitUntil: 'networkidle' })

    // ---- 阶段提示词：从页面改一段规则，再恢复内置 ----
    const promptCard = page.locator('article').filter({ hasText: 'case-design' }).first()
    await promptCard.getByRole('button', { name: /查看|刷新/ }).click()
    const promptBox = promptCard.locator('textarea')
    await promptBox.waitFor({ timeout: 10000 })
    await promptBox.fill('本项目只按功率条款出用例。')
    await promptCard.getByRole('button', { name: '保存本项目规则' }).click()
    await page.getByText(/「case-design」的规则已改为项目自改/).waitFor({ timeout: 10000 })

    const promptRes = await fetch(`${BASE}/api/projects/${pid}/workflow/prompts/case-design`)
    const promptBody = await promptRes.json()
    const promptNow = promptBody?.data?.prompt
    assert(
      'prompt_override_saved_from_ui',
      promptNow?.source === 'local' && promptNow?.body === '本项目只按功率条款出用例。',
      String(promptNow?.ref || ''),
    )

    await promptCard.getByRole('button', { name: '恢复内置' }).click()
    await page.getByText(/「case-design」的规则已恢复内置/).waitFor({ timeout: 10000 })
    const restoredRes = await fetch(`${BASE}/api/projects/${pid}/workflow/prompts/case-design`)
    const restoredBody = await restoredRes.json()
    assert(
      'prompt_restored_from_ui',
      restoredBody?.data?.prompt?.source === 'builtin',
      String(restoredBody?.data?.prompt?.ref || ''),
    )

    // ---- 用例页：人工改用例（编辑对话框落库，并盖过设计快照） ----
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    await page.getByText('命令退出码为 0 时通过').first().waitFor({ timeout: 15000 })
    await page.getByRole('button', { name: '编辑' }).first().click()
    const editDialog = page.locator('div.fixed').filter({ hasText: '编辑测试用例' })
    await editDialog.waitFor({ timeout: 10000 })
    await editDialog.locator('input').nth(1).fill('人工改的前置条件')
    await editDialog.locator('textarea').nth(0).fill('1. 人工改的步骤')
    await editDialog.locator('textarea').nth(1).fill('人工改的预期结果')
    await editDialog.getByRole('button', { name: '保存' }).click()
    await editDialog.waitFor({ state: 'detached', timeout: 10000 })

    const caseRes = await fetch(`${BASE}/api/projects/${pid}/cases/${caseId}`)
    const caseBody = await caseRes.json()
    assert(
      'case_edited_from_ui',
      caseBody?.steps === '1. 人工改的步骤' && caseBody?.expected === '人工改的预期结果',
      JSON.stringify({ steps: caseBody?.steps, expected: caseBody?.expected }),
    )

    // ---- 脚本编辑器：给脚本声明台架 ----
    await page.goto(`${BASE}/project/${pid}/scripts/${cmdScriptId}/edit`, { waitUntil: 'domcontentloaded' })
    const benchInput = page.getByPlaceholder('台架(逗号分隔)')
    await benchInput.waitFor({ timeout: 30000 })
    await benchInput.fill('bench_a')
    await page.getByRole('button', { name: '保存台架' }).click()

    // The editor's status line is shared with the LSP start-up message, so the
    // proof is read back from the API instead of racing that line.
    let savedResources = ''
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const scriptsRes = await fetch(`${BASE}/api/projects/${pid}/scripts`)
      const scriptsBody = await scriptsRes.json()
      const savedScript = (scriptsBody?.scripts || []).find((item) => item.id === cmdScriptId)
      savedResources = String(savedScript?.resources || '')
      if (savedResources.includes('bench_a')) break
      await new Promise((done) => setTimeout(done, 250))
    }
    assert('script_bench_saved_from_ui', savedResources.includes('bench_a'), savedResources)

    // ---- 全站走查：按侧栏把每个页面都打开一遍 ----
    // 有失败请求 / 页面报错 / 横向溢出 / 空白页，都算这一页不过。
    const NAV_PAGES = [
      ['pipeline', '流水线'],
      ['stages', '步骤接入'],
      ['plans', '测试计划'],
      ['runs', '运行记录'],
      ['approvals', '待审批'],
      ['cases', '用例'],
      ['scripts', '脚本'],
      ['executions', '执行'],
      ['reports', '报告'],
      ['bugs', '缺陷'],
      ['requirements', '项目资料'],
      ['knowledge', '知识库'],
      ['contract', '被测件契约'],
      ['settings', '设置'],
    ]
    const badRequests = []
    const onResponse = (response) => {
      const url = response.url()
      if (url.startsWith(`${BASE}/api/`) && response.status() >= 400) {
        badRequests.push(`${response.status()} ${url.replace(BASE, '')}`)
      }
    }
    page.on('response', onResponse)
    const navProblems = []
    const unnamedIcons = []
    const rawStatusBadges = []
    for (const [slug, label] of NAV_PAGES) {
      const apiBefore = badRequests.length
      const errorsBeforePage = pageErrors.length
      await page.goto(`${BASE}/project/${pid}/${slug}`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(400)
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ').trim()
      // 侧栏里这一项要点得到，并且有当前项的标记
      const link = page.locator('a').filter({ hasText: label }).first()
      const linkVisible = await link.isVisible().catch(() => false)
      const linkActive = linkVisible
        ? await link.evaluate((el) => {
            const cls = String(el.className || '')
            return cls.includes('bg-') || el.getAttribute('aria-current') !== null
          })
        : false
      const apiErrs = badRequests.slice(apiBefore)
      const pageErrs = pageErrors.slice(errorsBeforePage)
      // 图标按钮（无文字）必须同时有 aria-label 和 title，缺一个都不算说清
      const iconButtons = await page.evaluate(() => {
        const out = []
        for (const button of document.querySelectorAll('button')) {
          if ((button.innerText || '').trim().length > 0) continue
          if (!button.querySelector('svg')) continue
          out.push({
            aria: button.getAttribute('aria-label') || '',
            title: button.getAttribute('title') || '',
            cls: String(button.className || '').slice(0, 40),
          })
        }
        return out
      })
      for (const button of iconButtons) {
        if (!button.aria || !button.title) {
          unnamedIcons.push(`${slug}: label=${button.aria || '∅'} title=${button.title || '∅'} .${button.cls}`)
        }
      }
      // 状态徽标必须「图标 + 中文词」两样都在：颜色不是唯一载体，也不许把英文枚举印出来
      const badges = await page.evaluate(() =>
        [...document.querySelectorAll('span[data-tone]')].map((el) => ({
          text: (el.textContent || '').trim(),
          icon: Boolean(el.querySelector('svg')),
        })),
      )
      for (const badge of badges) {
        if (!badge.icon || /^[a-z][a-z0-9_]*$/i.test(badge.text)) {
          rawStatusBadges.push(`${slug}: "${badge.text}" icon=${badge.icon}`)
        }
      }
      const problem = []
      if (apiErrs.length) problem.push(`api=${apiErrs.join(',')}`)
      if (pageErrs.length) problem.push(`errors=${pageErrs.join(' | ')}`)
      if (overflow > 1) problem.push(`overflow=${overflow}px`)
      if (!linkVisible) problem.push('nav-link-missing')
      if (!linkActive) problem.push('nav-link-not-active')
      if (text.length < 20) problem.push(`blank=${text.slice(0, 40)}`)
      record(`nav_${slug}`, problem.length === 0, problem.join(' ; ') || `${text.length} chars`)
      if (problem.length) navProblems.push(`${slug}: ${problem.join(' ; ')}`)
    }
    page.off('response', onResponse)
    assert(
      'every_nav_page_clean',
      navProblems.length === 0,
      navProblems.join(' || ') || `${NAV_PAGES.length} pages clean, no failed API calls, no overflow`,
    )
    assert(
      'icon_only_buttons_named',
      unnamedIcons.length === 0,
      [...new Set(unnamedIcons)].join(' | ') || 'every icon-only button carries aria-label and title',
    )
    assert(
      'status_badges_encoded',
      rawStatusBadges.length === 0,
      [...new Set(rawStatusBadges)].join(' | ') || 'every status badge has an icon and a Chinese label',
    )

    // 流水线的页头得一句话说清它和「测试计划」「运行记录」的边界
    await page.goto(`${BASE}/project/${pid}/pipeline`, { waitUntil: 'networkidle' })
    const pipelineIntro = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
    assert(
      'pipeline_subtitle_explains_scope',
      pipelineIntro.includes('7 步') && pipelineIntro.includes('测试计划') && pipelineIntro.includes('运行记录'),
      pipelineIntro.slice(0, 140),
    )

    // 执行页：语义表格（table/th[scope]/aria-sort）与状态播报区
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    const tableInfo = await page.evaluate(() => {
      const headers = [...document.querySelectorAll('table th[scope="col"]')]
      return {
        tables: document.querySelectorAll('table').length,
        headers: headers.length,
        ariaSort: headers.filter((th) => th.hasAttribute('aria-sort')).map((th) => th.getAttribute('aria-sort')),
        live: document.querySelectorAll('[role="status"][aria-live="polite"]').length,
      }
    })
    assert(
      'semantic_table_executions',
      tableInfo.tables >= 1 && tableInfo.headers >= 6 && tableInfo.ariaSort.length >= 4,
      JSON.stringify(tableInfo),
    )
    assert('live_region_present', tableInfo.live === 1, `live regions: ${tableInfo.live}`)

    // 点表头「脚本」排序：aria-sort 从 none 变 ascending
    const nameHeader = page.locator('th', { hasText: '脚本' }).first()
    await nameHeader.locator('button').click()
    await page.waitForTimeout(200)
    const nameSort = await nameHeader.getAttribute('aria-sort')
    assert('header_click_sorts', nameSort === 'ascending', `aria-sort=${nameSort}`)

    // 点脚本名进详情
    const execRow = page.getByRole('link', { name: 'cmd_case.txt' }).first()
    await execRow.waitFor({ timeout: 10000 })
    await execRow.click()
    await page.waitForURL(/\/executions\/\d+$/, { timeout: 10000 })
    await page.waitForLoadState('networkidle')
    const detailText = (await page.locator('body').innerText()).replace(/\s+/g, ' ').trim()
    assert(
      'execution_detail_opened_from_list',
      /执行|事件|用例/.test(detailText) && detailText.length > 60,
      detailText.slice(0, 140),
    )

    // 详情页「重跑此用例」：生成一条新的执行记录并跳过去
    const beforeId = Number(page.url().split('/').pop())
    const rerunButton = page.getByRole('button', { name: '重跑此用例' }).first()
    await rerunButton.waitFor({ timeout: 10000 })
    await rerunButton.click()
    await page.waitForFunction(
      (previous) => {
        const id = Number(window.location.pathname.split('/').pop())
        return Number.isFinite(id) && id > previous
      },
      beforeId,
      { timeout: 30000 },
    )
    await page.waitForLoadState('networkidle')
    const afterId = Number(page.url().split('/').pop())
    assert('rerun_from_detail', afterId > beforeId, `#${beforeId} -> #${afterId}`)

    // ---- 执行详情：头部件说人话、技术词收进折叠区、步骤徽标说中文、无失败给正向收尾 ----
    const detailFacts = await page.evaluate(() => {
      const text = document.body.innerText
      const details = document.querySelector('details')
      return {
        caseNamed: text.includes('所属用例 命令退出码为 0 时通过'),
        caseTitle: document.querySelector('header a[title^="用例编号"]')?.getAttribute('title') || '',
        hasDetails: Boolean(details),
        detailsOpen: details ? details.open : null,
        summary: (details?.querySelector('summary')?.textContent || '').trim(),
        mainHasReplay: text.includes('replay 命中'),
        stepBadges: [...document.querySelectorAll('section span[data-tone]')].map((el) =>
          (el.textContent || '').trim(),
        ),
      }
    })
    assert(
      'execution_detail_names_case',
      detailFacts.caseNamed && /^用例编号 case_/.test(detailFacts.caseTitle),
      `named=${detailFacts.caseNamed} title=${detailFacts.caseTitle}`,
    )
    assert(
      'execution_detail_tech_details_folded',
      detailFacts.hasDetails &&
        detailFacts.detailsOpen === false &&
        detailFacts.summary === '技术详情' &&
        !detailFacts.mainHasReplay,
      JSON.stringify({ ...detailFacts, stepBadges: undefined }),
    )
    await page.locator('details summary').click()
    const expandedTech = await page.evaluate(() => {
      const details = document.querySelector('details')
      return {
        open: details ? details.open : false,
        text: (details?.innerText || '').replace(/\s+/g, ' '),
      }
    })
    assert(
      'execution_detail_tech_details_explains',
      expandedTech.open &&
        expandedTech.text.includes('执行器') &&
        expandedTech.text.includes('replay 命中') &&
        expandedTech.text.includes('模型调用') &&
        expandedTech.text.includes('恒为 0'),
      expandedTech.text.slice(0, 200),
    )
    assert(
      'execution_detail_step_badges_chinese',
      detailFacts.stepBadges.length > 0 &&
        detailFacts.stepBadges.every((label) => /^(通过|失败|跳过|执行中|运行中|已取消|无法执行)$/.test(label)),
      JSON.stringify(detailFacts.stepBadges),
    )
    const rerunRow = await call('GET', `/api/projects/${pid}/executions/${afterId}`)
    const rerunStatus = String(rerunRow.payload.execution?.status ?? '')
    const pageFacts = () =>
      page.evaluate(() => {
        const text = document.body.innerText
        return {
          positive: text.includes('本次执行没有失败项'),
          failureBanner: text.includes('失败原因'),
          unavailableBanner: text.includes('未能执行的原因'),
          badge: [...document.querySelectorAll('header span[data-tone]')].map((el) => (el.textContent || '').trim()),
          actions: [...document.querySelectorAll('a,button')]
            .map((el) => (el.textContent || '').trim())
            .filter((label) => ['重跑此用例', '打开用例列表'].includes(label)),
        }
      })
    const rerunFacts = await pageFacts()
    // 只有「已完成」才允许说「本次执行没有失败项」；重跑可能落在无法执行 / 失败上
    // （前面步骤把 exec 适配器切到了不可达的 mcp 目标），那时不能写这句。
    assert(
      'execution_detail_positive_only_when_passed',
      rerunStatus === '已完成' ? rerunFacts.positive : !rerunFacts.positive,
      `status=${rerunStatus} ${JSON.stringify(rerunFacts)}`,
    )
    const allExecs = await call('GET', `/api/projects/${pid}/executions`)
    const executionsList = allExecs.payload.executions ?? []
    // 找一个真正通过的执行：正向收尾 + 两个下一步按钮，且没有红色「失败原因」
    const passedRow = executionsList.find((e) => e.status === '已完成' && Number(e.passed ?? 0) > 0)
    assert('execution_passed_fixture_exists', Boolean(passedRow), JSON.stringify(executionsList.map((e) => [e.id, e.status])))
    if (passedRow) {
      await page.goto(`${BASE}/project/${pid}/executions/${passedRow.id}`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(400)
      const passedFacts = await pageFacts()
      assert(
        'execution_detail_positive_closing',
        passedFacts.positive &&
          passedFacts.actions.includes('重跑此用例') &&
          passedFacts.actions.includes('打开用例列表') &&
          !passedFacts.failureBanner,
        `#${passedRow.id} ${JSON.stringify(passedFacts)}`,
      )
    }
    // 「无法执行」的执行：说清没能执行的原因，不出现「没有失败项」的正向收尾
    const unavailableRow = executionsList.find((e) => e.status === '无法执行')
    if (unavailableRow) {
      await page.goto(`${BASE}/project/${pid}/executions/${unavailableRow.id}`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(400)
      const unavailableFacts = await pageFacts()
      assert(
        'execution_detail_unavailable_explained',
        unavailableFacts.badge.includes('无法执行') &&
          unavailableFacts.unavailableBanner &&
          !unavailableFacts.positive,
        `#${unavailableRow.id} ${JSON.stringify(unavailableFacts)}`,
      )
    }

    // 「f 跳到下一个失败步骤」：夹具二那条执行有两个失败步骤，按三次 f 应该
    // 依次落 1/2 → 2/2 → 回到 1/2（环形），焦点落在失败步骤的头上，读屏有播报。
    await page.goto(`${BASE}/project/${pid}/executions/${failExecId}`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: '执行步骤' }).first().waitFor({ timeout: 15000 })
    const failStepCount = await page.locator('[data-failed="true"]').count()
    const focusAfterF = async () => {
      await page.keyboard.press('f')
      await page.waitForTimeout(150)
      return page.evaluate(() => ({
        focusedStep: document.activeElement?.closest('[data-step-id]')?.getAttribute('data-step-id') || '',
        focusedFailed: Boolean(document.activeElement?.closest('[data-failed="true"]')),
        live: document.querySelector('[role="status"]')?.textContent?.trim() || '',
        hint: document.body.innerText.includes('跳下一个失败'),
      }))
    }
    const first = await focusAfterF()
    const second = await focusAfterF()
    const third = await focusAfterF()
    assert(
      'execution_detail_f_cycles_failures',
      failStepCount === 2 &&
        first.focusedFailed &&
        first.live.includes('1/2') &&
        second.focusedFailed &&
        second.live.includes('2/2') &&
        second.focusedStep !== first.focusedStep &&
        third.focusedStep === first.focusedStep &&
        first.hint,
      JSON.stringify({ failStepCount, first, second, third }),
    )

    // 脚本页点一行进编辑器
    await page.goto(`${BASE}/project/${pid}/scripts`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '编辑' }).first().click()
    await page.waitForURL(/\/scripts\/[^/]+\/edit$/, { timeout: 15000 })
    await page.getByRole('button', { name: '保存台架' }).waitFor({ timeout: 30000 })
    assert('script_editor_opened_from_list', true, page.url().replace(BASE, ''))

    // ---- B：应用内确认对话框、轻提示、筛选进 URL ----
    const throwaway = await call('POST', `/api/projects/${pid}/cases`, {
      name: '待删用例',
      steps: '1. 无',
      expected: '无',
    })
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    await page.locator('tr', { hasText: '待删用例' }).first().waitFor({ timeout: 10000 })
    await page.locator('tr', { hasText: '待删用例' }).first().getByRole('button', { name: '删除' }).click()
    const confirmBox = page.getByRole('dialog')
    await confirmBox.waitFor({ timeout: 5000 })
    const confirmText = (await confirmBox.innerText()).replace(/\s+/g, ' ')
    assert(
      'confirm_dialog_names_the_case',
      confirmText.includes('待删用例') && confirmText.includes('删除这条用例'),
      confirmText.slice(0, 120),
    )
    // Esc 取消：对话框关闭、用例还在
    await page.keyboard.press('Escape')
    await confirmBox.waitFor({ state: 'detached', timeout: 5000 })
    const stillThere = await fetch(`${BASE}/api/projects/${pid}/cases/${throwaway.payload.id}`)
    assert('confirm_dialog_escape_cancels', stillThere.ok, `HTTP ${stillThere.status}`)
    // 再点一次并确认：用例真的删掉，右下角出现轻提示
    await page.locator('tr', { hasText: '待删用例' }).first().getByRole('button', { name: '删除' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '删除这条用例' }).click()
    await page.getByText('已删除 1 条用例').last().waitFor({ timeout: 10000 })
    const gone = await fetch(`${BASE}/api/projects/${pid}/cases/${throwaway.payload.id}`)
    assert('confirm_dialog_deletes_and_toasts', gone.status >= 400, `HTTP ${gone.status}`)

    // 筛选进 URL：优先级=中，刷新后仍生效
    await page.getByRole('button', { name: '筛选' }).click()
    // 按标签定位，别用 select 的下标：工具栏上加了「失败重试」下拉后下标整体后移过。
    const prioritySelect = page.locator('label').filter({ hasText: '优先级' }).locator('select')
    await prioritySelect.selectOption('中')
    await page.getByRole('button', { name: '应用筛选' }).click()
    await page.waitForTimeout(500)
    assert('filter_written_to_url', decodeURIComponent(page.url()).includes('priority=中'), page.url())
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '筛选' }).click()
    const restoredPriority = await prioritySelect.inputValue()
    assert('filter_restored_after_reload', restoredPriority === '中', `priority = ${restoredPriority}`)

    // ---- 统计条就是筛选（真断言 / 骨架 / 无脚本 三档），并可取消 ----
    // 补一条没有脚本的用例：否则只剩一条骨架用例，三档计数无从筛（0/2 或 1/1）
    await call('POST', `/api/projects/${pid}/cases`, {
      name: '无脚本用例',
      steps: '1. 待补',
      expected: '待补',
    })
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    const stateButtons = {
      asserted: page.getByRole('button', { name: /^真断言 \d+$/ }),
      skeleton: page.getByRole('button', { name: /^骨架 \d+$/ }),
      none: page.getByRole('button', { name: /^无脚本 \d+$/ }),
    }
    const stateCounts = {}
    for (const [key, button] of Object.entries(stateButtons)) {
      stateCounts[key] = Number(((await button.innerText()).match(/\d+/) || ['0'])[0])
    }
    const totalRows = await page.locator('tbody tr').count()
    // 挑一档「点下去真能筛掉东西」的：数量介于 0 与总数之间
    const pickKey = ['skeleton', 'none', 'asserted'].find(
      (key) => stateCounts[key] > 0 && stateCounts[key] < totalRows,
    ) || 'none'
    const pickLabel = { asserted: '真断言', skeleton: '骨架', none: '无脚本' }[pickKey]
    await stateButtons[pickKey].click()
    await page.waitForTimeout(400)
    const filteredRows = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('tbody tr')]
      // 只数这三档按钮（页面里还有主题切换等别的 aria-pressed 控件）
      const stateLabels = ['真断言', '骨架', '无脚本']
      return {
        rows: rows.length,
        texts: rows.map((row) => (row.textContent || '').replace(/\s+/g, ' ')),
        pressed: [...document.querySelectorAll('button[aria-pressed="true"]')]
          .map((b) => (b.textContent || '').trim())
          .filter((label) => stateLabels.some((stateLabel) => label.startsWith(stateLabel))),
      }
    })
    assert(
      'cases_state_filter_applies',
      filteredRows.rows === stateCounts[pickKey] &&
        filteredRows.texts.every((text) => text.includes(pickLabel)) &&
        filteredRows.pressed.length === 1 &&
        filteredRows.pressed[0].includes(pickLabel),
      `${pickKey}: rows=${filteredRows.rows}/${totalRows} counts=${JSON.stringify(stateCounts)} pressed=${JSON.stringify(filteredRows.pressed)}`,
    )
    assert('cases_state_filter_in_url', page.url().includes(`script=${pickKey}`), page.url())
    await page.reload({ waitUntil: 'networkidle' })
    const stateAfterReload = await page.evaluate(() => ({
      rows: document.querySelectorAll('tbody tr').length,
      pressed: [...document.querySelectorAll('button[aria-pressed="true"]')]
        .map((b) => (b.textContent || '').trim())
        .filter((label) => /^(真断言|骨架|无脚本)/.test(label)).length,
    }))
    assert(
      'cases_state_filter_restored',
      stateAfterReload.rows === stateCounts[pickKey] && stateAfterReload.pressed === 1,
      JSON.stringify(stateAfterReload),
    )
    await stateButtons[pickKey].click()
    await page.waitForTimeout(400)
    const stateCleared = await page.evaluate(() => ({
      rows: document.querySelectorAll('tbody tr').length,
      pressed: [...document.querySelectorAll('button[aria-pressed="true"]')]
        .map((b) => (b.textContent || '').trim())
        .filter((label) => /^(真断言|骨架|无脚本)/.test(label)).length,
    }))
    assert(
      'cases_state_filter_toggles_off',
      stateCleared.rows === totalRows && stateCleared.pressed === 0 && !page.url().includes('script='),
      `${JSON.stringify(stateCleared)} url=${page.url()}`,
    )

    // 行首 3px 色条有图例，且真的画在首列上（tone 与断言状态同源）
    const toneInfo = await page.evaluate(() => ({
      legend: document.body.innerText.includes('行首色条＝断言状态'),
      rows: [...document.querySelectorAll('tbody tr.state-row')].slice(0, 5).map((row) => ({
        tone: row.getAttribute('data-tone'),
        bar: getComputedStyle(row.querySelector('td')).boxShadow,
      })),
    }))
    assert(
      'cases_row_tone_bar',
      toneInfo.legend && toneInfo.rows.length > 0 && toneInfo.rows.every((row) => row.bar.includes('inset')),
      JSON.stringify(toneInfo.rows.slice(0, 2)) + ` legend=${toneInfo.legend}`,
    )

    // 措辞统一：详情抽屉里跑用例的按钮也叫「运行」，不再出现「执行」
    await page.locator('tbody tr').first().getByRole('button', { name: '详情' }).click()
    await page.waitForTimeout(300)
    const drawerWording = await page.evaluate(() => {
      const labels = [...document.querySelectorAll('button')].map((b) => (b.textContent || '').trim())
      return { run: labels.includes('运行'), exec: labels.filter((label) => /^执行/.test(label)) }
    })
    assert(
      'cases_detail_says_run',
      drawerWording.run && drawerWording.exec.length === 0,
      JSON.stringify(drawerWording),
    )
    await page.getByRole('button', { name: '关闭' }).first().click()
    await page.waitForTimeout(200)

    // ---- C：状态徽标带图标（不靠颜色）、禁用的按钮都说得清原因 ----
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    const badgeInfo = await page.evaluate(() => {
      const badges = [...document.querySelectorAll('span[data-tone]')]
      return { count: badges.length, withIcon: badges.filter((b) => b.querySelector('svg')).length }
    })
    assert('badges_carry_icons', badgeInfo.count > 0 && badgeInfo.withIcon === badgeInfo.count, JSON.stringify(badgeInfo))

    await page.goto(`${BASE}/project/${pid}/pipeline`, { waitUntil: 'networkidle' })
    const disabledInfo = await page.evaluate(() => {
      const disabled = [...document.querySelectorAll('button:disabled')]
      return {
        total: disabled.length,
        titled: disabled.filter((b) => b.getAttribute('title')).length,
      }
    })
    assert(
      'disabled_buttons_say_why',
      disabledInfo.total > 0 && disabledInfo.titled === disabledInfo.total,
      JSON.stringify(disabledInfo),
    )

    // #7 second half: on the pipeline the reason must be readable, not only a title.
    // A fresh project blocks every step, so each card with a greyed 执行 button has
    // to show the sentence that says what is missing.
    await page.goto(`${BASE}/project/${pid}/pipeline`, { waitUntil: 'networkidle' })
    const blockedCards = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('ol > li')]
      const blocked = cards.filter((card) => card.querySelector('button:disabled'))
      return {
        blocked: blocked.length,
        explained: blocked.filter((card) => /还不能执行：\S/.test(card.innerText)).length,
        sample: blocked[0]?.innerText.replace(/\s+/g, ' ').slice(0, 90) || '',
      }
    })
    assert(
      'pipeline_blocked_steps_show_reason',
      blockedCards.blocked > 0 && blockedCards.blocked === blockedCards.explained,
      JSON.stringify(blockedCards),
    )

    // ---- D：Ctrl/⌘+K 命令面板、? 快捷键表、g 序列跳转 ----
    // Chromium 会把 Ctrl+K 当成自己的「搜索栏」快捷键吃掉，这里直接派发事件；
    // 桌面端（Electron）里按键会正常到达页面。
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    })
    const palette = page.getByRole('dialog', { name: '跳转到页面' })
    await palette.waitFor({ timeout: 5000 })
    await palette.locator('input').fill('步骤')
    await page.waitForTimeout(150)
    await page.keyboard.press('Enter')
    await page.waitForURL(/\/stages$/, { timeout: 5000 })
    assert('command_palette_jumps', page.url().endsWith('/stages'), page.url())

    await page.keyboard.press('Shift+?')
    const helpBox = page.getByRole('dialog').filter({ hasText: '快捷键' })
    await helpBox.waitFor({ timeout: 5000 })
    assert('shortcut_help_opens', (await helpBox.innerText()).includes('Ctrl'), 'help dialog shown')
    await page.keyboard.press('Escape')
    await helpBox.waitFor({ state: 'detached', timeout: 5000 })

    await page.keyboard.press('g')
    await page.keyboard.press('c')
    await page.waitForURL(/\/cases$/, { timeout: 5000 })
    assert('g_sequence_navigates', page.url().endsWith('/cases'), page.url())

    // ---- 显示选项（列显隐 / 行距）、三档字号、脚本与审批的批量条 ----
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '显示' }).click()
    const displayPanel = page.getByRole('dialog', { name: '列表显示选项' })
    await displayPanel.waitFor({ timeout: 5000 })
    await displayPanel.getByLabel('跳过').uncheck()
    const skippedHeaders = await page.locator('th', { hasText: '跳过' }).count()
    assert('hide_column_removes_it', skippedHeaders === 0, `th 跳过 = ${skippedHeaders}`)

    await page.reload({ waitUntil: 'networkidle' })
    const skippedAfterReload = await page.locator('th', { hasText: '跳过' }).count()
    await page.getByRole('button', { name: '显示' }).click()
    const stillUnchecked = await page.getByRole('dialog', { name: '列表显示选项' }).getByLabel('跳过').isChecked()
    assert(
      'column_pref_persists',
      skippedAfterReload === 0 && !stillUnchecked,
      `hidden=${skippedAfterReload === 0}, checked=${stillUnchecked}`,
    )
    await page.getByRole('dialog', { name: '列表显示选项' }).getByLabel('跳过').check()
    await page.getByRole('dialog', { name: '列表显示选项' }).getByRole('radio', { name: '紧凑' }).click()
    const compactNow = await page.locator('tbody td').first().evaluate((el) => getComputedStyle(el).paddingTop)
    await page.keyboard.press('Escape')
    await page.reload({ waitUntil: 'networkidle' })
    const compactReloaded = await page.locator('tbody td').first().evaluate((el) => getComputedStyle(el).paddingTop)
    assert('density_pref_persists', compactNow === '4px' && compactReloaded === '4px', `${compactNow} / ${compactReloaded}`)
    // 恢复舒适行距，别让后面的截图变紧凑
    await page.getByRole('button', { name: '显示' }).click()
    await page.getByRole('dialog', { name: '列表显示选项' }).getByRole('radio', { name: '舒适' }).click()
    await page.keyboard.press('Escape')

    // 字号：表格正文 13px、表头次要信息 12px，都来自 style.css 的三档语义字号
    const typeScale = await page.evaluate(() => {
      const cell = document.querySelector('tbody td')
      const head = document.querySelector('table th')
      return {
        cell: cell ? getComputedStyle(cell).fontSize : '',
        head: head ? getComputedStyle(head).fontSize : '',
      }
    })
    assert('type_scale_three_steps', typeScale.cell === '13px' && typeScale.head === '12px', JSON.stringify(typeScale))

    // ---- 执行列表行内「重跑」：不点进详情也能重跑，新记录在列表里闪一下 ----
    const beforeRowList = ((await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []).map((e) =>
      Number(e.id),
    )
    const topBefore = beforeRowList.length ? Math.max(...beforeRowList) : 0
    const rowRerunBtn = page.getByRole('button', { name: '重跑', exact: true }).first()
    await rowRerunBtn.waitFor({ timeout: 10000 })
    const rowRerunTitle = (await rowRerunBtn.getAttribute('title')) || ''
    await rowRerunBtn.click()
    await page.waitForFunction(
      (previous) => {
        // 执行号从行内链接读：表格第一列是勾选框，不是执行号（列顺序变过两次）。
        const ids = [...document.querySelectorAll('tbody tr a[href*="/executions/"]')].map((link) =>
          Number(String(link.getAttribute('href') || '').split('/').pop()),
        )
        return ids.some((id) => Number.isFinite(id) && id > previous)
      },
      topBefore,
      { timeout: 45000 },
    )
    const freshFacts = await page.evaluate(() => {
      const fresh = [...document.querySelectorAll('tbody tr[data-fresh="true"]')]
      return {
        freshRows: fresh.length,
        toast: [...document.querySelectorAll('[role="status"]')].map((el) => (el.textContent || '').trim()),
      }
    })
    assert(
      'executions_row_rerun',
      freshFacts.freshRows === 1 && freshFacts.toast.some((text) => text.includes('已重跑用例')),
      `title="${rowRerunTitle}" ${JSON.stringify(freshFacts)}`,
    )

    // 执行页批量条：勾一行 → 批量重跑 → 真的有新执行 + 汇总提示 + 选择清空
    const allBeforeBatch = (await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []
    const beforeBatch = Math.max(...allBeforeBatch.map((e) => Number(e.id)))
    const execBox = page.locator('input[aria-label^="选择执行 #"]').first()
    await execBox.waitFor({ timeout: 10000 })
    await execBox.check()
    await page.getByText(/已选 1 个/).waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '批量重跑', exact: true }).click()
    await page
      .waitForFunction(
        () =>
          [...document.querySelectorAll('[role="status"]')].some((el) =>
            (el.textContent || '').includes('已重跑 1 次执行'),
          ),
        undefined,
        { timeout: 30000 },
      )
      .catch(() => '')
    const batchFacts = await page.evaluate(() => ({
      live: [...document.querySelectorAll('[role="status"]')].map((el) => (el.textContent || '').trim()),
      batchButton: [...document.querySelectorAll('button')].some(
        (b) => (b.textContent || '').trim() === '批量重跑',
      ),
    }))
    const afterBatch = (await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []
    const batchCreated = afterBatch.map((e) => Number(e.id)).filter((id) => id > beforeBatch)
    assert(
      'executions_batch_rerun',
      batchCreated.length >= 1 &&
        !batchFacts.batchButton &&
        batchFacts.live.some((text) => text.includes('已重跑 1 次执行')),
      JSON.stringify({ beforeBatch, batchCreated, ...batchFacts }),
    )

    // 脚本页批量条：勾一个 → 批量校验 → 汇总提示 → 清空
    await page.goto(`${BASE}/project/${pid}/scripts`, { waitUntil: 'networkidle' })
    const scriptBox = page.locator('input[aria-label^="选择脚本"]').first()
    await scriptBox.waitFor({ timeout: 10000 })
    await scriptBox.check()
    await page.getByText(/已选 \d+ 个/).waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '批量校验' }).click()
    const checkSummary = page.getByText(/静态检查|个脚本有检查问题/).first()
    await checkSummary.waitFor({ timeout: 15000 })
    assert('scripts_batch_bar_check', true, (await checkSummary.innerText()).trim())
    await page.getByRole('button', { name: '清空选择' }).click()
    const scriptBarGone = await page.getByRole('button', { name: '批量校验' }).count()
    assert('scripts_batch_bar_clears', scriptBarGone === 0, `批量校验 buttons = ${scriptBarGone}`)

    // 审批页批量条：造两个待确认卡点 → 全选 → 批量通过（先确认框）→ 待办清零
    const parsed = await call('POST', `/api/projects/${pid}/workflow/prd-parse`, {
      text: 'BMS 电池管理系统：温度高于 45 度时 3 秒内断开充电继电器。',
      module: 'BMS',
    })
    const approvalRun = parsed.payload?.data?.run_id
    assert('approval_fixture_run_created', Boolean(approvalRun), `run_id=${approvalRun}`)
    for (const prompt of ['是否生成脚本？', '是否归档报告？']) {
      await call('POST', `/api/projects/${pid}/workflow/runs/${approvalRun}/pending`, {
        prompt,
        options: ['approve', 'reject'],
      })
    }
    await page.goto(`${BASE}/project/${pid}/approvals`, { waitUntil: 'networkidle' })
    const approvalBoxes = page.locator('input[aria-label^="选择待审批"]')
    await approvalBoxes.first().waitFor({ timeout: 10000 })
    const approvalCount = await approvalBoxes.count()
    for (let index = 0; index < approvalCount; index += 1) await approvalBoxes.nth(index).check()
    await page.getByRole('button', { name: '批量通过' }).click()
    const batchDialog = page.getByRole('dialog')
    await batchDialog.waitFor({ timeout: 5000 })
    const batchText = (await batchDialog.innerText()).replace(/\s+/g, ' ')
    assert(
      'approvals_batch_asks_first',
      batchText.includes(`通过 ${approvalCount} 个卡点`),
      batchText.slice(0, 90),
    )
    await batchDialog.getByRole('button', { name: `通过 ${approvalCount} 个` }).click()
    await page.getByText(`已记录：${approvalCount} 条通过`).last().waitFor({ timeout: 15000 })
    const pendingAfter = await call('GET', `/api/projects/${pid}/workflow/pending?limit=200`)
    const stillOpen = (pendingAfter.payload?.data?.decisions || []).filter((item) => item.run_id === approvalRun).length
    assert('approvals_batch_applied', stillOpen === 0, `remaining for ${approvalRun}: ${stillOpen}`)

    // ---- 这一轮：缺陷/运行筛选进 URL、脚本/缺陷改语义表、阶段页禁用原因 ----
    await page.goto(`${BASE}/project/${pid}/bugs`, { waitUntil: 'networkidle' })
    const defectTable = await page.evaluate(() => ({
      tables: document.querySelectorAll('table').length,
      headers: document.querySelectorAll('table thead th').length,
      caption: document.querySelector('table caption')?.textContent || '',
    }))
    assert(
      'defects_use_semantic_table',
      defectTable.tables >= 1 && defectTable.headers >= 5 && defectTable.caption.includes('缺陷'),
      JSON.stringify(defectTable),
    )
    await page.getByRole('button', { name: '待修', exact: true }).click()
    await page.waitForTimeout(400)
    assert('defects_filter_in_url', page.url().includes('status=open'), page.url())
    await page.reload({ waitUntil: 'networkidle' })
    const defectPicked = await page.getByRole('button', { name: '待修', exact: true }).getAttribute('class')
    assert('defects_filter_restored', Boolean(defectPicked && defectPicked.includes('bg-surface-3')), defectPicked || '')

    await page.goto(`${BASE}/project/${pid}/runs`, { waitUntil: 'networkidle' })

    // 运行记录批量条：勾一条 → 批量动作 → 有汇总播报 → 选择清空
    const runBox = page.locator('input[aria-label^="选择运行 "]').first()
    await runBox.waitFor({ timeout: 10000 })
    await runBox.check()
    await page.getByText(/已选 1 个/).waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '批量执行用例', exact: true }).click()
    await page
      .waitForFunction(
        () =>
          [...document.querySelectorAll('[role="status"]')].some((el) =>
            (el.textContent || '').includes('个运行'),
          ),
        undefined,
        { timeout: 20000 },
      )
      .catch(() => '')
    const runsBatch = await page.evaluate(() => ({
      live: [...document.querySelectorAll('[role="status"]')].map((el) => (el.textContent || '').trim()),
      bar: [...document.querySelectorAll('button')].some(
        (b) => (b.textContent || '').trim() === '批量执行用例',
      ),
    }))
    assert(
      'runs_batch_action_reports_outcome',
      !runsBatch.bar && runsBatch.live.some((text) => text.includes('个运行')),
      JSON.stringify(runsBatch),
    )

    await page.getByRole('button', { name: '已完成', exact: true }).click()
    await page.waitForTimeout(400)
    assert('runs_filter_in_url', page.url().includes('status=done'), page.url())
    await page.reload({ waitUntil: 'networkidle' })
    const runsPressed = await page
      .getByRole('button', { name: '已完成', exact: true })
      .getAttribute('aria-pressed')
    assert('runs_filter_restored', runsPressed === 'true', `aria-pressed=${runsPressed}`)

    await page.goto(`${BASE}/project/${pid}/scripts`, { waitUntil: 'networkidle' })
    const scriptTable = await page.evaluate(() => ({
      headers: document.querySelectorAll('table thead th').length,
      caption: document.querySelector('table caption')?.textContent || '',
    }))
    assert(
      'scripts_use_semantic_table',
      scriptTable.headers >= 5 && scriptTable.caption.includes('脚本'),
      JSON.stringify(scriptTable),
    )

    // 阶段页（提示词编辑块）里被禁用的按钮也要说得清原因：先展开一个提示词块，
    // 不然「恢复内置」这类禁用按钮根本不在 DOM 里，断言会变成空跑。
    await page.goto(`${BASE}/project/${pid}/stages`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '查看/编辑', exact: true }).first().click()
    await page.locator('textarea').first().waitFor({ timeout: 8000 })
    const stageDisabled = await page.evaluate(() => {
      const disabled = [...document.querySelectorAll('button:disabled')]
      return {
        total: disabled.length,
        missing: disabled.filter((b) => !b.getAttribute('title')).length,
      }
    })
    assert('stages_disabled_buttons_say_why', stageDisabled.missing === 0, JSON.stringify(stageDisabled))

    await page.goto(`${BASE}/project/${pid}/stages`, { waitUntil: 'networkidle' })
    await page.screenshot({ path: join(OUT, 'stages-page.png'), fullPage: true })
    record('stages_screenshot', existsSync(join(OUT, 'stages-page.png')), join(OUT, 'stages-page.png'))

    const junitRes = await fetch(`${BASE}/api/projects/${pid}/executions/${row.id}/junit`)
    const junit = await junitRes.text()
    assert('junit_served', junitRes.ok && junit.includes('tests="1"'), junit.slice(0, 90).replace(/\n/g, ' '))

    // ---- 重试账本可见：同一条失败用例跑 max_attempts=2，两条执行分别记 attempt 1/2 ----
    // 之前列表里这两行长得一模一样，看的人不知道哪条是重试出来的。
    // 前面的步骤接入检查把 exec 适配器指到了不可达的 MCP 目标，这里先拨回内置
    // （否则重试循环第一次拿到「无法执行」就停，凑不出第 2 次尝试）。
    await call('PUT', `/api/projects/${pid}/workflow/stages/exec/adapter`, { kind: 'builtin' })
    const retryCase = await call('POST', `/api/projects/${pid}/cases`, {
      name: '重试预算走查',
      steps: '1. 跑一个必然失败的脚本',
      expected: '退出码非 0',
    })
    const retryCaseId = retryCase.payload.id
    const retryScript = await call('POST', `/api/projects/${pid}/scripts`, {
      name: 'retry_fail.txt',
      case_id: retryCaseId,
      language: 'command',
      content: 'exit 3',
    })
    const retryScriptId = retryScript.payload.id
    const retried = await call('POST', `/api/projects/${pid}/scripts/${retryScriptId}/run?max_attempts=2`)
    const retriedIds = (retried.payload.attempts ?? []).map((item) => Number(item.execution_id))
    const lastRetriedId = retriedIds.at(-1) ?? 0
    const listedAfterRetry = (await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []
    const attemptsOnWire = retriedIds.map((id) =>
      Number(listedAfterRetry.find((row) => Number(row.id) === id)?.attempt ?? 0),
    )
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    const retryRow = page
      .locator('tbody tr')
      .filter({ has: page.locator(`a[href$="/executions/${lastRetriedId}"]`) })
      .first()
    const retryRowText = (await retryRow.innerText().catch(() => '')).replace(/\s+/g, ' ')
    await page.goto(`${BASE}/project/${pid}/executions/${lastRetriedId}`, { waitUntil: 'networkidle' })
    const retryDetailText = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
    assert(
      'execution_attempt_visible',
      attemptsOnWire.join(',') === '1,2' &&
        /第 2 次/.test(retryRowText) &&
        /第 2 次尝试/.test(retryDetailText),
      JSON.stringify({ attemptsOnWire, row: retryRowText.slice(0, 80), detail: retryDetailText.slice(0, 80) }),
    )

    // 用例页「失败重试」下拉：选 2 次后点运行，失败用例走两次尝试（新执行 attempt=2）
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    const budgetSelect = page.locator('select[aria-label="运行用例的失败重试次数"]')
    await budgetSelect.waitFor({ timeout: 10000 })
    await budgetSelect.selectOption('2')
    const beforeBudgetRun = (await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []
    const maxBeforeBudget = Math.max(...beforeBudgetRun.map((row) => Number(row.id)))
    await page
      .locator('tbody tr')
      .filter({ hasText: '重试预算走查' })
      .first()
      .getByRole('button', { name: '运行', exact: true })
      .click()
    await page
      .waitForFunction(
        () =>
          [...document.querySelectorAll('[role="status"]')].some((el) =>
            (el.textContent || '').includes('第 2 次尝试'),
          ),
        undefined,
        { timeout: 30000 },
      )
      .catch(() => '')
    const budgetFacts = await page.evaluate(() => ({
      live: [...document.querySelectorAll('[role="status"]')].map((el) => (el.textContent || '').trim()),
      stored: window.localStorage.getItem('autotest:case-retry-attempts'),
    }))
    const afterBudgetRun = (await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []
    const budgetIds = afterBudgetRun.map((row) => Number(row.id)).filter((id) => id > maxBeforeBudget)
    const budgetAttempts = budgetIds.map(
      (id) => Number(afterBudgetRun.find((row) => Number(row.id) === id)?.attempt ?? 0),
    )
    assert(
      'cases_retry_budget_applies',
      budgetFacts.stored === '2' &&
        budgetAttempts.includes(2) &&
        budgetFacts.live.some((text) => text.includes('第 2 次尝试')),
      JSON.stringify({ budgetIds, budgetAttempts, ...budgetFacts }),
    )

    // ---- flaky 名单跳真实执行证据：名单只给结论，徽章点开对应的执行 ----
    // 造一条真 flaky：同一条用例先通过一次，再把脚本命令改成失败跑一次。
    const flakyCase = await call('POST', `/api/projects/${pid}/cases`, {
      name: '掉线重连走查',
      steps: '1. 先通过一次，再失败一次',
      expected: '两种结果都见过才算 flaky',
    })
    const flakyCaseId = flakyCase.payload.id
    const flakyScript = await call('POST', `/api/projects/${pid}/scripts`, {
      name: 'flaky_case.txt',
      case_id: flakyCaseId,
      language: 'command',
      content: 'exit 0',
    })
    const flakyScriptId = flakyScript.payload.id
    const flakyGreen = await call('POST', `/api/projects/${pid}/cases/${flakyCaseId}/run`)
    const flakyGreenId = Number(flakyGreen.payload.runs?.[0]?.execution_id ?? 0)
    assert('flaky_seed_passed', flakyGreen.payload.status === 'pass', JSON.stringify(flakyGreen.payload).slice(0, 120))
    // 改脚本内容也走接口（PUT /scripts/:id/content），落盘由产品代码做。
    const flakyEdit = await call('PUT', `/api/projects/${pid}/scripts/${flakyScriptId}/content`, {
      content: 'exit 3',
    })
    const flakyRed = await call('POST', `/api/projects/${pid}/cases/${flakyCaseId}/run`)
    const flakyRedId = Number(flakyRed.payload.runs?.[0]?.execution_id ?? 0)
    assert('flaky_seed_failed', flakyRed.payload.status === 'fail' && flakyRedId > 0, JSON.stringify(flakyRed.payload).slice(0, 120))

    const flakyReport = await call('GET', `/api/projects/${pid}/workflow/flaky`)
    const flakyEntry = (flakyReport.payload.data?.cases ?? []).find((item) => item.case_id === flakyCaseId)
    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    const flakyCard = page.locator('article').filter({ hasText: '掉线重连走查' }).first()
    await flakyCard.waitFor({ timeout: 10000 })
    const flakyLinks = await flakyCard
      .locator('a')
      .evaluateAll((nodes) => nodes.map((a) => ({ text: (a.textContent || '').trim(), href: a.getAttribute('href') || '' })))
    const flakyCardText = (await flakyCard.innerText()).replace(/\s+/g, ' ')
    assert(
      'plans_flaky_evidence_links',
      flakyEntry?.case_title === '掉线重连走查' &&
        /掉线重连走查/.test(flakyCardText) &&
        flakyLinks.some((link) => link.href === `/project/${pid}/executions/${flakyRedId}`) &&
        flakyLinks.some((link) => link.text.startsWith(`最近失败 #${flakyRedId}`)),
      JSON.stringify({
        title: flakyEntry?.case_title,
        links: flakyLinks.map((link) => `${link.text}→${link.href}`).slice(0, 6),
        card: flakyCardText.slice(0, 90),
      }),
    )
    await flakyCard.locator('a').filter({ hasText: '最近失败' }).first().click()
    await page.waitForURL(new RegExp(`/executions/${flakyRedId}$`), { timeout: 15000 }).catch(() => '')
    const flakyLanded = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
    assert(
      'plans_flaky_link_opens_execution',
      page.url().endsWith(`/executions/${flakyRedId}`) && /执行/.test(flakyLanded),
      JSON.stringify({ url: page.url(), head: flakyLanded.slice(0, 90) }),
    )

    // ---- 详情页头部「对比上一次」：执行列表（新→旧）里紧挨着当前这条之后的那次 ----
    const execListRes = await call('GET', `/api/projects/${pid}/executions`)
    const execList = execListRes.payload?.executions ?? []
    const flakyIndex = execList.findIndex((row) => String(row.id) === String(flakyRedId))
    const expectedPrevious = flakyIndex >= 0 ? String(execList[flakyIndex + 1]?.id ?? '') : ''
    await page.locator('[data-compare-previous]').waitFor({ timeout: 15000 })
    const comparePrevLink = page.locator('[data-compare-previous]')
    const comparePrevText = (await comparePrevLink.innerText()).replace(/\s+/g, ' ')
    const comparePrevHref = String((await comparePrevLink.getAttribute('href')) ?? '')
    await comparePrevLink.click()
    await page
      .waitForURL(new RegExp(`/compare\\?a=${expectedPrevious}&b=${flakyRedId}`), { timeout: 15000 })
      .catch(() => '')
    const comparePrevUrl = page.url()
    assert(
      'execution_detail_links_compare_with_previous',
      expectedPrevious !== '' &&
        comparePrevText.includes(`#${expectedPrevious}`) &&
        comparePrevHref.includes(`/compare?a=${expectedPrevious}&b=${flakyRedId}`) &&
        comparePrevUrl.includes(`/compare?a=${expectedPrevious}&b=${flakyRedId}`),
      JSON.stringify({
        flakyRedId,
        expectedPrevious,
        comparePrevText,
        comparePrevHref,
        comparePrevUrl,
      }),
    )

    // ---- 执行列表行内「对比」：与详情页同一份「上一次」口径 ----
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    const prevById = {}
    for (let i = 0; i + 1 < execList.length; i += 1) {
      prevById[String(execList[i].id)] = String(execList[i + 1].id)
    }
    await page.locator('tbody tr').first().waitFor({ timeout: 15000 })
    const listRowsCompare = await page.locator('tbody tr').evaluateAll((rows) =>
      rows.map((tr) => ({
        href: tr.querySelector('a[href*="/executions/"]')?.getAttribute('href') ?? '',
        compare: tr.querySelector('[data-row-compare]')?.getAttribute('href') ?? '',
      })),
    )
    const listCompareProblems = listRowsCompare.filter((item) => {
      const id = item.href.match(/\/executions\/([^/?#]+)/)?.[1] ?? ''
      const expected = prevById[id] ?? ''
      return expected ? !item.compare.includes(`/compare?a=${expected}&b=${id}`) : item.compare !== ''
    })
    const comparableRow = listRowsCompare.find((item) => item.compare !== '')
    assert(
      'executions_list_rows_link_compare_with_previous',
      listRowsCompare.length > 0 && listCompareProblems.length === 0 && Boolean(comparableRow),
      JSON.stringify({
        rows: listRowsCompare.length,
        problems: listCompareProblems.slice(0, 3),
        sample: listRowsCompare.slice(0, 2),
      }),
    )
    if (comparableRow) {
      const compareTarget = comparableRow.compare
      await page.locator('[data-row-compare]').first().click()
      await page.waitForURL(/\/compare\?/, { timeout: 15000 }).catch(() => '')
      assert(
        'executions_list_row_compare_opens_compare_page',
        page.url().includes(compareTarget),
        JSON.stringify({ compareTarget, url: page.url() }),
      )
    }

    // ---- 对比页「新增失败」那一支：绿 → 红 的两次对比，归因卡要说出「新增失败 N 条」 ----
    // 上面（批量对比那对）是 0 新增 / 1 仍然失败，这里用 flaky 用例刚变红的这一对把另一支也走一遍。
    await page.goto(`${BASE}/project/${pid}/compare?a=${flakyGreenId}&b=${flakyRedId}`, {
      waitUntil: 'networkidle',
    })
    await page.locator('[data-compare-table] tbody tr').first().waitFor({ timeout: 15000 })
    const regressedRowTexts = await page.locator('[data-compare-table] tbody tr').allInnerTexts()
    const regressedCount = regressedRowTexts.filter((text) => text.includes('新增失败')).length
    await page.locator('[data-compare-triage]').waitFor({ timeout: 15000 })
    const regressedIntro = (await page.locator('[data-compare-triage]').innerText()).replace(/\s+/g, ' ')
    assert(
      'compare_triage_card_names_the_new_failure',
      regressedCount === 1 &&
        regressedIntro.includes(`后一次 #${flakyRedId} 新增失败 1 条。`),
      JSON.stringify({
        flakyGreenId,
        flakyRedId,
        regressedCount,
        intro: regressedIntro.slice(0, 120),
      }),
    )

    // ---- 失败归因：一条失败的执行要说得清「这是谁的问题」----
    // 上面那条 flaky 失败（#flakyRedId）就是真失败，直接拿它归因：详情页选一项、
    // 写备注、保存 → 接口读回 → 刷新还在 → 列表归因列与筛选跟着变 → 最后撤销。
    await page.goto(`${BASE}/project/${pid}/executions/${flakyRedId}`, { waitUntil: 'networkidle' })
    await page.locator('[data-verdict-card]').waitFor({ timeout: 15000 })
    const verdictCardBefore = (await page.locator('[data-verdict-card]').innerText()).replace(/\s+/g, ' ')
    const verdictRadios = await page
      .locator('[data-verdict-card] input[type="radio"]')
      .evaluateAll((nodes) => nodes.map((el) => el.getAttribute('value')))
    assert(
      'failure_verdict_card_offers_the_four_answers',
      verdictCardBefore.includes('失败归因') &&
        verdictCardBefore.includes('还未归因') &&
        verdictRadios.join(',') === 'product_bug,automation_bug,environment,not_a_defect',
      JSON.stringify({ verdictRadios, card: verdictCardBefore.slice(0, 80) }),
    )
    await page.locator('[data-verdict-card]').getByLabel('产品缺陷').check()
    await page.getByLabel('归因备注').fill('走查：脚本里的断言写反了')
    await page.getByRole('button', { name: '保存归因' }).click()
    // 等卡片自己变成「已归因」再读（保存是异步的；固定 sleep 撑不住机器慢的时候）
    await page
      .waitForFunction(
        () => (document.querySelector('[data-verdict-card]')?.textContent || '').includes('已归因'),
        null,
        { timeout: 10000 },
      )
      .catch(() => '')
    const verdictSaved = await call('GET', `/api/projects/${pid}/executions/${flakyRedId}`)
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('[data-verdict-card]').waitFor({ timeout: 15000 })
    const verdictCardAfter = (await page.locator('[data-verdict-card]').innerText()).replace(/\s+/g, ' ')
    const verdictFacts = await page.evaluate(() => ({
      header: [...document.querySelectorAll('header span[data-tone]')].map((el) => (el.textContent || '').trim()),
      checked: document.querySelector('[data-verdict-card] input[type="radio"]:checked')?.getAttribute('value') || '',
      note: document.querySelector('[data-verdict-card] textarea')?.value || '',
      live: document.querySelector('[role="status"]')?.textContent?.trim() || '',
    }))
    assert(
      'failure_verdict_is_recorded',
      verdictSaved.payload.execution?.verdict?.kind === 'product_bug' &&
        verdictSaved.payload.execution?.verdict?.note === '走查：脚本里的断言写反了' &&
        verdictCardAfter.includes('已归因') &&
        verdictFacts.checked === 'product_bug' &&
        verdictFacts.note === '走查：脚本里的断言写反了' &&
        verdictFacts.header.includes('产品缺陷'),
      JSON.stringify({ saved: verdictSaved.payload.execution?.verdict, verdictFacts, card: verdictCardAfter.slice(0, 80) }),
    )
    // 归因回写：计划页的 flaky 卡片与概览的分布条都要认这条结论
    const flakyAfterTriage = await call('GET', `/api/projects/${pid}/workflow/flaky`)
    const triagedEntry = (flakyAfterTriage.payload.data?.cases ?? []).find(
      (item) => item.case_id === flakyCaseId,
    )
    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    const triagedCard = page.locator('article').filter({ hasText: '掉线重连走查' }).first()
    await triagedCard.waitFor({ timeout: 10000 })
    const triagedCardText = (await triagedCard.innerText()).replace(/\s+/g, ' ')
    assert(
      'plans_flaky_card_shows_the_attribution',
      triagedEntry?.last_failure_verdict === 'product_bug' &&
        triagedEntry?.runs?.some((run) => run.failure_verdict === 'product_bug') &&
        triagedCardText.includes('产品缺陷'),
      JSON.stringify({
        last: triagedEntry?.last_failure_verdict,
        runs: (triagedEntry?.runs ?? []).map((run) => [run.execution_id, run.failure_verdict]),
        card: triagedCardText.slice(0, 120),
      }),
    )
    await page.goto(`${BASE}/project/${pid}/overview`, { waitUntil: 'networkidle' })
    await page.locator('[data-verdict-breakdown]').waitFor({ timeout: 15000 })
    const breakdownFacts = await page.evaluate(() => {
      const strip = document.querySelector('[data-verdict-breakdown]')
      const links = [...(strip?.querySelectorAll('a') ?? [])].map((a) => ({
        text: (a.textContent || '').replace(/\s+/g, ' ').trim(),
        href: a.getAttribute('href') || '',
      }))
      return { text: (strip?.textContent || '').replace(/\s+/g, ' ').trim(), links }
    })
    assert(
      'overview_breaks_failures_down_by_verdict',
      breakdownFacts.text.includes('产品缺陷') &&
        breakdownFacts.links.some((link) => link.href.endsWith(`verdict=product_bug`)) &&
        breakdownFacts.links.some((link) => /产品缺陷\s*[1-9]/.test(link.text)),
      JSON.stringify(breakdownFacts).slice(0, 400),
    )
    // 列表：归因列显示结论，未归因计数与筛选都认这一条
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    await page.locator('tbody tr a').first().waitFor({ timeout: 15000 })
    const verdictRow = page
      .locator('tbody tr')
      .filter({ has: page.locator(`a[href="/project/${pid}/executions/${flakyRedId}"]`) })
      .first()
    const triagedRowText = (await verdictRow.innerText()).replace(/\s+/g, ' ')
    await page.selectOption('select[aria-label="按失败归因筛选"]', 'product_bug')
    await page.waitForTimeout(300)
    const productRows = await page.locator('tbody tr').count()
    const productRowVisible = (await verdictRow.count()) > 0
    await page.selectOption('select[aria-label="按失败归因筛选"]', 'unattributed')
    await page.waitForTimeout(300)
    const triagedUnderUnattributed = (await verdictRow.count()) > 0
    const unattributedUrl = page.url()
    await page.selectOption('select[aria-label="按失败归因筛选"]', '')
    assert(
      'failure_verdict_shows_on_the_list_and_filters',
      triagedRowText.includes('产品缺陷') &&
        productRowVisible &&
        productRows >= 1 &&
        !triagedUnderUnattributed &&
        unattributedUrl.includes('verdict=unattributed'),
      JSON.stringify({ triagedRowText: triagedRowText.slice(0, 110), productRows, productRowVisible, triagedUnderUnattributed, unattributedUrl }),
    )
    // ---- 保存的筛选视图：常看的那个口径起个名字，下次点一下套回来 ----
    await page.goto(`${BASE}/project/${pid}/executions?verdict=unattributed`, {
      waitUntil: 'networkidle',
    })
    await page.locator('[data-saved-views]').waitFor({ timeout: 15000 })
    await page.getByRole('button', { name: '保存当前筛选' }).click()
    await page.getByLabel('视图名称').fill('未归因的失败')
    await page.locator('[data-saved-views]').getByRole('button', { name: '保存', exact: true }).click()
    await page.locator('[data-saved-view="未归因的失败"]').waitFor({ timeout: 10000 })
    // 换回全部：视图不再高亮（当前筛选和视图对不上了）
    await page.selectOption('select[aria-label="按失败归因筛选"]', '')
    await page.waitForTimeout(300)
    const chipInactive = await page
      .locator('[data-saved-view="未归因的失败"] button')
      .first()
      .getAttribute('aria-pressed')
    // 刷新后视图还在（localStorage），点一下把筛选与 URL 一起恢复
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('[data-saved-view="未归因的失败"]').waitFor({ timeout: 10000 })
    await page.locator('[data-saved-view="未归因的失败"] button').first().click()
    await page
      .waitForFunction(() => location.search.includes('verdict=unattributed'), null, { timeout: 10000 })
      .catch(() => '')
    const appliedView = {
      url: page.url(),
      verdict: await page.locator('select[aria-label="按失败归因筛选"]').inputValue(),
      active: await page
        .locator('[data-saved-view="未归因的失败"] button')
        .first()
        .getAttribute('aria-pressed'),
    }
    // 删除视图：标签消失，其余筛选不受影响
    await page
      .locator('[data-saved-view="未归因的失败"]')
      .getByRole('button', { name: /删除视图/ })
      .click()
    await page.waitForTimeout(200)
    const chipGone = (await page.locator('[data-saved-view="未归因的失败"]').count()) === 0
    assert(
      'saved_view_round_trip',
      chipInactive === 'false' &&
        appliedView.url.includes('verdict=unattributed') &&
        appliedView.verdict === 'unattributed' &&
        appliedView.active === 'true' &&
        chipGone,
      JSON.stringify({ chipInactive, appliedView, chipGone }),
    )
    // 缺陷单：归因为「产品缺陷」之后能真开一张单，缺陷页也看得见它
    await page.goto(`${BASE}/project/${pid}/executions/${flakyRedId}`, { waitUntil: 'networkidle' })
    await page.locator('[data-defect-link]').waitFor({ timeout: 15000 })
    await page.locator('[data-defect-link]').getByRole('button', { name: '记为缺陷单' }).click()
    await page.locator('[data-defect-link] a').waitFor({ timeout: 15000 })
    const defectLinkText = (await page.locator('[data-defect-link]').innerText()).replace(/\s+/g, ' ')
    const defectExecution = await call('GET', `/api/projects/${pid}/executions/${flakyRedId}`)
    const defectId = defectExecution.payload.execution?.verdict?.defect_id || ''
    const defectBugList = await call('GET', `/api/projects/${pid}/workflow/bugs?limit=50`)
    const filedBug = (defectBugList.payload?.data?.bugs ?? []).find((bug) => bug.id === defectId)
    await page.goto(`${BASE}/project/${pid}/bugs`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(400)
    const defectsText = (await page.locator('body').first().innerText()).replace(/\s+/g, ' ')
    assert(
      'failure_verdict_files_a_defect',
      Boolean(defectId) &&
        defectLinkText.includes('缺陷单') &&
        defectLinkText.includes(defectId) &&
        Boolean(filedBug) &&
        String(filedBug?.title ?? '') !== '' &&
        defectsText.includes(String(filedBug?.title ?? '\u0000')),
      JSON.stringify({
        defectId,
        defectLinkText,
        bug: filedBug && { id: filedBug.id, title: filedBug.title, repro: filedBug.repro },
        defects: defectsText.slice(0, 120),
      }),
    )
    // 缺陷单要能点回当时那条执行（它背后没有工作流运行，不能往 /runs 跳）
    const bugLink = page
      .locator('[data-bug-execution-link]')
      .filter({ hasText: `#${flakyRedId}` })
      .first()
    await bugLink.waitFor({ timeout: 15000 })
    const bugHref = await bugLink.getAttribute('href')
    await bugLink.click()
    await page
      .waitForURL(new RegExp(`/executions/${flakyRedId}$`), { timeout: 15000 })
      .catch(() => '')
    assert(
      'defect_links_back_to_the_execution',
      bugHref === `/project/${pid}/executions/${flakyRedId}` &&
        page.url().endsWith(`/executions/${flakyRedId}`),
      JSON.stringify({ bugHref, url: page.url() }),
    )
    // ---- JUnit 导出：详情页真能下载一份给 CI 用的 XML ----
    await page.goto(`${BASE}/project/${pid}/executions/${flakyRedId}`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '导出 JUnit' }).waitFor({ timeout: 15000 })
    const junitDownloaded = page.waitForEvent('download', { timeout: 15000 })
    await page.getByRole('button', { name: '导出 JUnit' }).click()
    const junitDownload = await junitDownloaded
    const junitXml = readFileSync(await junitDownload.path(), 'utf8')
    const engineXml = await (
      await fetch(`${BASE}/api/projects/${pid}/executions/${flakyRedId}/junit`)
    ).text()
    assert(
      'junit_export_downloads_the_execution',
      junitDownload.suggestedFilename() === `${flakyRedId}.junit.xml` &&
        junitXml.includes('<?xml version="1.0" encoding="UTF-8"?>') &&
        junitXml.includes('tests="1"') &&
        junitXml === engineXml,
      JSON.stringify({
        suggested: junitDownload.suggestedFilename(),
        head: junitXml.slice(0, 120),
        sameAsEngine: junitXml === engineXml,
      }),
    )

    // 撤销：回到未归因（接口与页面同时说清）
    await page.goto(`${BASE}/project/${pid}/executions/${flakyRedId}`, { waitUntil: 'networkidle' })
    await page.locator('[data-verdict-card]').waitFor({ timeout: 15000 })
    await page.getByRole('button', { name: '撤销归因' }).click()
    // 等页面自己回到「还未归因」再读（网络往返 + 重渲染，固定 sleep 不可靠）
    await page
      .waitForFunction(
        () => (document.querySelector('[data-verdict-card]')?.textContent || '').includes('还未归因'),
        null,
        { timeout: 10000 },
      )
      .catch(() => '')
    const verdictCleared = await call('GET', `/api/projects/${pid}/executions/${flakyRedId}`)
    const verdictCardCleared = (await page.locator('[data-verdict-card]').innerText()).replace(/\s+/g, ' ')
    assert(
      'failure_verdict_can_be_cleared',
      verdictCleared.payload.execution?.verdict === null && verdictCardCleared.includes('还未归因'),
      JSON.stringify({ verdict: verdictCleared.payload.execution?.verdict, card: verdictCardCleared.slice(0, 80) }),
    )

    // ---- 归因回写规则：环境问题 / 非缺陷的红不算 flaky ----
    // 同一条用例的 pass + fail，红的那次被归成台架问题 → 它不该再挂在 flaky 名单上；
    // 再红一次并归成产品缺陷 → 名单把它请回来，卡片说明有几次红没被算进去。
    await call('PUT', `/api/projects/${pid}/executions/${flakyRedId}/verdict`, {
      kind: 'environment',
      note: '走查：台架掉线',
    })
    const flakyExcused = await call('GET', `/api/projects/${pid}/workflow/flaky`)
    const excusedIds = (flakyExcused.payload.data?.cases ?? []).map((item) => item.case_id)
    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: 'flaky 判定' }).waitFor({ timeout: 15000 })
    const excusedCard = await page.locator('article').filter({ hasText: '掉线重连走查' }).count()
    assert(
      'plans_flaky_rule_excuses_the_bench',
      !excusedIds.includes(flakyCaseId) &&
        excusedCard === 0 &&
        flakyExcused.payload.data?.rules?.dismissive_kinds?.join(',') === 'environment,not_a_defect',
      JSON.stringify({ excusedIds, excusedCard, rules: flakyExcused.payload.data?.rules }),
    )

    const flakyAgain = await call('POST', `/api/projects/${pid}/cases/${flakyCaseId}/run`)
    const flakyRed2Id = Number(flakyAgain.payload.runs?.[0]?.execution_id ?? 0)
    await call('PUT', `/api/projects/${pid}/executions/${flakyRed2Id}/verdict`, {
      kind: 'product_bug',
      note: '走查：这一次算产品缺陷',
    })
    const flakyMixed = await call('GET', `/api/projects/${pid}/workflow/flaky`)
    const mixedEntry = (flakyMixed.payload.data?.cases ?? []).find((item) => item.case_id === flakyCaseId)
    const mixedCard = page.locator('article').filter({ hasText: '掉线重连走查' }).first()
    await page.reload({ waitUntil: 'networkidle' })
    await mixedCard.waitFor({ timeout: 15000 })
    const mixedCardText = (await mixedCard.innerText()).replace(/\s+/g, ' ')
    assert(
      'plans_flaky_card_counts_the_dismissed_failures',
      mixedEntry?.dismissed_failures === 1 &&
        mixedEntry?.failures === 2 &&
        mixedEntry?.last_failure_verdict === 'product_bug' &&
        /其中 1 次已归因，未计入/.test(mixedCardText),
      JSON.stringify({
        dismissed: mixedEntry?.dismissed_failures,
        failures: mixedEntry?.failures,
        last: mixedEntry?.last_failure_verdict,
        red2: flakyRed2Id,
        card: mixedCardText.slice(0, 140),
      }),
    )

    // ---- 批量归因：一次回归十几条红的，不该一条条点开归因 ----
    const batchRedA = await call('POST', `/api/projects/${pid}/cases/${flakyCaseId}/run`)
    const batchRedB = await call('POST', `/api/projects/${pid}/cases/${flakyCaseId}/run`)
    const batchIds = [
      Number(batchRedA.payload.runs?.[0]?.execution_id ?? 0),
      Number(batchRedB.payload.runs?.[0]?.execution_id ?? 0),
    ]
    await page.goto(`${BASE}/project/${pid}/executions?verdict=unattributed`, { waitUntil: 'networkidle' })
    for (const id of batchIds) {
      await page.locator(`input[aria-label="选择执行 #${id}"]`).check()
    }
    await page.getByText(new RegExp(`已选 ${batchIds.length} 个`)).waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '批量归因', exact: true }).click()
    await page.locator('[data-batch-triage]').waitFor({ timeout: 5000 })
    await page.locator('[data-batch-triage]').getByLabel('环境问题').check()
    await page.getByLabel('批量归因备注').fill('走查：台架掉线一批')
    await page.locator('[data-batch-triage]').getByRole('button', { name: '确认归因' }).click()
    // 全成都记上之后才会清空选择、收起表单
    await page.locator('[data-batch-triage]').waitFor({ state: 'detached', timeout: 15000 }).catch(() => '')
    const batchRows = (await call('GET', `/api/projects/${pid}/executions`)).payload.executions ?? []
    const batchTriaged = batchIds.filter((id) => {
      const row = batchRows.find((r) => r.id === id)
      return row?.verdict?.kind === 'environment' && row?.verdict?.note === '走查：台架掉线一批'
    })
    const batchLeftOnPage = await page
      .locator('tbody tr')
      .filter({ hasText: `#${batchIds[0]}` })
      .count()
    assert(
      'batch_triage_records_many_failures',
      batchIds.every((id) => id > 0) &&
        batchTriaged.length === batchIds.length &&
        batchLeftOnPage === 0,
      JSON.stringify({ batchIds, batchTriaged, batchLeftOnPage }),
    )

    // ---- 批量归因后列表行徽标即时变化：全量列表（不筛未归因）里那一行从「未归因」
    // 变成归因徽标，不刷新页面；徽标 title 是备注，接口读回同值 ----
    // 用例就地建在这里（不是夹具阶段）：更早的用例页断言靠「第一行是夹具一」，
    // 提前建会抢到列表首行。也不用 flaky 那条 —— 它的失败次数被后面几条断言钉着。
    const badgeCase = await call('POST', `/api/projects/${pid}/cases`, {
      name: '归因徽标即时变化夹具',
      steps: '1. 执行命令',
      expected: '退出码 0',
    })
    const badgeCaseId = badgeCase.payload.id
    const badgeScript = await call('POST', `/api/projects/${pid}/scripts`, {
      name: 'badge_case.txt',
      case_id: badgeCaseId,
      language: 'command',
      content: 'exit 3',
    })
    assert('fixture_badge_case', Boolean(badgeCaseId && badgeScript.payload.id), badgeCaseId)
    const badgeRun = await call('POST', `/api/projects/${pid}/cases/${badgeCaseId}/run`)
    const badgeExecId = Number(badgeRun.payload.runs?.[0]?.execution_id ?? 0)
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    const badgeRow = page
      .locator('tbody tr', { has: page.locator(`input[aria-label="选择执行 #${badgeExecId}"]`) })
      .first()
    await badgeRow.waitFor({ timeout: 15000 })
    const badgeTextBefore = (await badgeRow.innerText()).replace(/\s+/g, ' ')
    await badgeRow.locator(`input[aria-label="选择执行 #${badgeExecId}"]`).check()
    await page.getByRole('button', { name: '批量归因', exact: true }).click()
    await page.locator('[data-batch-triage]').waitFor({ timeout: 5000 })
    await page.locator('[data-batch-triage]').getByLabel('环境问题').check()
    await page.getByLabel('批量归因备注').fill('走查：行内徽标即时变化')
    await page.locator('[data-batch-triage]').getByRole('button', { name: '确认归因' }).click()
    await page.locator('[data-batch-triage]').waitFor({ state: 'detached', timeout: 15000 }).catch(() => '')
    await page
      .waitForFunction(
        (id) => {
          const box = document.querySelector(`input[aria-label="选择执行 #${id}"]`)
          const tr = box?.closest('tr')
          return (tr?.textContent ?? '').includes('环境问题')
        },
        badgeExecId,
        { timeout: 10000 },
      )
      .catch(() => '')
    const badgeRowStillThere = (await badgeRow.count()) === 1
    const badgeTextAfter = badgeRowStillThere ? (await badgeRow.innerText()).replace(/\s+/g, ' ') : ''
    const badgeNoteTitle = await badgeRow.locator('[title="走查：行内徽标即时变化"]').count()
    const badgeMeta = await call('GET', `/api/projects/${pid}/executions/${badgeExecId}`)
    const badgeVerdict = badgeMeta.payload.execution?.verdict ?? null
    assert(
      'batch_triage_badge_updates_in_place',
      badgeExecId > 0 &&
        badgeTextBefore.includes('未归因') &&
        badgeRowStillThere &&
        badgeTextAfter.includes('环境问题') &&
        !badgeTextAfter.includes('未归因') &&
        badgeNoteTitle === 1 &&
        badgeVerdict?.kind === 'environment' &&
        badgeVerdict?.note === '走查：行内徽标即时变化',
      JSON.stringify({
        badgeExecId,
        before: badgeTextBefore.slice(0, 80),
        after: badgeTextAfter.slice(0, 80),
        badgeRowStillThere,
        badgeNoteTitle,
        verdict: badgeVerdict,
      }),
    )

    // ---- 两次执行对比：勾两条，按用例看结果差异 ----
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    for (const id of batchIds) {
      await page.locator(`input[aria-label="选择执行 #${id}"]`).check()
    }
    await page.getByRole('button', { name: '对比这两次' }).click()
    await page
      .waitForURL(new RegExp(`/project/${pid}/compare`), { timeout: 15000 })
      .catch(() => '')
    await page.locator('[data-compare-table] tbody tr').first().waitFor({ timeout: 15000 })
    const compareTable = (await page.locator('[data-compare-table]').innerText()).replace(/\s+/g, ' ')
    const compareSummaryText = (await page.locator('body').first().innerText()).replace(/\s+/g, ' ')
    assert(
      'two_executions_compare_their_case_results',
      page.url().includes('/compare?') &&
        /仍然失败\s*1/.test(compareSummaryText) &&
        compareTable.includes('失败') &&
        compareTable.includes('仍然失败'),
      JSON.stringify({
        url: page.url(),
        table: compareTable.slice(0, 160),
        summary: compareSummaryText.slice(0, 180),
      }),
    )

    // ---- 对比页就地给「后一次」下结论：记为产品缺陷，再真开一张缺陷单 ----
    const afterCompareId = batchIds[batchIds.length - 1]
    await page.locator('[data-compare-triage]').waitFor({ timeout: 15000 })
    // 归因卡的引子由 compareFailureLine 生成：拿表格里「新增失败 / 仍然失败」的行数
    // 反推应得文案，再核对卡片上那句确实是它（规则→表格→卡片同一份数据）。
    const compareRowTexts = await page.locator('[data-compare-table] tbody tr').allInnerTexts()
    const regressedRows = compareRowTexts.filter((text) => text.includes('新增失败')).length
    const stillFailingRows = compareRowTexts.filter((text) => text.includes('仍然失败')).length
    const expectedFailureParts = []
    if (regressedRows) expectedFailureParts.push(`新增失败 ${regressedRows} 条`)
    if (stillFailingRows) expectedFailureParts.push(`仍然失败 ${stillFailingRows} 条`)
    const expectedFailureLine = expectedFailureParts.join('、')
    const compareTriageIntro = (await page.locator('[data-compare-triage]').innerText()).replace(/\s+/g, ' ')
    assert(
      'compare_triage_card_counts_what_changed',
      expectedFailureLine !== '' &&
        compareTriageIntro.includes(`后一次 #${afterCompareId} ${expectedFailureLine}。`),
      JSON.stringify({
        expectedFailureLine,
        regressedRows,
        stillFailingRows,
        intro: compareTriageIntro.slice(0, 140),
      }),
    )
    await page
      .locator('[data-compare-triage] input[name="compare-verdict"][value="product_bug"]')
      .check()
    await page.locator('[data-compare-triage] textarea[aria-label="归因备注"]').fill('对比后确认是产品缺陷')
    await page.locator('[data-compare-triage]').getByRole('button', { name: '保存归因' }).click()
    await page.locator('header').getByText('产品缺陷').first().waitFor({ timeout: 15000 })
    const triagedMeta = await (
      await fetch(`${BASE}/api/projects/${pid}/executions/${afterCompareId}`)
    ).json()
    const triagedVerdict = triagedMeta?.execution?.verdict ?? null
    await page
      .locator('[data-compare-triage] [data-defect-link]')
      .getByRole('button', { name: '记为缺陷单' })
      .click()
    await page.locator('[data-compare-triage] [data-defect-link] a').first().waitFor({ timeout: 15000 })
    const compareDefectText = (await page.locator('[data-compare-triage] [data-defect-link]').innerText())
      .replace(/\s+/g, ' ')
    const defectMeta = await (
      await fetch(`${BASE}/api/projects/${pid}/executions/${afterCompareId}`)
    ).json()
    const filedDefectId = String(defectMeta?.execution?.verdict?.defect_id ?? '')
    assert(
      'compare_page_triages_the_new_failure',
      triagedVerdict?.kind === 'product_bug' &&
        String(triagedVerdict?.note ?? '').includes('对比后确认是产品缺陷') &&
        filedDefectId.length > 0 &&
        compareDefectText.includes(filedDefectId),
      JSON.stringify({
        afterCompareId,
        kind: triagedVerdict?.kind ?? '',
        note: triagedVerdict?.note ?? '',
        filedDefectId,
        compareDefectText,
      }),
    )

    // ---- 对比页「只看有变化」：口径进 URL，刷新不丢；没有变化时明说而不是空表 ----
    await page.getByRole('button', { name: /只看有变化/ }).click()
    await page.waitForURL(/changed=1/, { timeout: 10000 }).catch(() => '')
    const rowsWhenChanged = await page.locator('[data-compare-table] tbody tr').count()
    const noChangeShown = await page
      .locator('[data-compare-no-change]')
      .isVisible()
      .catch(() => false)
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('[data-compare-table]').waitFor({ timeout: 15000 })
    await page.locator('[data-compare-table] tbody tr').first().waitFor({ timeout: 15000 }).catch(() => '')
    const rowsAfterReload = await page.locator('[data-compare-table] tbody tr').count()
    const pressedAfterReload = await page
      .getByRole('button', { name: /看全部/ })
      .getAttribute('aria-pressed')
    await page.getByRole('button', { name: /看全部/ }).click()
    await page
      .waitForURL((url) => !/changed=1/.test(String(url)), { timeout: 10000 })
      .catch(() => '')
    const rowsWhenAll = await page.locator('[data-compare-table] tbody tr').count()
    assert(
      'compare_filter_keeps_only_the_changed_rows',
      rowsWhenChanged === 0 &&
        noChangeShown &&
        rowsAfterReload === 0 &&
        pressedAfterReload === 'true' &&
        rowsWhenAll === 1 &&
        !page.url().includes('changed=1'),
      JSON.stringify({
        rowsWhenChanged,
        noChangeShown,
        rowsAfterReload,
        pressedAfterReload,
        rowsWhenAll,
        url: page.url(),
      }),
    )

    // ---- 对比报告：点「导出 Markdown」→ 下载一份能直接贴出去的对比报告 ----
    const reportPromise = page.waitForEvent('download', { timeout: 15000 })
    await page.locator('[data-compare-export]').click()
    const reportDownload = await reportPromise
    const reportText = readFileSync(await reportDownload.path(), 'utf8')
    const reportName = reportDownload.suggestedFilename()
    const reportLines = reportText.split('\n')
    const reportRowCount = reportLines.filter(
      (line) => line.startsWith('| ') && !line.startsWith('| 用例') && !line.startsWith('| ---'),
    ).length
    const pageRowCount = await page.locator('[data-compare-table] tbody tr').count()
    const compareParams = new URL(page.url()).searchParams
    const beforeQueryId = compareParams.get('a') ?? ''
    const afterQueryId = compareParams.get('b') ?? ''
    assert(
      'compare_report_downloads_as_markdown',
      beforeQueryId !== '' &&
        afterQueryId !== '' &&
        reportName === `compare-${beforeQueryId}-${afterQueryId}.md` &&
        reportLines[0] === `# 执行对比 #${beforeQueryId} → #${afterQueryId}` &&
        reportText.includes('| 用例 | 前一次 | 后一次 | 变化 |') &&
        /仍然失败 \d+/.test(reportText) &&
        reportText.includes('## 后一次失败的步骤') &&
        /- [^\n]+（fail[^）]*） — 上次(也|没)失败/.test(reportText) &&
        reportText.includes('- 后一次归因：产品缺陷 — 对比后确认是产品缺陷') &&
        reportRowCount === pageRowCount &&
        pageRowCount > 0,
      JSON.stringify({
        reportName,
        header: reportLines[0],
        reportRowCount,
        pageRowCount,
        beforeQueryId,
        afterQueryId,
        head: reportText.slice(0, 120).replace(/\n/g, ' '),
      }),
    )

    // ---- 后一次失败的步骤：对比页自己列出停在哪一步（不用点进详情页） ----
    const afterDetailForSteps = await call(
      'GET',
      `/api/projects/${pid}/executions/${new URL(page.url()).searchParams.get('b')}`,
    )
    const afterStepEvents = afterDetailForSteps?.payload?.events ?? []
    const afterStepLabels = new Map()
    for (const e of afterStepEvents) {
      if (e.type === 'step.start' && e.stepId) afterStepLabels.set(e.stepId, String(e.label ?? e.stepId))
    }
    const afterFailedStepLabels = afterStepEvents
      .filter((e) => e.type === 'step.end' && (e.status ?? 'fail') !== 'pass')
      .map((e) => afterStepLabels.get(e.stepId) ?? String(e.stepId ?? ''))
      .filter((label) => label.length > 0)
    await page.locator('[data-compare-failed-steps]').waitFor({ timeout: 15000 })
    const failedStepsText = (await page.locator('[data-compare-failed-steps]').innerText()).replace(/\s+/g, ' ')
    const failedStepRows = await page.locator('[data-compare-failed-steps] li').count()
    assert(
      'compare_page_lists_the_failed_steps',
      afterFailedStepLabels.length > 0 &&
        failedStepRows === afterFailedStepLabels.length &&
        afterFailedStepLabels.every((label) => failedStepsText.includes(label)),
      JSON.stringify({
        b: new URL(page.url()).searchParams.get('b'),
        afterFailedStepLabels,
        failedStepRows,
        head: failedStepsText.slice(0, 180),
      }),
    )

    // ---- 这步前一次也失败吗：对比页给「上次也失败」徽标，两次都停在同一动作上 ----
    const beforeDetailForSteps = await call(
      'GET',
      `/api/projects/${pid}/executions/${new URL(page.url()).searchParams.get('a')}`,
    )
    const beforeFailedStepIds = new Set(
      (beforeDetailForSteps?.payload?.events ?? [])
        .filter((e) => e.type === 'step.end' && (e.status ?? 'fail') !== 'pass')
        .map((e) => String(e.stepId ?? '')),
    )
    const afterFailedStepIds = afterStepEvents
      .filter((e) => e.type === 'step.end' && (e.status ?? 'fail') !== 'pass')
      .map((e) => String(e.stepId ?? ''))
    const sharedFailedStepIds = afterFailedStepIds.filter((id) => beforeFailedStepIds.has(id))
    const stepRowInfo = await page.evaluate(() =>
      [...document.querySelectorAll('[data-compare-failed-steps] li')].map((li) => ({
        text: (li.textContent || '').replace(/\s+/g, ' ').trim(),
        failedBefore: li.getAttribute('data-step-failed-before'),
      })),
    )
    const rowsMarkedBefore = stepRowInfo.filter((row) => row.failedBefore === 'true')
    assert(
      'compare_marks_steps_that_failed_before',
      sharedFailedStepIds.length > 0 &&
        stepRowInfo.length === afterFailedStepIds.length &&
        rowsMarkedBefore.length === sharedFailedStepIds.length &&
        rowsMarkedBefore.every((row) => row.text.includes('上次也失败')) &&
        stepRowInfo
          .filter((row) => row.failedBefore === 'false')
          .every((row) => row.text.includes('上次没失败')),
      JSON.stringify({ afterFailedStepIds, sharedFailedStepIds, stepRowInfo }),
    )

    // ---- 读数卡也是筛子：点「新增失败」只剩那一类（这次没有 → 明说），点「仍然失败」只剩 1 行 ----
    await page.locator('[data-change-filter="regressed"]').click()
    await page.waitForURL(/change=regressed/, { timeout: 10000 }).catch(() => '')
    const rowsWhenRegressedFilter = await page.locator('[data-compare-table] tbody tr').count()
    const noRegressedText = (
      await page.locator('[data-compare-no-change]').innerText().catch(() => '')
    ).replace(/\s+/g, ' ')
    const regressedPressed = await page
      .locator('[data-change-filter="regressed"]')
      .getAttribute('aria-pressed')
    await page.locator('[data-change-filter="still-failing"]').click()
    await page.waitForURL(/change=still-failing/, { timeout: 10000 }).catch(() => '')
    const rowsWhenStillFailingFilter = await page.locator('[data-compare-table] tbody tr').count()
    const filterTableText = (await page.locator('[data-compare-table]').innerText()).replace(/\s+/g, ' ')
    await page.locator('[data-change-clear]').click()
    await page
      .waitForURL((url) => !/change=/.test(String(url)), { timeout: 10000 })
      .catch(() => '')
    const rowsAfterClearingFilter = await page.locator('[data-compare-table] tbody tr').count()
    assert(
      'summary_cards_filter_the_compare_rows',
      rowsWhenRegressedFilter === 0 &&
        noRegressedText.includes('没有「新增失败」') &&
        regressedPressed === 'true' &&
        rowsWhenStillFailingFilter === 1 &&
        /只看「仍然失败」\s*1\s*条/.test(filterTableText) &&
        rowsAfterClearingFilter === 1 &&
        !page.url().includes('change='),
      JSON.stringify({
        rowsWhenRegressedFilter,
        noRegressedText,
        regressedPressed,
        rowsWhenStillFailingFilter,
        filterTableText: filterTableText.slice(0, 140),
        rowsAfterClearingFilter,
        url: page.url(),
      }),
    )

    // ---- 对比表里的用例号能点开：落到用例页并直接打开那条用例的详情抽屉 ----
    const compareCaseId = (
      await page.locator('[data-compare-table] tbody tr a').first().innerText()
    ).trim()
    await page.locator('[data-compare-table] tbody tr a').first().click()
    await page
      .waitForURL(new RegExp(`/project/${pid}/cases\\?case=`), { timeout: 15000 })
      .catch(() => '')
    const compareCaseDrawer = await page
      .getByRole('heading', { name: '用例详情' })
      .waitFor({ timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    const openedCase = await (
      await fetch(`${BASE}/api/projects/${pid}/cases/${compareCaseId}`)
    ).json()
    const openedCaseName = String(openedCase?.name ?? openedCase?.title ?? '')
    const caseDrawerText = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
    assert(
      'compare_row_opens_that_case',
      compareCaseId.length > 0 &&
        page.url().includes(`/cases?case=${compareCaseId}`) &&
        compareCaseDrawer &&
        openedCaseName.length > 0 &&
        caseDrawerText.includes(openedCaseName),
      JSON.stringify({
        compareCaseId,
        url: page.url(),
        compareCaseDrawer,
        openedCaseName,
        head: caseDrawerText.slice(0, 160),
      }),
    )
    await page
      .getByRole('button', { name: '关闭用例详情' })
      .click()
      .catch(() => '')

    // ---- 用例抽屉里的「对比这两次」：拿该用例最近两次执行直接跳对比页 ----
    await page.goto(`${BASE}/project/${pid}/cases?case=${flakyCaseId}`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: '用例详情' }).waitFor({ timeout: 15000 })
    const flakyHistoryRes = await call(
      'GET',
      `/api/projects/${pid}/cases/${flakyCaseId}/executions?limit=10`,
    )
    const flakyHistory = flakyHistoryRes?.payload?.history ?? []
    const latestTwo = flakyHistory.slice(0, 2).map((h) => String(h.execution_id))
    await page.locator('[data-case-compare]').waitFor({ timeout: 15000 })
    // 历史行上的归因徽标：归过因的那几行才有一枚，文字走同一份四类词表。
    await page.locator('[data-history-verdict]').first().waitFor({ timeout: 15000 })
    const triagedHistoryRows = flakyHistory.filter((h) => String(h?.verdict?.kind ?? '') !== '').length
    const historyVerdictBadges = await page.locator('[data-history-verdict]').count()
    const historyVerdictText = (await page.locator('[data-history-verdict]').allInnerTexts()).join('|')
    assert(
      'case_history_rows_show_their_verdict',
      triagedHistoryRows > 0 &&
        historyVerdictBadges === triagedHistoryRows &&
        /产品缺陷|自动化缺陷|环境问题|非缺陷/.test(historyVerdictText),
      JSON.stringify({ triagedHistoryRows, historyVerdictBadges, historyVerdictText }),
    )
    // 失败摘要跟着自己那一行走：行内 [data-history-error] 的条数 = 有 error_message 的历史条数，
    // 第一条文字与接口一致，且它确实在行按钮里（不再另起一列「#id: 错误」）。
    const historyErrorRows = flakyHistory.filter((h) => String(h.error_message ?? '').trim() !== '')
    const flatten = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
    const historyErrorCells = page.locator('[data-history-error]')
    const historyErrorCount = await historyErrorCells.count()
    const firstErrorText = historyErrorCount ? flatten(await historyErrorCells.first().innerText()) : ''
    const firstErrorInRow = historyErrorCount
      ? await historyErrorCells.first().evaluate((el) => Boolean(el.closest('[data-history-row]')))
      : false
    const expectedErrorText = historyErrorRows.length ? flatten(historyErrorRows[0].error_message) : ''
    const legacyErrorList = await page.locator('p', { hasText: '#' }).filter({ hasText: ':' }).count()
    assert(
      'case_history_rows_carry_their_error',
      historyErrorCount === historyErrorRows.length &&
        firstErrorInRow &&
        (historyErrorRows.length === 0 || firstErrorText === expectedErrorText),
      JSON.stringify({
        historyErrorRows: historyErrorRows.length,
        historyErrorCount,
        firstErrorText: firstErrorText.slice(0, 80),
        expectedErrorText: expectedErrorText.slice(0, 80),
        firstErrorInRow,
        legacyErrorList,
      }),
    )
    // ---- 抽屉执行历史：↑/↓ 在行间移动焦点（到两端停住），Enter 打开焦点那条 ----
    const activeHistoryIndex = () =>
      page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[data-history-row]'))
        const row = document.activeElement?.closest?.('[data-history-row]')
        return rows.indexOf(row)
      })
    const historyRowCount = await page.locator('[data-history-row]').count()
    await page.locator('[data-history-row]').first().focus()
    const focusTrail = [await activeHistoryIndex()]
    await page.keyboard.press('ArrowDown')
    focusTrail.push(await activeHistoryIndex())
    await page.keyboard.press('ArrowDown')
    focusTrail.push(await activeHistoryIndex())
    await page.keyboard.press('ArrowUp')
    focusTrail.push(await activeHistoryIndex())
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    focusTrail.push(await activeHistoryIndex())
    const focusStay = await activeHistoryIndex()
    // Home / End 跳首尾（不绕回、不换页）
    await page.keyboard.press('End')
    const focusEnd = await activeHistoryIndex()
    await page.keyboard.press('Home')
    const focusHome = await activeHistoryIndex()
    assert(
      'case_history_rows_jump_to_ends',
      focusEnd === historyRowCount - 1 && focusHome === 0,
      JSON.stringify({ historyRowCount, focusEnd, focusHome }),
    )
    await page.keyboard.press('Enter')
    await page.waitForURL(new RegExp(`/executions/${latestTwo[0]}$`), { timeout: 15000 }).catch(() => '')
    const focusEnteredUrl = page.url()
    assert(
      'case_history_rows_move_focus_with_arrows',
      historyRowCount >= 3 &&
        JSON.stringify(focusTrail) === JSON.stringify([0, 1, 2, 1, 0]) &&
        focusStay === 0 &&
        focusEnteredUrl.endsWith(`/executions/${latestTwo[0]}`),
      JSON.stringify({ historyRowCount, focusTrail, focusStay, focusEnteredUrl }),
    )
    // 回车跳走了，回到抽屉继续后面的断言（对比链接那步）。
    await page.goto(`${BASE}/project/${pid}/cases?case=${flakyCaseId}`, { waitUntil: 'networkidle' })
    await page.locator('[data-case-compare]').waitFor({ timeout: 15000 })
    const caseCompareHref = await page.locator('[data-case-compare]').getAttribute('href')
    await page.locator('[data-case-compare]').click()
    await page.waitForURL(/\/compare\?/, { timeout: 15000 }).catch(() => '')
    await page.locator('[data-compare-table]').waitFor({ timeout: 15000 }).catch(() => '')
    const compareUrlFromCase = new URL(page.url())
    assert(
      'case_history_compares_the_last_two_runs',
      flakyHistory.length >= 2 &&
        latestTwo.length === 2 &&
        String(caseCompareHref ?? '').includes(`a=${latestTwo[1]}`) &&
        String(caseCompareHref ?? '').includes(`b=${latestTwo[0]}`) &&
        compareUrlFromCase.searchParams.get('a') === latestTwo[1] &&
        compareUrlFromCase.searchParams.get('b') === latestTwo[0],
      JSON.stringify({
        history: flakyHistory.length,
        latestTwo,
        caseCompareHref,
        url: page.url(),
      }),
    )

    // ---- 用例列表工具条：「未归因 N」读数 = 最近一次红且没归过因的用例数 ----
    const casesListRes = await call('GET', `/api/projects/${pid}/cases`)
    const casesRows = casesListRes.payload?.cases ?? []
    const expectedUnattributed = casesRows.filter(
      (row) =>
        ['失败', '异常', '错误', 'fail', 'failed', 'error'].includes(
          String(row.last_result ?? '').trim().toLowerCase(),
        ) && String(row.last_verdict_kind ?? '').trim() === '',
    ).length
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    // 行的「最近一次」列与本轮接口给的 last_result 一致；从未跑过的行是「—」。
    const caseNames = casesRows.map((row) => String(row.name ?? ''))
    const lastRunSamples = casesRows
      .filter((row) => {
        const name = String(row.name ?? '')
        return name && caseNames.filter((other) => other.includes(name)).length === 1
      })
      .slice(0, 12)
    const lastRunChecks = []
    for (const row of lastRunSamples) {
      const cell = page.locator('tbody tr', { hasText: String(row.name) }).first().locator('[data-case-last]')
      const seen = (await cell.count()) > 0 ? (await cell.innerText()).replace(/\s+/g, ' ').trim() : ''
      const expectedLast = row.last_result ? String(row.last_result) : '—'
      lastRunChecks.push({ name: row.name, expectedLast, seen, ok: seen.includes(expectedLast) })
    }
    assert(
      'case_rows_show_their_last_result',
      lastRunChecks.length === lastRunSamples.length &&
        lastRunChecks.length > 0 &&
        lastRunChecks.every((check) => check.ok),
      JSON.stringify({
        checked: lastRunChecks.length,
        failed: lastRunChecks.filter((check) => !check.ok).slice(0, 3),
        sample: lastRunChecks.slice(0, 3),
      }),
    )
    const unattributedLink = page.locator('[data-cases-unattributed]')
    let unattributedSeen = 0
    let unattributedHref = ''
    let unattributedLanded = ''
    if (expectedUnattributed > 0) {
      await unattributedLink.first().waitFor({ timeout: 15000 })
      unattributedSeen = await unattributedLink.count()
      unattributedHref = String((await unattributedLink.first().getAttribute('href')) ?? '')
      const linkText = (await unattributedLink.first().innerText()).replace(/\s+/g, ' ')
      await unattributedLink.first().click()
      await page.waitForURL(/\/executions\?verdict=unattributed/, { timeout: 15000 }).catch(() => '')
      unattributedLanded = page.url()
      assert(
        'cases_toolbar_counts_unattributed_last_runs',
        unattributedSeen === 1 &&
          linkText.includes(`未归因 ${expectedUnattributed}`) &&
          unattributedHref.includes('/executions?verdict=unattributed') &&
          unattributedLanded.includes('verdict=unattributed'),
        JSON.stringify({
          expectedUnattributed,
          linkText,
          unattributedHref,
          unattributedLanded,
        }),
      )
    } else {
      unattributedSeen = await unattributedLink.count()
      assert(
        'cases_toolbar_counts_unattributed_last_runs',
        unattributedSeen === 0,
        JSON.stringify({ expectedUnattributed, unattributedSeen }),
      )
    }

    // ---- flaky 卡片的用例名能点开：名单说「它 flaky」，点过去看这条用例的抽屉 ----
    await page.goto(`${BASE}/project/${pid}/plans`, { waitUntil: 'networkidle' })
    const flakyCaseLink = page.locator('[data-flaky-case-link]').first()
    await flakyCaseLink.waitFor({ timeout: 15000 })
    const flakyCaseLabelText = (await flakyCaseLink.innerText()).trim()
    const flakyCaseHref = await flakyCaseLink.getAttribute('href')
    await flakyCaseLink.click()
    await page
      .waitForURL(new RegExp(`/project/${pid}/cases\\?case=`), { timeout: 15000 })
      .catch(() => '')
    const flakyCaseDrawer = await page
      .getByRole('heading', { name: '用例详情' })
      .waitFor({ timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    const flakyDrawerText = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
    assert(
      'flaky_card_opens_that_case',
      flakyCaseLabelText.length > 0 &&
        String(flakyCaseHref ?? '').includes('/cases?case=') &&
        page.url().includes('/cases?case=') &&
        flakyCaseDrawer &&
        flakyDrawerText.includes(flakyCaseLabelText),
      JSON.stringify({
        flakyCaseLabelText,
        flakyCaseHref,
        url: page.url(),
        flakyCaseDrawer,
      }),
    )
    await page
      .getByRole('button', { name: '关闭用例详情' })
      .click()
      .catch(() => '')

    // ---- 这一轮：键盘可达性 / 200% 缩放（等效 640 CSS px）/ 亮暗主题 ----
    // 人机工程 review §7.4 / §7.5：焦点顺序=视觉顺序、焦点环可见、Esc 关浮层归还焦点、
    // 200% 缩放不出现页面级横向滚动、亮暗两主题各留一张截图。
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: '用例' }).first().waitFor({ timeout: 15000 })

    // 正 tabindex 会把元素从 DOM 顺序里拽出来，破坏「焦点顺序=视觉顺序」。
    const positiveTabindex = await page.evaluate(
      () =>
        [...document.querySelectorAll('[tabindex]')].filter((el) => Number(el.getAttribute('tabindex')) > 0)
          .length,
    )
    assert('no_positive_tabindex', positiveTabindex === 0, `tabindex>0 元素 ${positiveTabindex} 个`)

    // 键盘 Tab 能走遍页面控件，且每个拿到焦点的控件都带可见焦点环（WCAG 2.4.7）。
    await page.evaluate(() => {
      document.activeElement instanceof HTMLElement && document.activeElement.blur()
    })
    const focusSamples = []
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab')
      const sample = await page.evaluate(() => {
        const el = document.activeElement
        if (!el || el === document.body) return null
        const style = getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        return {
          label: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          shadow: style.boxShadow,
          visible: rect.width > 0 && rect.height > 0,
        }
      })
      if (sample) focusSamples.push(sample)
    }
    assert(
      'keyboard_tab_reaches_controls',
      focusSamples.length >= 8 && focusSamples.every((sample) => sample.visible),
      `focused ${focusSamples.length} controls`,
    )
    const ringed = focusSamples.filter(
      (sample) =>
        (sample.outlineStyle !== 'none' && parseFloat(sample.outlineWidth) >= 1) ||
        (sample.shadow && sample.shadow !== 'none'),
    )
    assert(
      'keyboard_focus_ring_visible',
      ringed.length === focusSamples.length,
      `${ringed.length}/${focusSamples.length} 有可见焦点环`,
    )

    // Ctrl+K 打开跳转面板 → 输入框拿到焦点 → Esc 关闭 → 焦点回到打开前的控件。
    const filterButton = page.getByRole('button', { name: '筛选' }).first()
    await filterButton.focus()
    await page.evaluate(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })),
    )
    await page.getByRole('dialog', { name: '跳转到页面' }).waitFor({ timeout: 5000 })
    const paletteFocus = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || '')
    assert('palette_opens_with_focus', paletteFocus === '输入页面名称', `focused=${paletteFocus}`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    const paletteGone = await page.getByRole('dialog', { name: '跳转到页面' }).count()
    const focusAfterPalette = await page.evaluate(() => (document.activeElement?.textContent || '').trim())
    assert(
      'palette_escape_restores_focus',
      paletteGone === 0 && focusAfterPalette.includes('筛选'),
      `dialog=${paletteGone} focus=${focusAfterPalette.slice(0, 20)}`,
    )

    // ? 打开快捷键帮助：焦点先进弹层，Esc 关闭后还给原控件。
    await filterButton.focus()
    await page.evaluate(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true })),
    )
    const helpDialog = page.getByRole('dialog', { name: '快捷键' })
    await helpDialog.waitFor({ timeout: 5000 })
    const helpFocus = await page.evaluate(() => (document.activeElement?.textContent || '').trim())
    assert('help_opens_with_focus_inside', helpFocus.includes('关闭'), `focused=${helpFocus}`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    const helpGone = await page.getByRole('dialog').count()
    const focusAfterHelp = await page.evaluate(() => (document.activeElement?.textContent || '').trim())
    assert(
      'help_escape_restores_focus',
      helpGone === 0 && focusAfterHelp.includes('筛选'),
      `dialog=${helpGone} focus=${focusAfterHelp.slice(0, 20)}`,
    )

    // 缩放：1024 宽与 200% 缩放（1280 窗口 → 640 CSS px）都不该出现页面级横向滚动。
    // 对比页也进来：读数卡变按钮、工具条加「清除筛选」之后窄屏更容易挤出去。
    for (const width of [1024, 640]) {
      await page.setViewportSize({ width, height: 900 })
      const overflow = []
      for (const path of ['', 'cases', 'executions', 'runs', `compare?a=${flakyCaseId}&b=${flakyCaseId}`]) {
        await page.goto(`${BASE}/project/${pid}${path ? `/${path}` : ''}`, { waitUntil: 'networkidle' })
        const metrics = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          inner: window.innerWidth,
        }))
        if (metrics.scroll > metrics.inner + 1) overflow.push(`${path || 'overview'} ${metrics.scroll}>${metrics.inner}`)
      }
      assert(`no_horizontal_scroll_${width}`, overflow.length === 0, overflow.join(', ') || 'ok')
    }
    await page.setViewportSize({ width: 1280, height: 900 })

    // 执行列表操作列：「对比」与「重跑」两个控件要并排一行、不重叠、不出视口（1024 宽最容易挤断）
    await page.setViewportSize({ width: 1024, height: 900 })
    await page.goto(`${BASE}/project/${pid}/executions`, { waitUntil: 'networkidle' })
    const actionProbe = await page.evaluate(() => {
      const probes = []
      for (const link of Array.from(document.querySelectorAll('[data-row-compare]')).slice(0, 6)) {
        const rerun = link.parentElement?.querySelector('button')
        if (!rerun) continue
        const a = link.getBoundingClientRect()
        const b = rerun.getBoundingClientRect()
        probes.push({
          sameLine: Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)) <= 2,
          noOverlap: a.right <= b.left + 0.5,
          insideViewport: a.left >= 0 && b.right <= window.innerWidth + 0.5,
          heights: [Math.round(a.height), Math.round(b.height)],
          gap: Math.round(b.left - a.right),
        })
      }
      return probes
    })
    assert(
      'execution_row_actions_sit_on_one_line',
      actionProbe.length >= 3 &&
        actionProbe.every(
          (probe) => probe.sameLine && probe.noOverlap && probe.insideViewport && probe.heights.every((h) => h >= 24),
        ),
      JSON.stringify({ rows: actionProbe.length, sample: actionProbe.slice(0, 3) }),
    )
    await page.setViewportSize({ width: 1280, height: 900 })

    // ---- 用例抽屉：Esc 关掉并把焦点还给「详情」按钮（键盘用户打开后不丢位）----
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    const drawerDetailBtn = page.getByRole('button', { name: '详情', exact: true }).first()
    await drawerDetailBtn.waitFor({ timeout: 15000 })
    await drawerDetailBtn.click()
    await page.locator('[data-case-drawer]').waitFor({ timeout: 10000 })
    const drawerOpenCount = await page.locator('[data-case-drawer]').count()
    await page.keyboard.press('Escape')
    await page
      .waitForFunction(() => !document.querySelector('[data-case-drawer]'), null, { timeout: 10000 })
      .catch(() => '')
    const drawerAfterEsc = await page.locator('[data-case-drawer]').count()
    const focusAfterEsc = await page.evaluate(() => {
      const el = document.activeElement
      return el && el.tagName === 'BUTTON' ? (el.textContent || '').trim() : ''
    })
    assert(
      'case_drawer_closes_on_escape_and_returns_focus',
      drawerOpenCount === 1 && drawerAfterEsc === 0 && focusAfterEsc === '详情',
      JSON.stringify({ drawerOpenCount, drawerAfterEsc, focusAfterEsc }),
    )

    // ---- 用例搜索框：边打边筛 + Ctrl+F 聚焦；清空恢复（夹具一名字里独有「命令退出码」）----
    const rowsBeforeSearch = await page.locator('table tbody tr').count()
    await page.locator('[data-case-search]').fill('命令退出码')
    await page
      .waitForFunction(
        () => {
          const rows = Array.from(document.querySelectorAll('table tbody tr'))
          return rows.length === 1 && (rows[0].textContent || '').includes('命令退出码')
        },
        null,
        { timeout: 10000 },
      )
      .catch(() => '')
    const rowsAfterSearch = await page.locator('table tbody tr').count()
    const searchRowText = ((await page.locator('table tbody tr').first().innerText()) || '').replace(/\s+/g, ' ')
    await page.locator('[data-case-search]').fill('')
    await page.waitForFunction(
      (want) => document.querySelectorAll('table tbody tr').length === want,
      rowsBeforeSearch,
      { timeout: 10000 },
    ).catch(() => '')
    const rowsAfterClear = await page.locator('table tbody tr').count()
    assert(
      'case_search_narrows_the_list',
      rowsBeforeSearch >= 2 &&
        rowsAfterSearch === 1 &&
        searchRowText.includes('命令退出码') &&
        rowsAfterClear === rowsBeforeSearch,
      JSON.stringify({ rowsBeforeSearch, rowsAfterSearch, rowsAfterClear, row: searchRowText.slice(0, 60) }),
    )
    // Ctrl+F 回到搜索框（此时焦点在别处：先点一下页面标题区域之外的地方不行，直接让输入框失焦）
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : null))
    await page.keyboard.press('Control+f')
    const searchFocused = await page.evaluate(() => document.activeElement?.hasAttribute('data-case-search') ?? false)
    assert('case_shortcut_ctrl_f_focuses_search', searchFocused === true, `focused=${searchFocused}`)
    // 搜不到时：空态说清是「搜的词」造成的，并给一颗「清空搜索」（不用自己去清输入框）
    await page.locator('[data-case-search]').fill('绝不存在的词zzz')
    await page.locator('[data-clear-search]').waitFor({ timeout: 10000 }).catch(() => '')
    const emptyText = ((await page.locator('main').innerText()) || '').replace(/\s+/g, ' ')
    const clearSearchBtn = await page.locator('[data-clear-search]').count()
    await page.locator('[data-clear-search]').click()
    await page
      .waitForFunction((want) => document.querySelectorAll('table tbody tr').length === want, rowsBeforeSearch, {
        timeout: 10000,
      })
      .catch(() => '')
    const rowsAfterClearSearch = await page.locator('table tbody tr').count()
    const searchValueAfterClear = await page.locator('[data-case-search]').inputValue()
    assert(
      'case_search_empty_state_offers_clear',
      emptyText.includes('没有用例匹配「绝不存在的词zzz」') &&
        clearSearchBtn === 1 &&
        rowsAfterClearSearch === rowsBeforeSearch &&
        searchValueAfterClear === '',
      JSON.stringify({
        hasTitle: emptyText.includes('没有用例匹配「绝不存在的词zzz」'),
        clearSearchBtn,
        rowsAfterClearSearch,
        searchValueAfterClear,
      }),
    )

    // ---- 保存视图带搜索词：存「搜索=命令退出码」→ 清空 → 点视图 → 搜索词与行数一起回来 ----
    await page.getByRole('button', { name: '筛选', exact: true }).click()
    await page.locator('[data-saved-views]').waitFor({ timeout: 10000 })
    await page.locator('[data-case-search]').fill('命令退出码')
    await page
      .waitForFunction(() => document.querySelectorAll('table tbody tr').length === 1, null, { timeout: 10000 })
      .catch(() => '')
    await page.getByRole('button', { name: '保存当前筛选' }).click()
    const viewNameInput = page.getByLabel('视图名称')
    await viewNameInput.waitFor({ timeout: 5000 })
    await viewNameInput.fill('只搜命令退出码')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.locator('[data-saved-view="只搜命令退出码"]').waitFor({ timeout: 10000 }).catch(() => '')
    const savedViewChip = await page.locator('[data-saved-view="只搜命令退出码"]').count()
    await page.locator('[data-case-search]').fill('')
    await page
      .waitForFunction((want) => document.querySelectorAll('table tbody tr').length === want, rowsBeforeSearch, {
        timeout: 10000,
      })
      .catch(() => '')
    const rowsBeforeApply = await page.locator('table tbody tr').count()
    await page.locator('[data-saved-view="只搜命令退出码"] button').first().click()
    await page
      .waitForFunction(
        () => {
          const box = document.querySelector('[data-case-search]')
          return box && box.value === '命令退出码'
        },
        null,
        { timeout: 10000 },
      )
      .catch(() => '')
    const searchAfterApply = await page.locator('[data-case-search]').inputValue()
    const rowsAfterApply = await page.locator('table tbody tr').count()
    // 收拾干净：删视图（面板还开着时确认真删掉）、清搜索、收面板
    await page.getByRole('button', { name: '删除视图 只搜命令退出码' }).click()
    await page.locator('[data-case-search]').fill('')
    await page
      .waitForFunction((want) => document.querySelectorAll('table tbody tr').length === want, rowsBeforeSearch, {
        timeout: 10000,
      })
      .catch(() => '')
    const viewsLeft = await page.locator('[data-saved-view]').count()
    await page.getByRole('button', { name: '筛选', exact: true }).click()
    assert(
      'saved_view_keeps_the_search_term',
      savedViewChip === 1 &&
        rowsBeforeApply === rowsBeforeSearch &&
        searchAfterApply === '命令退出码' &&
        rowsAfterApply === 1 &&
        viewsLeft === 0,
      JSON.stringify({ savedViewChip, rowsBeforeApply, searchAfterApply, rowsAfterApply, viewsLeft }),
    )

    // ---- 用例页快捷键：Ctrl+N 新建（Esc 关）+ Ctrl+/ 切脑图；Esc 也关编辑对话框并还焦点 ----
    await page.keyboard.press('Control+n')
    await page.locator('h3', { hasText: '新建测试用例' }).waitFor({ timeout: 10000 }).catch(() => '')
    const createDialogShown = await page.locator('h3', { hasText: '新建测试用例' }).count()
    await page.keyboard.press('Escape')
    await page
      .waitForFunction(() => !document.querySelector('h3')?.textContent?.includes('新建测试用例'), null, {
        timeout: 10000,
      })
      .catch(() => '')
    const createDialogGone = (await page.locator('h3', { hasText: '新建测试用例' }).count()) === 0
    await page.keyboard.press('Control+/')
    await page.locator('#jsmind_container').waitFor({ timeout: 15000 }).catch(() => '')
    const treeShown = await page.locator('#jsmind_container').count()
    await page.keyboard.press('Control+/')
    await page.locator('table tbody tr').first().waitFor({ timeout: 15000 }).catch(() => '')
    const listBackRows = await page.locator('table tbody tr').count()
    assert(
      'case_shortcuts_ctrl_n_and_ctrl_slash',
      createDialogShown >= 1 && createDialogGone && treeShown === 1 && listBackRows >= 1,
      JSON.stringify({ createDialogShown, createDialogGone, treeShown, listBackRows }),
    )
    // ---- 脑图：节点真渲染、切走再切回还在（容器是新 div）、搜索词也作用到脑图 ----
    await page.keyboard.press('Control+/')
    await page
      .waitForFunction(() => document.querySelectorAll('#jsmind_container jmnode').length > 1, null, {
        timeout: 15000,
      })
      .catch(() => '')
    const treeTopics = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('#jsmind_container jmnode')).map((n) => (n.textContent || '').trim()),
      )
    const treeCount = () => page.evaluate(() => document.querySelectorAll('#jsmind_container jmnode').length)
    const treeNodesFull = await treeCount()
    const treeTopicsFull = await treeTopics()
    await page.keyboard.press('Control+/')
    await page.locator('table tbody tr').first().waitFor({ timeout: 15000 }).catch(() => '')
    await page.keyboard.press('Control+/')
    await page
      .waitForFunction(() => document.querySelectorAll('#jsmind_container jmnode').length > 1, null, {
        timeout: 15000,
      })
      .catch(() => '')
    const treeNodesAfterReopen = await treeCount()
    await page.locator('[data-case-search]').fill('命令退出码')
    await page
      .waitForFunction(() => document.querySelectorAll('#jsmind_container jmnode').length === 3, null, {
        timeout: 15000,
      })
      .catch(() => '')
    const treeNodesSearched = await treeCount()
    const treeTopicsSearched = await treeTopics()
    await page.locator('[data-case-search]').fill('')
    await page
      .waitForFunction((want) => document.querySelectorAll('#jsmind_container jmnode').length === want, treeNodesFull, {
        timeout: 15000,
      })
      .catch(() => '')
    const treeNodesRestored = await treeCount()
    assert(
      'mind_map_renders_nodes_and_follows_the_search',
      treeNodesFull > 1 &&
        treeTopicsFull.some((t) => t.includes('命令退出码')) &&
        treeNodesAfterReopen === treeNodesFull &&
        treeNodesSearched === 3 &&
        treeTopicsSearched.some((t) => t.includes('命令退出码')) &&
        !treeTopicsSearched.some((t) => t.includes('归因徽标')) &&
        treeNodesRestored === treeNodesFull,
      JSON.stringify({
        treeNodesFull,
        treeNodesAfterReopen,
        treeNodesSearched,
        treeNodesRestored,
        searched: treeTopicsSearched,
      }),
    )
    await page.keyboard.press('Control+/')
    await page.locator('table tbody tr').first().waitFor({ timeout: 15000 }).catch(() => '')

    // ---- 脑图叶子顺序跟列表当前排序一致：点表头「名称」切成倒序 → 切脑图逐模块比对 ----
    const caseNameHeader = page.locator('th button', { hasText: '用例' }).first()
    await caseNameHeader.click()
    await page
      .waitForFunction(() => document.querySelector('th[aria-sort="descending"]') !== null, null, { timeout: 10000 })
      .catch(() => '')
    const tableRowsSorted = await page.evaluate(() =>
      Array.from(document.querySelectorAll('table tbody tr')).map((tr) => ({
        name: (tr.querySelector('td:nth-child(3) button')?.textContent || '').trim(),
        module: (tr.querySelector('td:nth-child(4) span')?.textContent || '').trim() || '未分组',
      })),
    )
    await page.keyboard.press('Control+/')
    await page
      .waitForFunction(() => document.querySelectorAll('#jsmind_container jmnode').length > 1, null, {
        timeout: 15000,
      })
      .catch(() => '')
    const treeGroups = await page.evaluate(() => {
      const groups = []
      let current = null
      for (const node of Array.from(document.querySelectorAll('#jsmind_container jmnode'))) {
        const id = node.getAttribute('nodeid') || ''
        const topic = (node.textContent || '').trim()
        if (id === 'root') continue
        if (id.startsWith('mod-')) {
          current = { module: topic.replace(/\s*\(\d+\)$/, ''), leaves: [] }
          groups.push(current)
        } else if (current) {
          current.leaves.push(topic)
        }
      }
      return groups
    })
    const expectedGroups = new Map()
    for (const row of tableRowsSorted) {
      if (!expectedGroups.has(row.module)) expectedGroups.set(row.module, [])
      expectedGroups.get(row.module).push(row.name)
    }
    const sortOrderMatches =
      tableRowsSorted.length > 1 &&
      treeGroups.length === expectedGroups.size &&
      treeGroups.every(
        (group) =>
          expectedGroups.has(group.module) &&
          JSON.stringify(group.leaves) === JSON.stringify(expectedGroups.get(group.module)),
      )
    assert(
      'mind_map_leaves_follow_list_sort',
      sortOrderMatches,
      JSON.stringify({ table: tableRowsSorted, tree: treeGroups }),
    )
    await page.keyboard.press('Control+/')
    await page.locator('table tbody tr').first().waitFor({ timeout: 15000 }).catch(() => '')
    // 把排序拨回默认（名称升序），后面的断言不依赖这里的倒序。
    await caseNameHeader.click()
    await page
      .waitForFunction(() => document.querySelector('th[aria-sort="ascending"]') !== null, null, { timeout: 10000 })
      .catch(() => '')

    const drawerEditBtn = page.getByRole('button', { name: '编辑', exact: true }).first()
    await drawerEditBtn.click()
    await page.locator('h3', { hasText: '编辑测试用例' }).waitFor({ timeout: 10000 }).catch(() => '')
    const editDialogShown = await page.locator('h3', { hasText: '编辑测试用例' }).count()
    await page.keyboard.press('Escape')
    await page
      .waitForFunction(() => !document.querySelector('h3')?.textContent?.includes('编辑测试用例'), null, {
        timeout: 10000,
      })
      .catch(() => '')
    const editDialogGone = (await page.locator('h3', { hasText: '编辑测试用例' }).count()) === 0
    const focusAfterEditEsc = await page.evaluate(() => {
      const el = document.activeElement
      return el && el.tagName === 'BUTTON' ? (el.textContent || '').trim() : ''
    })
    assert(
      'case_edit_dialog_closes_on_escape',
      editDialogShown >= 1 && editDialogGone && focusAfterEditEsc === '编辑',
      JSON.stringify({ editDialogShown, editDialogGone, focusAfterEditEsc }),
    )

    // 亮暗两主题：切到深色后 html.dark 生效、底色真的变了，各留一张用例页截图。
    await page.goto(`${BASE}/project/${pid}/cases`, { waitUntil: 'networkidle' })
    const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await page.screenshot({ path: join(OUT, 'cases-light.png') })
    await page.evaluate(() => window.localStorage.setItem('autotest-theme', 'dark'))
    await page.reload({ waitUntil: 'networkidle' })
    const darkState = await page.evaluate(() => ({
      dark: document.documentElement.classList.contains('dark'),
      bg: getComputedStyle(document.body).backgroundColor,
    }))
    assert(
      'dark_theme_applies',
      darkState.dark && darkState.bg !== lightBg,
      `light=${lightBg} dark=${darkState.bg}`,
    )
    await page.screenshot({ path: join(OUT, 'cases-dark.png') })
    record('theme_screenshots', existsSync(join(OUT, 'cases-light.png')) && existsSync(join(OUT, 'cases-dark.png')), join(OUT, 'cases-{light,dark}.png'))
    await page.evaluate(() => window.localStorage.setItem('autotest-theme', 'light'))
    await page.reload({ waitUntil: 'networkidle' })
    const backToLight = await page.evaluate(() => document.documentElement.classList.contains('dark'))
    assert('light_theme_restores', backToLight === false, `dark=${backToLight}`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    // Whole tree by pid + close the log fd; a bare child-only kill left Node
    // holding the child handle and the run hanging after its summary printed.
    started.stop()
  }
}

function summary() {
  const line = failures === 0
    ? `UI CHECK OK (${steps.filter((s) => s.ok).length} checks)`
    : `UI CHECK FAILED (${failures} of ${steps.length} checks)`
  writeFileSync(join(OUT, 'result.json'), JSON.stringify({ ok: failures === 0, steps }, null, 2))
  console.log(line)
  return failures === 0 ? 0 : 1
}

main()
  .catch((error) => {
    record('uncaught', false, String(error).slice(0, 400))
    process.exitCode = 1
  })
  .then(() => {
    // Explicit exit: a lingering handle from Playwright or the spawned service
    // must not keep a finished run alive.
    process.exit(summary())
  })
