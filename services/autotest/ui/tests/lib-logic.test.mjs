/**
 * 纯逻辑层契约。直接用 node:test 跑 src/lib 下的零依赖模块（Node 的 TS
 * type-stripping 足够，这些文件只 import 类型或什么都不 import）。
 *
 * 口径与页面共用：这些断言锁的是"用户看得见的判断"，不是实现细节。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { batchOutcomeSummary } from '../src/lib/batchOutcome.ts'
import { executionIdOfBug, isExecutionBug } from '../src/lib/bugOrigin.ts'
import { matchesCaseQuery } from '../src/lib/caseSearch.ts'
import { failedSteps, cycleIndex } from '../src/lib/failJump.ts'
import { edgeIndex, neighborIndex } from '../src/lib/historyNav.ts'
import { CASE_STATUS, labelOf, looksLikeRawEnum, styleOf } from '../src/lib/status.ts'

test('batchOutcomeSummary：全成功才报 ok，且动词/名词随 kind 变', () => {
  assert.deepEqual(batchOutcomeSummary('execute', 3, 0), {
    ok: true,
    text: '已为 3 个运行投递执行',
  })
  assert.deepEqual(batchOutcomeSummary('report', 2, 0), {
    ok: true,
    text: '已为 2 个运行生成报告',
  })
})

test('batchOutcomeSummary：部分失败必须 ok=false（不能让人以为全投上了）', () => {
  const partial = batchOutcomeSummary('execute', 3, 1)
  assert.equal(partial.ok, false)
  assert.equal(partial.text, '已投递执行 2 个，1 个没成功')

  const allFailed = batchOutcomeSummary('report', 3, 3)
  assert.equal(allFailed.ok, false)
  assert.equal(allFailed.text, '选中的 3 个运行都没能生成')
})

test('matchesCaseQuery：空查询不过滤，多词是 AND 且可跨字段', () => {
  const c = { id: 7, name: '高负载冒烟', module: '发动机', tags: ['smoke', 'p0'] }
  assert.equal(matchesCaseQuery(c, ''), true)
  assert.equal(matchesCaseQuery(c, '   '), true)
  assert.equal(matchesCaseQuery(c, '高 发动机'), true)
  assert.equal(matchesCaseQuery(c, '高 不存在的词'), false)
  assert.equal(matchesCaseQuery(c, 'SMOKE'), true, '大小写不敏感')
  assert.equal(matchesCaseQuery(c, '7'), true, '用例号也参与匹配')
})

test('executionIdOfBug：只有 execution: 前缀才认成执行来源', () => {
  assert.equal(executionIdOfBug({ run_id: 'execution:42' }), 42)
  assert.equal(executionIdOfBug({ last_run_id: 'execution:9', run_id: 'execution:3' }), 9)
  assert.equal(isExecutionBug({ run_id: 'execution:1' }), true)

  // 纯工作流运行 id 不能被误认成执行号
  assert.equal(executionIdOfBug({ run_id: 'wf_abc' }), 0)
  assert.equal(isExecutionBug({ run_id: 'wf_abc' }), false)
  // 没有前缀时，裸数字 repro 也不算（运行维度行号会撞车）
  assert.equal(executionIdOfBug({ run_id: 'wf_abc', repro: '13' }), 0)
  assert.equal(executionIdOfBug(null), 0)
  assert.equal(executionIdOfBug(undefined), 0)
})

test('failedSteps：status !== pass 才算失败（skip/running 也要看一眼）', () => {
  const steps = [
    { id: 'a', status: 'pass' },
    { id: 'b', status: 'fail' },
    { id: 'c', status: 'skip' },
    { id: 'd', status: 'running' },
  ]
  assert.deepEqual(
    failedSteps(steps).map((s) => s.id),
    ['b', 'c', 'd'],
  )
})

test('cycleIndex：环形跳转，空集合给 -1，越界归 0', () => {
  assert.equal(cycleIndex(0, 0), -1)
  assert.equal(cycleIndex(0, 1), 0)
  assert.equal(cycleIndex(0, 3), 1)
  assert.equal(cycleIndex(2, 3), 0, '末尾回到第一条')
  assert.equal(cycleIndex(-1, 3), 0)
  assert.equal(cycleIndex(9, 3), 0)
  assert.equal(cycleIndex(1.5, 3), 0, '非整数归 0 而不是算出半个下标')
})

test('neighborIndex：到边界停住不绕回，空表原样返回', () => {
  assert.equal(neighborIndex(1, 3, -1), 0)
  assert.equal(neighborIndex(0, 3, -1), 0, '第一条再往上停住')
  assert.equal(neighborIndex(2, 3, 1), 2, '最后一条再往下停住')
  assert.equal(neighborIndex(-1, 3, 1), 0)
  assert.equal(neighborIndex(5, 0, 1), 5, 'count<=0 时不做假设')
})

test('edgeIndex：Home/End 给首末下标，空表 -1', () => {
  assert.equal(edgeIndex(0, 'first'), -1)
  assert.equal(edgeIndex(0, 'last'), -1)
  assert.equal(edgeIndex(4, 'first'), 0)
  assert.equal(edgeIndex(4, 'last'), 3)
})

test('status：未映射的裸枚举照原样显示，空值给占位符', () => {
  assert.deepEqual(styleOf(CASE_STATUS, ''), { label: '—', tone: 'neutral' })
  assert.deepEqual(styleOf(CASE_STATUS, null), { label: '—', tone: 'neutral' })
  assert.equal(styleOf(CASE_STATUS, 'unknown_status').label, 'unknown_status')
  assert.equal(styleOf(CASE_STATUS, 'unknown_status').tone, 'neutral')

  assert.equal(labelOf(CASE_STATUS, 'some_enums_value', '兜底'), 'some_enums_value')
  assert.equal(labelOf(CASE_STATUS, '  ', '兜底'), '兜底')
})

test('looksLikeRawEnum：只为抓漏了映射的裸英文枚举', () => {
  assert.equal(looksLikeRawEnum('pass'), true)
  assert.equal(looksLikeRawEnum('  not_run  '), true)
  assert.equal(looksLikeRawEnum('产品缺陷'), false)
  assert.equal(looksLikeRawEnum(''), false)
  assert.equal(looksLikeRawEnum('two words'), false)
})
