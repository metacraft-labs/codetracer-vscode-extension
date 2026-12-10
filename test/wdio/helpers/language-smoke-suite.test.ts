/**
 * Unit tests for the suite `defineLanguageSmokeTests` generates
 * (`language-smoke-helpers.ts`): each per-language smoke suite checks, after
 * its step test, that the flow of the current stop loads. The check is
 * `assertFlowLoads`, the WDIO counterpart of Playwright's
 * `assertFlowValueVisible`: DAP `ct/load-flow` at the current stop, failing
 * unless its `ct/updated-flow` event arrives and the flow belongs to that
 * stop (`flow-at-stop.ts`).
 *
 * Run with `just test-wdio-helpers` (Node's built-in test runner, with the
 * `tsx` loader WDIO itself uses). The file is not a `*.e2e.ts` spec, so WDIO
 * does not collect it. Outside the WDIO runner:
 *
 *   - while a suite is defined, Mocha's `describe`, `it` and hooks are
 *     recorders that keep each test's title and body (`defineSuites`). The
 *     smoke specs themselves are loaded that way, so the suites checked, and
 *     the flow test run below, are the ones `just test-wdio-smoke-langs` runs;
 *   - `expect` is `expect-webdriverio`'s, registered as in
 *     `language-smoke-helpers.test.ts`;
 *   - `browser.executeWorkbench` runs its callback the way
 *     wdio-vscode-service runs it in the extension host (`runWorkbenchIn`),
 *     against `FakeExtensionHost`: one CodeTracer debug session, stopped at a
 *     known place, whose adapter reports the stop on `ct/complete-move` and
 *     answers `ct/load-flow` by sending a flow on `ct/updated-flow` before
 *     acknowledging the request, as CodeTracer's replay server does. Like the
 *     extension's `registerPanelOverride` seam, the fake hands every adapter
 *     event to every observer. A generated flow test therefore runs the real
 *     `DebugSession`, `dap-client` and `assertFlowAtCurrentStop` code.
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { _setGlobal } from '@wdio/globals'
import { expect as wdioExpect } from 'expect-webdriverio'
import { installMoveTracker } from './dap-client'
import type { StopLocation } from './flow-at-stop'
import { flowUpdate } from './flow-fixtures'
import { defineLanguageSmokeTests, type LanguageSmokeConfig } from './language-smoke-helpers'

before(() => {
  _setGlobal('expect', wdioExpect, false)
})

// ---- Defining suites outside Mocha ----

/** A test a suite registered: its title, and its body (none when pending). */
interface DefinedTest {
  title: string
  body?: () => unknown
}

/** A `describe` block a suite definition registered, with its tests in order. */
interface DefinedSuite {
  title: string
  tests: DefinedTest[]
}

const MOCHA_HOOKS = ['before', 'after', 'beforeEach', 'afterEach'] as const

/**
 * Run `define` (a `defineLanguageSmokeTests` call, or loading a spec that
 * makes one) with Mocha's `describe`, `it` and hooks replaced by recorders,
 * and return the suites it registered. Hooks are ignored: what is checked is
 * which tests a suite has, in which order, and what they run.
 */
async function defineSuites(define: () => unknown): Promise<DefinedSuite[]> {
  const g = globalThis as Record<string, unknown>
  const saved = ['describe', 'it', ...MOCHA_HOOKS].map((name) => [name, g[name]] as const)
  const suites: DefinedSuite[] = []
  let current: DefinedSuite | undefined
  g.describe = (title: string, body: () => void) => {
    const enclosing = current
    current = { title, tests: [] }
    suites.push(current)
    try {
      body()
    } finally {
      current = enclosing
    }
  }
  g.it = (title: string, body?: () => unknown) => {
    if (!current) {
      throw new Error(`it('${title}') was called outside a describe block`)
    }
    current.tests.push({ title, body })
  }
  for (const hook of MOCHA_HOOKS) {
    g[hook] = () => undefined
  }
  try {
    await define()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete g[name]
      } else {
        g[name] = value
      }
    }
  }
  return suites
}

// ---- Which tests a suite has ----

/** The title of the flow test of every generated suite. */
const FLOW_TEST = 'loads flow at the current stop'

/** The title of the generated step test (`assertStepWorks`). */
const STEP_TEST = /^can step-(over|in) and remain in the trace$/

/**
 * What keeps `suite` from checking flow after its step test, or `undefined`
 * when it does: when it has a runnable test titled `FLOW_TEST` after its step
 * test. A pending flow test (`flowUnsupported`) is a gap too, unless
 * `mayBePending`: its spec is listed in `FLOW_UNSUPPORTED_SPECS`.
 */
