/**
 * Unit tests for the locals assertions of `language-smoke-helpers.ts`,
 * `assertLocalsContainVariable` and `assertLocalsContainVariableWithValue`,
 * run against canned `ct/load-locals` responses instead of a live session,
 * and for its event-log assertion, `assertEventsPopulated`, run against
 * canned `ct/event-load` responses.
 *
 * Run with `just test-wdio-helpers` (Node's built-in test runner, with the
 * `tsx` loader WDIO itself uses). The file is not a `*.e2e.ts` spec, so WDIO
 * does not collect it.
 *
 * The helpers assert with the `expect` of `@wdio/globals`, which only works
 * once the WDIO runner has registered its implementation. Outside the runner
 * this file registers the same implementation, `expect-webdriverio`'s, with
 * `_setGlobal` (what the runner itself calls), so the helpers run unchanged.
 * `expect-webdriverio` is pinned in devDependencies to the exact version
 * `@wdio/globals` and `@wdio/runner` resolve, so this is the version the
 * specs assert with; move the pin with theirs.
 * The session is a stub whose `loadLocals` answers with a canned DAP result;
 * the bodies are trimmed copies of what CodeTracer's DAP server returned for
 * the Solidity FlowTest fixture, as in `locals.test.ts`. For the event log
 * the stub's `loadEvents` answers instead, with bodies of the shape the
 * replay server gives `ct/event-load` (`events`, `content`, `markers`,
 * `total`, `unfilteredTotal`, `indexAtTick`).
 */
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { _setGlobal } from '@wdio/globals'
import { expect as wdioExpect } from 'expect-webdriverio'
import type { DapResult } from './dap-client'
import type { DebugSession } from '../page-objects'
import {
  assertEventsPopulated,
  assertLocalsContainVariable,
  assertLocalsContainVariableWithValue,
} from './language-smoke-helpers'

before(() => {
  _setGlobal('expect', wdioExpect, false)
})

/** The failure an assertion reports when no local is named exactly "a". */
const NO_LOCAL_A = /no local named 'a' is listed/

/** The failure an assertion reports when the request itself failed. */
const REQUEST_FAILED = /expect\(received\)\.toBe\(expected\)/

/** A session stub whose `ct/load-locals` request answers `result`. */
function sessionAnswering(result: DapResult): DebugSession {
  return { loadLocals: async () => result } as unknown as DebugSession
}

/** A `ct/load-locals` entry as the DAP server sends it, trimmed to the fields read. */
function local(expression: string, value: Record<string, string>): Record<string, unknown> {
  const blank = { i: '', r: '', text: '', f: '', c: '' }
  return { address: -1, expression, value: { ...blank, ...value, kind: 7 } }
}

/** Stopped in compute() at `a = 10`: every local of the function is listed. */
const IN_COMPUTE = {
  locals: [
    local('storedA', { r: '0xa' }),
    local('result', { i: '0' }),
    local('b', { i: '20' }),
    local('a', { i: '10' }),
  ],
}

/** Only names that contain the letter `a`, and a value `10` held by `b`. */
const NO_A = {
  locals: [
    local('storedA', { r: '0xa' }),
    local('result', { i: '0' }),
    local('b', { i: '10' }),
  ],
}

// ---- assertLocalsContainVariable ----

test('assertLocalsContainVariable fails for "a" on an empty locals response', async () => {
  const empty = { locals: [] }
  assert.ok(JSON.stringify(empty).includes('a'), 'precondition: the serialized response contains an "a"')
  await assert.rejects(
    assertLocalsContainVariable(sessionAnswering({ ok: true, data: empty }), 'a', 'Solidity'),
    NO_LOCAL_A,
  )
})

test('assertLocalsContainVariable fails for "a" when only longer names contain it', async () => {
  await assert.rejects(
    assertLocalsContainVariable(sessionAnswering({ ok: true, data: NO_A }), 'a', 'Solidity'),
    NO_LOCAL_A,
  )
})

test('assertLocalsContainVariable passes when a local is named exactly "a"', async () => {
  await assertLocalsContainVariable(sessionAnswering({ ok: true, data: IN_COMPUTE }), 'a', 'Solidity')
})

test('assertLocalsContainVariable fails when the request failed', async () => {
  await assert.rejects(
    assertLocalsContainVariable(sessionAnswering({ ok: false, error: 'no active debug session' }), 'a', 'Solidity'),
    REQUEST_FAILED,
  )
})

// ---- assertLocalsContainVariableWithValue ----

test('assertLocalsContainVariableWithValue fails for "a" = "10" on an empty locals response', async () => {
  await assert.rejects(
    assertLocalsContainVariableWithValue(sessionAnswering({ ok: true, data: { locals: [] } }), 'a', '10', 'Solidity'),
    NO_LOCAL_A,
  )
})

test('assertLocalsContainVariableWithValue fails when "10" is the value of another local', async () => {
  await assert.rejects(
    assertLocalsContainVariableWithValue(sessionAnswering({ ok: true, data: NO_A }), 'a', '10', 'Solidity'),
    NO_LOCAL_A,
  )
})

