/**
 * Hand-written `ct/updated-flow` bodies for the unit tests of the flow
 * helpers (`flow-at-stop.test.ts`, `language-smoke-suite.test.ts`). They
 * have the shape of the replay server's `FlowUpdate` (codetracer
 * `src/db-backend/src/task.rs`), trimmed to the fields `checkFlowAtStop`
 * (`flow-at-stop.ts`) reads.
 */

/**
 * The `FlowUpdate` of call `key` of `functionName`, in the file `path`: the
 * call begins at step `rrTicks`, and its steps visit `lines` in order, one
 * step per line.
 */
export function flowUpdate(path: string, functionName: string, key: string, rrTicks: number, lines: number[]): any {
  const location = { path, line: lines[0], functionName, key, rrTicks }
  return {
    location,
    viewUpdates: [{ location, steps: lines.map((position, i) => ({ position, rrTicks: rrTicks + i })) }],
    error: false,
    errorMessage: '',
    finished: true,
    mode: 'call',
  }
}
