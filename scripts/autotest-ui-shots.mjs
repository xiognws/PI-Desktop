// Screenshots of every AutoTest workbench page, from a fresh sandbox instance.
//
//   node scripts/autotest-ui-shots.mjs                      # -> <tmp>/autotest-ui-shots/light/*.png
//   node scripts/autotest-ui-shots.mjs --theme dark
//   node scripts/autotest-ui-shots.mjs --out E:/tmp/shots-before
//   node scripts/autotest-ui-shots.mjs --compare <dirA> <dirB>
//
// The ergonomics review's before/after pass used a scratch script that was
// pruned, so §1/§7 of that review pointed at a file nobody had. This is the
// same thing kept in the repo: it starts pi-autotest on its own port and data
// dir (the user's installed app and its data are never touched), seeds one
// project through the public API plus the same data.db fixture the walkthrough
// uses for scripts, then screenshots every route at a fixed viewport.
//
// Each run writes `manifest.json` (page, route, bytes, sha256). `--compare`
// diffs two manifests and prints which pages changed - that is the signal for
// "did this change move pixels on the pages I claimed to touch", the actual
// visual judgement still needs eyes on the PNGs.
//
// Env: AUTOTEST_UI_SHOTS_BIN (defaults to the dev build), AUTOTEST_UI_SHOTS_PORT.

import { startService } from './autotest-service.mjs'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BIN =
  process.env.AUTOTEST_UI_SHOTS_BIN ||
  process.env.AUTOTEST_UI_CHECK_BIN ||
  join(REPO, 'target', 'debug', process.platform === 'win32' ? 'pi-autotest.exe' : 'pi-autotest')
const PORT = Number(process.env.AUTOTEST_UI_SHOTS_PORT || 4211)
const BASE = `http://127.0.0.1:${PORT}`
const ROOT = join(tmpdir(), 'autotest-ui-shots')
const VIEWPORT = { width: 1440, height: 900 }

const argv = process.argv.slice(2)
const flag = (name, fallback = '') => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? fallback : (argv[index + 1] ?? fallback)
}
const theme = flag('theme', 'light') === 'dark' ? 'dark' : 'light'
const compareMode = argv.includes('--compare')

async function call(method, path, body) {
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
    // non-JSON stays as text
  }
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 200)}`)
  return payload
}

async function waitHealthy() {
  // A cold start of the debug build on this host has been measured from 4s to
  // over 40s (first run of a fresh data dir is the slow one), so wait up to
  // three minutes and say how long it actually took.
  const startedAt = Date.now()
  let lastError = ''
  for (let attempt = 0; attempt < 720; attempt += 1) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) {
        console.log(`service healthy after ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
        return
      }
      lastError = 'non-2xx /api/health'
    } catch (problem) {
      lastError = String(problem)
    }
    if (attempt > 0 && attempt % 40 === 0) console.log(`waiting ${attempt}: ${lastError.slice(0, 160)}`)
    await new Promise((done) => setTimeout(done, 250))
  }
  throw new Error(`pi-autotest did not become healthy in 180s (${lastError.slice(0, 160)})`)
}

