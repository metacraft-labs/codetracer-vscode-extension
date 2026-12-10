/**
 * Unit tests for `event-log.ts`, the row count WDIO specs use to check that a
 * `ct/event-load` response shows a populated event log.
 *
 * Run with `just test-wdio-helpers` (Node's built-in test runner, with the
 * `tsx` loader WDIO itself uses). The file is not a `*.e2e.ts` spec, so WDIO
 * does not collect it. No mocks: the functions are pure. The response bodies
 * have the keys CodeTracer's replay server answers `ct/event-load` with; the
 * event rows are shaped like the first events of the Stylus fund fixture's
 * recorded event stream, trimmed to the fields shown.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { eventLogMismatch, listEvents } from './event-log'

const MSG_REENTRANT = { kind: 13, metadata: 'msg_reentrant', content: '0', eventIndex: 0 }
const PAY_FOR_MEMORY_GROW = { kind: 13, metadata: 'pay_for_memory_grow', content: '', eventIndex: 1 }

/** The response for a log of two events. */
const TWO_EVENTS = {
  events: [MSG_REENTRANT, PAY_FOR_MEMORY_GROW],
  content: '0\n',
  markers: [],
  total: 2,
  unfilteredTotal: 2,
  indexAtTick: -1,
}

/** The response for a trace that recorded no event: every key, no row. */
const NO_EVENTS = { events: [], content: '', markers: [], total: 0, unfilteredTotal: 0, indexAtTick: -1 }

// ---- listEvents ----

test('listEvents lists the rows of the events array, in response order', () => {
  assert.deepEqual(listEvents(TWO_EVENTS), [MSG_REENTRANT, PAY_FOR_MEMORY_GROW])
})

test('the empty log lists no rows, although its JSON is far longer than "{}"', () => {
  assert.ok(JSON.stringify(NO_EVENTS).length > 2, 'precondition: the vacuous length check passes here')
  assert.deepEqual(listEvents(NO_EVENTS), [])
  assert.deepEqual(listEvents({ events: [], total: 0 }), [])
})

test('listEvents skips entries that are not objects', () => {
  assert.deepEqual(listEvents({ events: [null, 7, 'read_args', [MSG_REENTRANT], MSG_REENTRANT] }), [MSG_REENTRANT])
})

test('malformed responses list no rows rather than throwing', () => {
  for (const response of [undefined, null, 'events', 42, [], [MSG_REENTRANT], {}, { events: 'x' }, { events: null }]) {
    assert.deepEqual(listEvents(response), [], `response ${JSON.stringify(response)}`)
  }
})

// ---- eventLogMismatch ----

test('eventLogMismatch accepts a response that lists an event', () => {
  assert.equal(eventLogMismatch({ ok: true, data: TWO_EVENTS }), undefined)
  assert.equal(eventLogMismatch({ ok: true, data: { events: [PAY_FOR_MEMORY_GROW] } }), undefined)
})

test('eventLogMismatch reports an empty log with the total the response gives', () => {
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: [], total: 0 } }),
    'the event log is empty: the ct/event-load response lists no events (total: 0)',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: NO_EVENTS }),
    'the event log is empty: the ct/event-load response lists no events (total: 0)',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: [] } }),
    'the event log is empty: the ct/event-load response lists no events',
  )
})

test('eventLogMismatch counts rows, not the total the response claims', () => {
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: [], total: 12 } }),
    'the event log is empty: the ct/event-load response lists no events (total: 12)',
  )
})

test('eventLogMismatch does not count entries that are not objects', () => {
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: [null, 'read_args'], total: 2 } }),
    'the event log is empty: the ct/event-load response lists no events (2 entries in events, none an object; total: 2)',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: [[MSG_REENTRANT]] } }),
    'the event log is empty: the ct/event-load response lists no events (1 entry in events, none an object)',
  )
})

test('eventLogMismatch reports a request that failed, with its error', () => {
  assert.equal(
    eventLogMismatch({ ok: false, error: 'DAP request timeout' }),
    'the ct/event-load request failed: DAP request timeout',
  )
  assert.equal(eventLogMismatch({ ok: false }), 'the ct/event-load request failed: no error was reported')
  assert.equal(eventLogMismatch(undefined), 'the ct/event-load request failed: no error was reported')
})

test('eventLogMismatch reports a request that succeeded without a body', () => {
  for (const data of [undefined, null]) {
    assert.equal(
      eventLogMismatch({ ok: true, data }),
      'the ct/event-load request returned no response body, so it lists no events',
    )
  }
})

test('eventLogMismatch reports a body without an events list, naming what it is', () => {
  // The answer to `indexOnly`: the sizes, no rows.
  assert.equal(
    eventLogMismatch({ ok: true, data: { total: 3, unfilteredTotal: 3, indexAtTick: -1 } }),
    'the ct/event-load response has no events list; it is an object with the keys total, unfilteredTotal, indexAtTick',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: 'msg_reentrant' } }),
    'the ct/event-load response has no events list; it is an object with the keys events',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: {} }),
    'the ct/event-load response has no events list; it is an empty object',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: [MSG_REENTRANT] }),
    'the ct/event-load response has no events list; it is an array of 1 entry',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: [] }),
    'the ct/event-load response has no events list; it is an array of 0 entries',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: 'events' }),
    'the ct/event-load response has no events list; it is "events"',
  )
})

test('eventLogMismatch quotes no more than an excerpt of a long value', () => {
  const longBody = eventLogMismatch({ ok: true, data: 'x'.repeat(500) }) ?? ''
  assert.match(longBody, /^the ct\/event-load response has no events list; it is "x{79}\.\.\.$/)
  const longTotal = eventLogMismatch({ ok: true, data: { events: [], total: 'y'.repeat(500) } }) ?? ''
  assert.match(longTotal, /\(total: "y{79}\.\.\.\)$/)
})

test('eventLogMismatch never throws on a value JSON cannot represent', () => {
  assert.equal(
    eventLogMismatch({ ok: true, data: 12n }),
    'the ct/event-load response has no events list; it is 12',
  )
  assert.equal(
    eventLogMismatch({ ok: true, data: { events: [], total: 12n } }),
    'the event log is empty: the ct/event-load response lists no events (total: 12)',
  )
})
