import test from 'node:test'
import assert from 'node:assert/strict'
import { startPolling } from '../src/utils/polling.js'

function visibility(page, hidden) {
  page.hidden = hidden
  page.dispatchEvent(new Event('visibilitychange'))
}

test('visibility changes pause polling and resume once, without overlapping a slow request', async t => {
  const page = new EventTarget()
  const calls = []
  const poller = startPolling((_signal, mode) => calls.push(mode), 60000, page)
  t.after(poller.stop)
  visibility(page, true)
  visibility(page, false)
  assert.deepEqual(calls, ['initial'])
  await Promise.resolve()
  visibility(page, true)
  assert.equal(calls.length, 1)
  visibility(page, false)
  assert.deepEqual(calls, ['initial', 'silent'])
  poller.stop()
  visibility(page, false)
  assert.equal(calls.length, 2)
})

test('manual refresh supersedes a stale response, including a stale stop condition', async t => {
  const page = new EventTarget()
  const signals = []
  let finishFirst
  const poller = startPolling((signal, mode) => {
    signals.push(signal)
    if (mode === 'initial') return new Promise(resolve => { finishFirst = resolve })
  }, 60000, page)
  t.after(poller.stop)
  await poller.refresh()
  assert.equal(signals[0].aborted, true)
  finishFirst(false)
  await Promise.resolve()
  visibility(page, false)
  assert.equal(signals.length, 3)
  poller.stop()
  assert.equal(signals[2].aborted, true)
})

test('a terminal result prevents ticks on visibility or manual refresh', async () => {
  const page = new EventTarget()
  let calls = 0
  const poller = startPolling(() => { calls++; return false }, 60000, page)
  await Promise.resolve()
  visibility(page, false)
  await poller.refresh()
  assert.equal(calls, 1)
})