/** Seed one project that has at least one row on every list page. */
async function seed() {
  const project = await call('POST', '/api/projects', { name: '截图走查项目' })
  const pid = project.id

  const caseIds = []
  const specs = [
    ['命令退出码为 0 时通过', '1. 执行 echo hello-command', '退出码 0'],
    ['命令退出码非 0 时失败', '1. 执行 exit 3', '退出码非 0 判失败'],
    ['两条脚本串起来跑', '1. 依次跑两个命令脚本', '两条都通过'],
  ]
  for (const [name, steps, expected] of specs) {
    const created = await call('POST', `/api/projects/${pid}/cases`, { name, steps, expected })
    caseIds.push(created.id)
  }

  // New workspaces have no framework checkout yet, so POST /scripts is 409
  // REPO_MISSING (see scripts/autotest-ui-check.mjs); the row is written where
  // the pipeline would leave it.
  const projectRoot = join(ROOT, 'data', 'autotest', 'workspace', 'projects', pid)
  const scriptDir = join(projectRoot, 'scripts')
  mkdirSync(scriptDir, { recursive: true })
  const db = new DatabaseSync(join(projectRoot, 'data.db'))
  const insertScript = db.prepare(
    'INSERT INTO scripts (id, case_id, name, language, status, filepath, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const scripts = [
    ['script_shot01', caseIds[0], 'cmd_ok.txt', 'echo hello-command'],
    ['script_shot02', caseIds[1], 'cmd_fail.txt', 'exit 3'],
    ['script_shot03', caseIds[2], 'cmd_second.txt', 'echo second-step'],
  ]
  for (const [id, caseId, name, content] of scripts) {
    const filepath = join(scriptDir, name)
    writeFileSync(filepath, content, 'utf-8')
    insertScript.run(id, caseId, name, 'command', '就绪', filepath, content)
  }
  db.close()

  await call('POST', `/api/projects/${pid}/workflow/resources`, { name: 'bench_a', kind: 'bench' })
  await call('POST', `/api/projects/${pid}/plans`, {
    name: '夜间回归',
    cron: '',
    case_ids: [caseIds[0], caseIds[1]],
    resource_requirements: ['bench_a'],
    max_attempts: 1,
  })

  // One workflow run gives the runs page, the approvals page and the project
  // layout something real to show.
  const parsed = await call('POST', `/api/projects/${pid}/workflow/prd-parse`, {
    text: 'BMS 电池管理系统：温度高于 45 度时 3 秒内断开充电继电器；电压低于 2.5V 报欠压。',
    module: 'BMS',
  })
  const runId = parsed?.data?.run_id
  if (runId) {
    await call('POST', `/api/projects/${pid}/workflow/runs/${runId}/pending`, {
      prompt: '是否生成脚本？',
      options: ['approve', 'reject'],
    })
  }

  // A knowledge document so 知识库 / 项目资料 pages show a row and a chunk.
  const form = new FormData()
  form.append(
    'file',
    new Blob(
      ['# 电池管理需求\n\n温度高于 45 度时 3 秒内断开充电继电器。\n\n电压低于 2.5V 时报欠压，恢复高于 2.8V 后清除。\n'],
      { type: 'text/markdown' },
    ),
    'bms-requirements.md',
  )
  await fetch(`${BASE}/api/projects/${pid}/requirements/upload`, { method: 'POST', body: form })

  // One execution for the list and the detail page.
  const run = await call('POST', `/api/projects/${pid}/cases/${caseIds[1]}/run`, {})
  const executionId = run?.runs?.[0]?.execution_id ?? ''
  return { pid, caseId: caseIds[0], scriptId: scripts[0][0], executionId }
}

function pagesFor(seedFacts) {
  const { pid, scriptId, executionId } = seedFacts
  const base = `/project/${pid}`
  const pages = [
    ['01-home', '/'],
    ['02-overview', `${base}/overview`],
    ['03-pipeline', `${base}/pipeline`],
    ['04-stages', `${base}/stages`],
    ['05-plans', `${base}/plans`],
    ['06-runs', `${base}/runs`],
    ['07-executions', `${base}/executions`],
  ]
  if (executionId) pages.push(['08-execution-detail', `${base}/executions/${executionId}`])
  if (executionId) pages.push(['08b-execution-compare', `${base}/compare?a=${executionId}&b=${executionId}`])
  pages.push(
    ['09-cases', `${base}/cases`],
    ['10-scripts', `${base}/scripts`],
    ['11-script-editor', `${base}/scripts/${scriptId}/edit`],
    ['12-approvals', `${base}/approvals`],
    ['13-bugs', `${base}/bugs`],
    ['14-knowledge', `${base}/knowledge`],
    ['15-requirements', `${base}/requirements`],
    ['16-contract', `${base}/contract`],
    ['17-reports', `${base}/reports`],
    ['18-settings', `${base}/settings`],
  )
  return pages
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function compareDirs(dirA, dirB) {
  const load = (dir) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).pages
  const a = load(dirA)
  const b = load(dirB)
  const byPage = (list) => new Map(list.map((item) => [item.page, item]))
  const left = byPage(a)
  const right = byPage(b)
  const names = [...new Set([...left.keys(), ...right.keys()])].sort()
  const changed = []
  for (const name of names) {
    const one = left.get(name)
    const two = right.get(name)
    if (!one || !two) changed.push(`${name} (only in ${one ? 'first' : 'second'} run)`)
    else if (one.sha256 !== two.sha256) changed.push(`${name} (${one.bytes} -> ${two.bytes} bytes)`)
  }
  console.log(`compared ${names.length} pages`)
  if (!changed.length) console.log('NO VISUAL CHANGE')
  else for (const line of changed) console.log(`CHANGED ${line}`)
  process.exitCode = changed.length ? 0 : 0
}