test('assertLocalsContainVariableWithValue fails when the value only occurs elsewhere in the payload', async () => {
  // `a` is listed with 1; "10" appears only as another local's value
  // (`b`), and the "0" of `result` and `0xa` would satisfy a "0" search.
  const aIsOne = { locals: [local('a', { i: '1' }), local('b', { i: '10' }), local('result', { i: '0' })] }
  await assert.rejects(
    assertLocalsContainVariableWithValue(sessionAnswering({ ok: true, data: aIsOne }), 'a', '10', 'Solidity'),
    /local 'a' displays '1', not '[01]+'/,
  )
  await assert.rejects(
    assertLocalsContainVariableWithValue(sessionAnswering({ ok: true, data: aIsOne }), 'a', '0', 'Solidity'),
    /local 'a' displays '1', not '[01]+'/,
  )
})

test('assertLocalsContainVariableWithValue compares the whole displayed value, not a part of it', async () => {
  await assert.rejects(
    assertLocalsContainVariableWithValue(sessionAnswering({ ok: true, data: IN_COMPUTE }), 'a', '1', 'Solidity'),
    /local 'a' displays '10', not '1'/,
  )
})

test('assertLocalsContainVariableWithValue passes when "a" displays exactly "10"', async () => {
  await assertLocalsContainVariableWithValue(sessionAnswering({ ok: true, data: IN_COMPUTE }), 'a', '10', 'Solidity')
})

test('assertLocalsContainVariableWithValue fails when the request failed', async () => {
  await assert.rejects(
    assertLocalsContainVariableWithValue(sessionAnswering({ ok: false, error: 'timeout' }), 'a', '10', 'Solidity'),
    REQUEST_FAILED,
  )
})

// ---- assertEventsPopulated ----

/** The failure the assertion reports when the response lists no event. */
const EMPTY_EVENT_LOG = /the event log is empty: the ct\/event-load response lists no events/

/** A session stub whose `ct/event-load` request answers `result`. */
function sessionLoadingEvents(result: DapResult): DebugSession {
  return { loadEvents: async () => result } as unknown as DebugSession
}

/** The `read_args` event's content: the call data of `fund(2)`. */
const READ_ARGS = '0xca1d209d0000000000000000000000000000000000000000000000000000000000000002'

/**
 * The `ct/event-load` response for a log of three events, shaped like the
 * first three of the Stylus fund fixture's recorded event stream: its
 * `ProgramEvent` rows are trimmed to the fields shown.
 */
const THREE_EVENTS = {
  events: [
    { kind: 13, metadata: 'msg_reentrant', content: '0', eventIndex: 0 },
    { kind: 13, metadata: 'pay_for_memory_grow', content: '', eventIndex: 1 },
    { kind: 13, metadata: 'read_args', content: READ_ARGS, eventIndex: 2 },
  ],
  content: `0\n\n${READ_ARGS}`,
  markers: [],
  total: 3,
  unfilteredTotal: 3,
  indexAtTick: -1,
}

test('assertEventsPopulated fails on an empty event log', async () => {
  const empty = { events: [], total: 0 }
  assert.ok(JSON.stringify(empty).length > 2, 'precondition: the serialized response is longer than "{}"')
  await assert.rejects(assertEventsPopulated(sessionLoadingEvents({ ok: true, data: empty })), EMPTY_EVENT_LOG)
})

test('assertEventsPopulated fails on the replay server\'s whole answer for a log with no events', async () => {
  // Every key `ct/event-load` answers with, for a trace that recorded no event.
  const none = { events: [], content: '', markers: [], total: 0, unfilteredTotal: 0, indexAtTick: -1 }
  await assert.rejects(assertEventsPopulated(sessionLoadingEvents({ ok: true, data: none })), EMPTY_EVENT_LOG)
})

test('assertEventsPopulated passes when the response lists events', async () => {
  await assertEventsPopulated(sessionLoadingEvents({ ok: true, data: THREE_EVENTS }))
})

test('assertEventsPopulated fails when the request succeeded without a response body', async () => {
  await assert.rejects(
    assertEventsPopulated(sessionLoadingEvents({ ok: true })),
    /the ct\/event-load request returned no response body/,
  )
})

test('assertEventsPopulated fails when the response has no events list', async () => {
  // What `ct/event-load` answers with `indexOnly`: the sizes, no rows.
  await assert.rejects(
    assertEventsPopulated(sessionLoadingEvents({ ok: true, data: { total: 3, unfilteredTotal: 3, indexAtTick: -1 } })),
    /the ct\/event-load response has no events list/,
  )
})

test('assertEventsPopulated fails when the request failed, naming its error', async () => {
  await assert.rejects(
    assertEventsPopulated(sessionLoadingEvents({ ok: false, error: 'DAP request timeout' })),
    /the ct\/event-load request failed: DAP request timeout/,
  )
})
