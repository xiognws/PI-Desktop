/**
 * `lib/host.ts` is a pass-through, not a decoder.
 *
 * Envelope peeling lives in one place: the workbench preload
 * (`electron/preload/autotest.ts`) strips the IPC `Result` envelope and the
 * extra host envelope, because a sandboxed preload cannot share a module and
 * every page-side call goes through it. A page that peeled again would strip a
 * payload's own fields a second time — the same class of bug in reverse.
 *
 * So these tests pin the other half of that contract: whatever the bridge
 * resolves, the page sees it unchanged; an absent bridge answers `null` so the
 * caller keeps its `/api` fallback; and a bridge without `knowledge` is not a
 * knowledge bridge.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  hasKnowledgeBridge,
  hostRead,
  hostWrite,
  knowledgeRead,
  knowledgeWrite,
} from '../src/lib/host.ts'

function setBridge(bridge) {
  Object.defineProperty(globalThis, 'autotestHost', {
    value: bridge,
    configurable: true,
    writable: true,
  })
}

function clearBridge() {
  delete globalThis.autotestHost
}

test('bridge values pass through unchanged', async () => {
  setBridge({
    read: async () => ({ projects: [{ id: 'p1' }] }),
    write: async () => ({ id: 'p2', name: 'Created' }),
    knowledge: async () => ({ documents: [] }),
  })
  try {
    assert.deepEqual(await hostRead('autotest.projects.list'), { projects: [{ id: 'p1' }] })
    assert.deepEqual(await hostWrite('autotest.projects.create', { name: 'Created' }), {
      id: 'p2',
      name: 'Created',
    })
    assert.deepEqual(await knowledgeRead('knowledge.documents.list'), { documents: [] })
    assert.deepEqual(await knowledgeWrite('knowledge.records.save', {}), { documents: [] })
  } finally {
    clearBridge()
  }
})

test('no bridge -> null so callers keep their /api fallback', () => {
  clearBridge()
  assert.equal(hostRead('autotest.projects.list'), null)
  assert.equal(hostWrite('autotest.projects.create', {}), null)
  assert.equal(knowledgeRead('knowledge.documents.list'), null)
  assert.equal(knowledgeWrite('knowledge.records.save', {}), null)
})

test('a bridge without knowledge is not a knowledge bridge', () => {
  setBridge({ read: async () => ({}), write: async () => ({}) })
  try {
    assert.equal(hasKnowledgeBridge(), false)
    assert.equal(knowledgeRead('knowledge.documents.list'), null)
  } finally {
    clearBridge()
  }
  setBridge({ knowledge: async () => ({}) })
  try {
    assert.equal(hasKnowledgeBridge(), true)
  } finally {
    clearBridge()
  }
})