function flowCheckGap(suite: DefinedSuite, mayBePending = false): string | undefined {
  const titles = suite.tests.map((t) => t.title)
  const step = titles.findIndex((title) => STEP_TEST.test(title))
  const flow = titles.findIndex((title) => title.startsWith(FLOW_TEST))
  if (step < 0) {
    return `it has no step test: ${JSON.stringify(titles)}`
  }
  if (flow < 0) {
    return `it has no '${FLOW_TEST}' test: ${JSON.stringify(titles)}`
  }
  if (!suite.tests[flow].body && !mayBePending) {
    return `its flow test is pending: '${titles[flow]}'`
  }
  if (flow < step) {
    return `its flow test runs before its step test: ${JSON.stringify(titles)}`
  }
  return undefined
}

/** The smoke specs `just test-wdio-smoke-langs` runs. */
const SMOKE_SPECS = path.resolve(__dirname, '..', 'specs', 'smoke')

/**
 * The smoke specs that define their own suite instead of generating it with
 * `defineLanguageSmokeTests` (each one's header says why). They are not
 * checked here; every other smoke spec must generate its suite.
 */
const CUSTOM_SMOKE_SPECS: readonly string[] = ['polkavm.e2e.ts', 'solidity.e2e.ts']

/**
 * The generated smoke specs whose flow test may be pending
 * (`flowUnsupported`). A spec belongs here only when its language's traces
 * are documented to carry no flow; no smoke language's are.
 */
const FLOW_UNSUPPORTED_SPECS: readonly string[] = []

/** The smoke specs whose suite `defineLanguageSmokeTests` generates, by file name. */
function generatedSmokeSpecs(): string[] {
  return readdirSync(SMOKE_SPECS)
    .filter((file) => file.endsWith('.e2e.ts') && !CUSTOM_SMOKE_SPECS.includes(file))
    .sort()
}

let generatedSuites: Promise<Map<string, DefinedSuite[]>> | undefined

/**
 * The suites each generated smoke spec defines, by spec file name. Each spec
 * is loaded once, here: a module runs its `describe` only when it is first
 * imported, so loading it again would define nothing.
 */
function loadGeneratedSuites(): Promise<Map<string, DefinedSuite[]>> {
  generatedSuites ??= (async () => {
    const suites = new Map<string, DefinedSuite[]>()
    for (const spec of generatedSmokeSpecs()) {
      // `import()` takes a URL; a Windows path is not one.
      const url = pathToFileURL(path.join(SMOKE_SPECS, spec)).href
      suites.set(spec, await defineSuites(() => import(url)))
    }
    return suites
  })()
  return generatedSuites
}

test('every generated smoke suite loads flow after its step test', async () => {
  const smokeSpecs = readdirSync(SMOKE_SPECS)
  for (const custom of CUSTOM_SMOKE_SPECS) {
    assert.ok(smokeSpecs.includes(custom), `CUSTOM_SMOKE_SPECS lists ${custom}, which is not a smoke spec`)
  }
  const suites = await loadGeneratedSuites()
  // The sudoku suites at least: a scan that found no spec would pass vacuously.
  for (const sudoku of ['c', 'go', 'nim', 'python', 'ruby', 'rust'].map((lang) => `${lang}-sudoku.e2e.ts`)) {
    assert.ok(suites.has(sudoku), `precondition: ${sudoku} is generated (found ${JSON.stringify([...suites.keys()])})`)
  }
  for (const spec of FLOW_UNSUPPORTED_SPECS) {
    assert.ok(suites.has(spec), `FLOW_UNSUPPORTED_SPECS lists ${spec}, which is not a generated smoke spec`)
  }
  const gaps: string[] = []
  for (const [spec, defined] of suites) {
    if (defined.length !== 1) {
      gaps.push(`${spec}: it defines ${defined.length} suites, where a generated spec defines one`)
      continue
    }
    const gap = flowCheckGap(defined[0], FLOW_UNSUPPORTED_SPECS.includes(spec))
    if (gap) {
      gaps.push(`${spec}: ${gap}`)
    }
  }
  assert.deepEqual(gaps, [])
})

// ---- Running a generated flow test against a fake extension host ----

/** The smoke spec whose flow test runs against the fake: its trace stops in solve_sudoku in main.py. */
const PYTHON_SPEC = 'python-sudoku.e2e.ts'

const MAIN_PY = '/programs/sudoku/main.py'

/** Where a fake session is stopped. */
interface FakeStop {
  /** The innermost frame DAP's `stackTrace` reports. */
  frame: { name: string; path: string; line: number; column: number }
  /** The location the adapter's `ct/complete-move` reports. */
  move: StopLocation
}

/** Stopped in solve_sudoku at main.py:30: call 5, step 120, two calls deep. */
const IN_SOLVE_SUDOKU: FakeStop = {
  frame: { name: 'solve_sudoku', path: MAIN_PY, line: 30, column: 5 },
  move: { path: MAIN_PY, line: 30, rrTicks: 120, callstackDepth: 2, functionName: 'solve_sudoku', key: '5' },
}

