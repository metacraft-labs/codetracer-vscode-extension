/**
 * Pure helpers for reading a `ct/event-load` response in WDIO specs.
 *
 * A spec that checks that the event log is populated must count the event
 * rows the response lists. Measuring the serialized response instead is
 * vacuous: CodeTracer's replay server answers `ct/event-load` with an object
 * of several keys -- `events` (the rows), `content`, `markers`, `total`,
 * `unfilteredTotal` and `indexAtTick` -- whose JSON is far longer than `{}`
 * when `events` is empty. These helpers exist so that no spec has a reason to
 * do that.
 *
 * Sent without a window (`start`, `count`), as `loadEvents` sends it, the
 * request answers the first 20 events of the log in `events` and the size of
 * the whole log in `total`. The functions take `unknown` and never throw on an
 * unexpected shape: a malformed response lists no events, which a caller's
 * assertion then reports.
 */
import type { DapResult } from './dap-client'

/** A JSON object: neither `null` nor an array. */
type JsonObject = Record<string, unknown>

/**
 * The event rows a `ct/event-load` response body lists, in response order:
 * the entries of its `events` array that are objects. Any other entry
 * (`null`, a number, a string, an array) is not an event row and is skipped,
 * so it never counts towards a populated log. A body without an `events`
 * array lists no rows.
 */
export function listEvents(response: unknown): JsonObject[] {
  const events = isObject(response) ? response.events : undefined
  return Array.isArray(events) ? events.filter(isObject) : []
}

/**
 * Why a `ct/event-load` result does not show a populated event log, or
 * `undefined` when it does: the request succeeded and its response lists at
 * least one event row (`listEvents`).
 *
 * The reason says what the result held instead -- the request's error, no
 * body, the keys of a body without an `events` list, or the `total` of an
 * empty one -- so a failing assertion shows it.
 */
export function eventLogMismatch(result: DapResult | undefined): string | undefined {
  if (!result?.ok) {
    return `the ct/event-load request failed: ${result?.error ?? 'no error was reported'}`
  }
  const body: unknown = result.data
  if (body === undefined || body === null) {
    return 'the ct/event-load request returned no response body, so it lists no events'
  }
  if (!isObject(body) || !Array.isArray(body.events)) {
    return `the ct/event-load response has no events list; it is ${describe(body)}`
  }
  if (listEvents(body).length === 0) {
    return `the event log is empty: the ct/event-load response lists no events${emptyLogDetails(body, body.events)}`
  }
  return undefined
}

/** Whether `value` is a JSON object: neither `null` nor an array. */
function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The longest excerpt of a value a message quotes. */
const EXCERPT_LENGTH = 80

/**
 * A response body that has no `events` list, as a failure message names it:
 * an object by its keys (what it does carry), an array by its length, any
 * other value by an excerpt of its JSON.
 */
function describe(body: unknown): string {
  if (Array.isArray(body)) {
    return `an array of ${entries(body.length)}`
  }
  if (isObject(body)) {
    const keys = Object.keys(body)
    return keys.length === 0 ? 'an empty object' : `an object with the keys ${keys.join(', ')}`
  }
  return excerpt(body)
}

/**
 * What an empty log's failure message adds: how many `events` entries were
 * skipped as not being rows, and the `total` the response reports, when it
 * reports one. Empty when there is neither.
 */
function emptyLogDetails(body: JsonObject, events: unknown[]): string {
  const details: string[] = []
  if (events.length > 0) {
    details.push(`${entries(events.length)} in events, none an object`)
  }
  if (body.total !== undefined) {
    details.push(`total: ${excerpt(body.total)}`)
  }
  return details.length === 0 ? '' : ` (${details.join('; ')})`
}

/** `count` entries, in words: "1 entry", "2 entries". */
function entries(count: number): string {
  return count === 1 ? '1 entry' : `${count} entries`
}

/**
 * `value`'s JSON, cut to `EXCERPT_LENGTH` characters. A value JSON cannot
 * represent (a BigInt, a function) is shown as `String` shows it, so this
 * never throws.
 */
function excerpt(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH)}...` : text
}
