/**
 * 源码契约层。Vue SFC 不能在 Node 里直接渲染（没有 vitest / @vue/test-utils），
 * 所以这里对关键文本做精确断言——锁的是两条刚修完的回归点。
 *
 * 断言刻意写到"行内容"级别：换成宽松的 contains 就抓不到回退。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const ROUTER = new URL('../src/router/index.ts', import.meta.url)
const PROJECT_LAYOUT = new URL('../src/views/ProjectLayout.vue', import.meta.url)
const HOME = new URL('../src/views/Home.vue', import.meta.url)

const read = (url) => readFileSync(url, 'utf8')

test('router：/ 与 /project/:projectId 都在，且 ProjectLayout 挂在后者上', () => {
  const src = read(ROUTER)

  assert.match(src, /^ {6}path: '\/',$/m, 'Home 路由 / 必须存在')
  assert.match(src, /^ {6}path: '\/project\/:projectId',$/m, '项目路由必须存在')

  // /project/:projectId 后面紧跟 ProjectLayout 的懒加载，中间不许插别的
  assert.match(
    src,
    /^ {6}path: '\/project\/:projectId',\n {6}component: \(\) => import\('@\/views\/ProjectLayout\.vue'\),$/m,
    'ProjectLayout 必须挂在 /project/:projectId 上（紧跟其后，中间不许插别的）',
  )
})

test('router：项目根路径的 redirect 用函数式，才能替换 :projectId', () => {
  const src = read(ROUTER)

  // 字符串 redirect 会把 :projectId 当字面量，点项目卡就落到空白页
  assert.match(src, /redirect: \(to\) => `\/project\/\$\{to\.params\.projectId\}\/pipeline`,/)
  assert.doesNotMatch(
    src,
    /redirect: '\/project\/:projectId/,
    '字符串式 redirect 会把占位符原样留在 URL 上',
  )
})

test('router：字面占位符 :projectId 的保护守卫还在', () => {
  const src = read(ROUTER)
  assert.match(src, /pid === ':projectId' \|\| pid\.trim\(\) === ''/)
})

test('ProjectLayout：缺失项目分支存在，且不再渲染裸 {{ projectId }}', () => {
  const src = read(PROJECT_LAYOUT)

  assert.match(
    src,
    /当前数据目录里不存在/,
    '项目不存在提示必须保留（否则缺失项目变成白屏）',
  )

  // 修的就是这一步：空 projectId 会渲染成空白/undefined，必须走占位符
  assert.match(
    src,
    /\{\{ projectId \|\| '未指定' \}\}/,
    "必须渲染 {{ projectId || '未指定' }}",
  )

  assert.doesNotMatch(
    src,
    /font-mono text-xs">\{\{\s*projectId\s*\}\}</,
    '不允许再出现裸 {{ projectId }}',
  )
})

test('Home：createProject 在 unshift 之后 await loadProjects()', () => {
  const src = read(HOME)

  // 从 unshift 起，取同一函数体内最多 8 行看收口——不允许多行匹配跨到别的分支去
  const anchor = src.indexOf('projects.value.unshift(created)')
  assert.notEqual(anchor, -1, 'createProject 必须先 unshift 新建的项目')

  const window = src
    .slice(anchor)
    .split('\n')
    .slice(0, 8)
    .join('\n')

  assert.match(
    window,
    /^ {4}await loadProjects\(\)$/m,
    'unshift 之后几行内必须以 await loadProjects() 收口，列表与统计才对齐后端',
  )
  assert.doesNotMatch(
    window,
    /^ {2}onMounted/,
    '窗口不能滑到 onMounted 里那条 loadProjects()（那是假绿）',
  )
})

test('Home：没有有效 id 时不得 unshift（否则点进去是 /project/undefined）', () => {
  const src = read(HOME)

  // createdProject 必须兼容 project / data / 扁平三种返回形状
  assert.match(src, /payload\?\.project \?\? payload\?\.data \?\? payload/)
  assert.match(src, /const id = p\.id \?\? p\.projectId \?\? p\.project_id/)

  const guardAt = src.indexOf("if (!created)")
  const unshiftAt = src.indexOf('projects.value.unshift(created)')
  assert.ok(
    guardAt !== -1 && unshiftAt !== -1 && guardAt < unshiftAt,
    '无 id 的守卫必须在 unshift 之前',
  )
})