/** The flow of the stop's call: solve_sudoku's call 5, from step 100, over lines 26-34. */
const SOLVE_SUDOKU_FLOW = flowUpdate(MAIN_PY, 'solve_sudoku', '5', 100, [26, 27, 28, 29, 30, 31, 32, 33, 34])

/** What the replay server serves for a zeroed location: the flow of the call containing step 0. */
const STEP_0_FLOW = flowUpdate(MAIN_PY, '<toplevel>', '0', 0, [1, 2, 3])

/** An observer registered through `registerPanelOverride`. */
interface Observer {
  webview: { postMessage(message: unknown): unknown }
}

/**
 * The extension host the `executeWorkbench` callbacks run against: an active
 * CodeTracer debug session stopped at `stop`, and the extension's test seam.
 */
class FakeExtensionHost {
  /** Every request sent to the adapter, in order. */
  readonly requests: Array<{ command: string; args: any }> = []

  private readonly observers = new Set<Observer>()

  /**
   * @param stop where the session is stopped
   * @param answerFlow the `ct/updated-flow` body the adapter sends for a
   *   `ct/load-flow` request with these arguments; throwing fails the request
   */
  constructor(
    private readonly stop: FakeStop,
    private readonly answerFlow: (args: any) => unknown,
  ) {}

  /** The `vscode` API a callback is handed. */
  readonly vscode = {
    debug: {
      activeDebugSession: {
        type: 'codetracer-debug',
        customRequest: (command: string, args: any) => this.request(command, args),
      },
    },
    extensions: {
      getExtension: (id: string) => id !== 'metacraft-labs.ct-vscode' ? undefined : {
        isActive: true,
        exports: { registerPanelOverride: (_id: string, panel: Observer) => this.observe(panel) },
      },
    },
  }

  /** The adapter reports the stop, as the replay server does after every move. */
  reportStop(): void {
    this.send('ct/complete-move', { location: this.stop.move })
  }

  private observe(panel: Observer): () => void {
    this.observers.add(panel)
    return () => {
      this.observers.delete(panel)
    }
  }

  private send(command: string, value: unknown): void {
    for (const observer of [...this.observers]) {
      void observer.webview.postMessage({ command, value })
    }
  }

  private async request(command: string, args: any): Promise<unknown> {
    this.requests.push({ command, args })
    switch (command) {
      case 'threads':
        return { threads: [{ id: 1, name: 'main' }] }
      case 'stackTrace': {
        const { name, path: file, line, column } = this.stop.frame
        return { stackFrames: [{ id: 1, name, line, column, source: { path: file } }], totalFrames: 1 }
      }
      case 'ct/load-flow':
        // The flow comes on `ct/updated-flow`, before the acknowledgement.
        this.send('ct/updated-flow', this.answerFlow(args))
        return {}
      default:
        throw new Error(`the fake adapter does not answer ${command}`)
    }
  }
}

/** `value` as it arrives after a trip through JSON, like a value in a proxy message. */
function overTheWire<T>(value: T): T {
  // Wrapped, so that `undefined` arrives as `undefined`, as an absent field does.
  return (JSON.parse(JSON.stringify({ value })) as { value: T }).value
}

/**
 * Make WDIO's `browser.executeWorkbench` run its callbacks against `host`
 * the way wdio-vscode-service runs them in the extension host
 * (https://webdriver.io/docs/wdio-vscode-service/; its proxy is
 * `wdio-vscode-service/dist/proxy/index.js`): the callback travels as its
 * source text and its arguments as JSON; it is evaluated where only globals
 * are in scope and called with the `vscode` API and the arguments; its
 * result comes back as JSON, and an error as its message alone. A callback
 * that uses a variable of its own file, or a helper the `tsx` loader adds to
 * it (`__name`), therefore fails here as it fails in VS Code.
 */