async function capture(outDir, seedFacts) {
  mkdirSync(outDir, { recursive: true })
  const pages = pagesFor(seedFacts)
  const browser = await chromium.launch({ channel: 'msedge', headless: true })
  const manifest = { theme, viewport: VIEWPORT, capturedAt: new Date().toISOString(), pages: [] }
  const problems = []
  try {
    const context = await browser.newContext({ viewport: VIEWPORT })
    const page = await context.newPage()
    // The workbench reads its theme from localStorage (`autotest-theme`).
    await page.addInitScript((mode) => {
      window.localStorage.setItem('autotest-theme', mode)
    }, theme)
    page.on('pageerror', (error) => problems.push(`pageerror: ${String(error).slice(0, 160)}`))
    page.on('console', (message) => {
      if (message.type() !== 'error') return
      const text = message.text()
      // Same benign case the walkthrough ignores: the editor's optional LSP socket.
      if (text.includes('/ws/lsp/')) return
      problems.push(`console: ${text.slice(0, 160)}`)
    })
    for (const [name, route] of pages) {
      await page.goto(BASE + route, { waitUntil: 'networkidle' })
      // Give charts/animations a beat, then wait for the page to stop moving.
      await page.waitForTimeout(400)
      const file = join(outDir, `${name}.png`)
      await page.screenshot({ path: file, fullPage: true })
      // A screenshot of an error banner is worse than no screenshot: record how
      // much text the page rendered and whether it says it failed to load.
      const facts = await page.evaluate(() => {
        const text = (document.body.innerText || '').replace(/\s+/g, ' ').trim()
        return {
          chars: text.length,
          failed:
            /接口不存在|加载失败|Cannot read|undefined is not|Internal Server Error|Failed to fetch/.test(text),
        }
      })
      if (facts.failed || facts.chars < 40) problems.push(`${name} looks broken (${JSON.stringify(facts)})`)
      manifest.pages.push({
        page: name,
        route,
        file: `${name}.png`,
        chars: facts.chars,
        bytes: existsSync(file) ? readFileSync(file).length : 0,
        sha256: existsSync(file) ? sha256(file) : '',
      })
      console.log(`shot ${name} ${route} (${facts.chars} chars)`)
    }
  } finally {
    await browser.close().catch(() => {})
  }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  if (problems.length) throw new Error(`pages did not render cleanly:\n  ${problems.join('\n  ')}`)
  return manifest
}

async function main() {
  if (compareMode) {
    const [dirA, dirB] = argv.slice(argv.indexOf('--compare') + 1)
    if (!dirA || !dirB) throw new Error('usage: --compare <dirA> <dirB>')
    compareDirs(dirA, dirB)
    return
  }
  if (!existsSync(BIN)) throw new Error(`missing binary: ${BIN} (cargo build -p autotest-core --locked)`)

  const outDir = flag('out', join(ROOT, theme))
  const servedUi = join(dirname(BIN), 'ui', 'dist')
  const uiDist = join(REPO, 'services', 'autotest', 'ui', 'dist')
  if (!existsSync(join(uiDist, 'index.html'))) {
    throw new Error('missing services/autotest/ui/dist — run `npm --prefix services/autotest/ui run build` first')
  }
  if (resolve(servedUi) !== resolve(uiDist)) {
    rmSync(servedUi, { recursive: true, force: true })
    mkdirSync(dirname(servedUi), { recursive: true })
    const { cpSync } = await import('node:fs')
    cpSync(uiDist, servedUi, { recursive: true })
  }

  rmSync(join(ROOT, 'data'), { recursive: true, force: true })
  mkdirSync(join(ROOT, 'data'), { recursive: true })
  const logPath = join(ROOT, 'service.log')
  const started = startService({
    bin: BIN,
    port: PORT,
    cwd: REPO,
    env: {
      ...process.env,
      AUTOTEST_DATA_DIR: join(ROOT, 'data'),
      AUTOTEST_SETTINGS_FILE: join(ROOT, 'settings.json'),
      AUTOTEST_PLATFORM_DB: join(ROOT, 'platform.db'),
    },
    logPath,
  })
  try {
    await waitHealthy()
    const seedFacts = await seed()
    const manifest = await capture(outDir, seedFacts)
    console.log(`SHOTS OK (${manifest.pages.length} pages) -> ${outDir}`)
  } finally {
    started.stop()
  }
}

main().catch((error) => {
  console.error(`SHOTS FAILED: ${String(error).slice(0, 400)}`)
  process.exit(1)
})