function runWorkbenchIn(host: FakeExtensionHost): void {
  _setGlobal('browser', {
    async executeWorkbench(callback: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<unknown> {
      const source = callback.toString()
      const sent = overTheWire(args)
      try {
        // The callbacks race each request against a timer they never clear.
        // In the extension host it lapses unseen; here it would hold the
        // test process open until it fires, so the timers a callback starts
        // before its first `await` are unref'd
        // (https://nodejs.org/api/timers.html#timeoutunref): all of them, on
        // the paths these tests take.
        const setTimeoutHere = globalThis.setTimeout
        globalThis.setTimeout = ((handler: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
          setTimeoutHere(handler, ms, ...rest).unref()) as unknown as typeof setTimeout
        let result: unknown
        try {
          // An indirect eval evaluates the source in the global scope, not in this module's.
          result = (0, eval)(source).call(globalThis, host.vscode, ...sent)
        } finally {
          globalThis.setTimeout = setTimeoutHere
        }
        return overTheWire(await result)
      } catch (err) {
        // Only the message comes back (the proxy sends `err.message`).
        throw new Error((err as Error).message)
      }
    },
  }, false)
}

/**
 * A session stopped in solve_sudoku whose adapter answers `ct/load-flow`
 * with `answerFlow`, with this session's move tracker installed and, unless
 * `reportStop` is false, told about the stop.
 */
async function stoppedSession(answerFlow: (args: any) => unknown, reportStop = true): Promise<FakeExtensionHost> {
  const host = new FakeExtensionHost(IN_SOLVE_SUDOKU, answerFlow)
  runWorkbenchIn(host)
  await installMoveTracker()
  if (reportStop) {
    host.reportStop()
  }
  return host
}

/** The runnable flow test of the suite the smoke spec `spec` generates. */
async function flowTestOf(spec: string): Promise<() => unknown> {
  const [suite] = (await loadGeneratedSuites()).get(spec) ?? []
  assert.ok(suite, `${spec} defines a suite`)
  const flow = suite.tests.find((t) => t.title === FLOW_TEST)
  assert.ok(
    flow?.body,
    `${spec} has a runnable '${FLOW_TEST}' test: ${JSON.stringify(suite.tests.map((t) => t.title))}`,
  )
  return flow.body
}

/** The arguments of each `ct/load-flow` request `host` was sent. */
function flowRequests(host: FakeExtensionHost): unknown[] {
  return host.requests.filter((r) => r.command === 'ct/load-flow').map((r) => r.args)
}

test('the flow test requests the flow of the current stop, and passes when it is the stop\'s', async () => {
  const flowTest = await flowTestOf(PYTHON_SPEC)
  const host = await stoppedSession(() => SOLVE_SUDOKU_FLOW)
  await flowTest()
  assert.deepEqual(flowRequests(host), [
    { flowMode: 0, location: { path: MAIN_PY, line: 30, rrTicks: 120, callstackDepth: 2 } },
  ])
})

test('the flow test fails on a non-empty flow of another call', async () => {
  const flowTest = await flowTestOf(PYTHON_SPEC)
  await stoppedSession(() => STEP_0_FLOW)
  await assert.rejects(
    async () => flowTest(),
    /the flow is of '<toplevel>', but the session is stopped in 'solve_sudoku'/,
  )
})

test('the flow test fails when the adapter fails ct/load-flow', async () => {
  const flowTest = await flowTestOf(PYTHON_SPEC)
  await stoppedSession(() => {
    throw new Error('no flow at step 120')
  })
  await assert.rejects(async () => flowTest(), /loadFlow failed: no flow at step 120/)
})

test('the flow test fails, sending nothing, when the adapter has reported no stop', async () => {
  const flowTest = await flowTestOf(PYTHON_SPEC)
  const host = await stoppedSession(() => SOLVE_SUDOKU_FLOW, false)
  await assert.rejects(async () => flowTest(), /no ct\/complete-move has been observed/)
  assert.deepEqual(flowRequests(host), [])
})

// ---- The opt-out ----

/** A configuration for the opt-out tests, which only define suites. */
const EXAMPLE: LanguageSmokeConfig = {
  language: 'Example',
  traceName: 'example-program',
  expectedFileName: 'main.example',
  calltraceFunction: 'compute',
  variableName: 'total',
  langId: 'Example',
}

test('a language documented to record no flow gets a pending flow test that says why', async () => {
  const reason = 'its recorder writes events only'
  const [suite] = await defineSuites(() => defineLanguageSmokeTests({ ...EXAMPLE, flowUnsupported: reason }))
  const flowTests = suite.tests.filter((t) => t.title.startsWith(FLOW_TEST))
  assert.deepEqual(flowTests.map((t) => ({ title: t.title, runnable: t.body !== undefined })), [
    { title: `${FLOW_TEST} (not checked: ${reason})`, runnable: false },
  ])
  // A smoke spec may have it only when FLOW_UNSUPPORTED_SPECS lists the spec.
  assert.match(flowCheckGap(suite) ?? '', /its flow test is pending/)
  assert.equal(flowCheckGap(suite, true), undefined)
})

test('an opt-out that gives no reason does not skip the flow check', async () => {
  for (const flowUnsupported of ['', '   ']) {
    const [suite] = await defineSuites(() => defineLanguageSmokeTests({ ...EXAMPLE, flowUnsupported }))
    assert.equal(flowCheckGap(suite), undefined, `flowUnsupported: ${JSON.stringify(flowUnsupported)}`)
  }
})
