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
 *     smoke specs themselves are loaded that way, so the suites checked are
 *     the ones `just test-wdio-smoke-langs` runs;
 *   - `expect` is `expect-webdriverio`'s, registered as in
 *     `language-smoke-helpers.test.ts`;
 *   - `browser.executeWorkbench` runs its callback here, against
 *     `FakeExtensionHost`: one CodeTracer debug session, stopped at a known
 *     place, whose adapter reports the stop on `ct/complete-move` and answers
 *     `ct/load-flow` by sending a flow on `ct/updated-flow` before
 *     acknowledging the request, as CodeTracer's replay server does. Like the
 *     extension's `registerPanelOverride` seam, the fake hands every adapter
 *     event to every observer. A generated flow test therefore runs the real
 *     `DebugSession`, `dap-client` and `assertFlowAtCurrentStop` code.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { _setGlobal } from '@wdio/globals'
import { expect as wdioExpect } from 'expect-webdriverio'
import { installMoveTracker } from './dap-client'
import type { StopLocation } from './flow-at-stop'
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
 * test. A pending flow test (`flowUnsupported`) is a gap too.
 */
function flowCheckGap(suite: DefinedSuite): string | undefined {
  const titles = suite.tests.map((t) => t.title)
  const step = titles.findIndex((title) => STEP_TEST.test(title))
  const flow = titles.findIndex((title) => title.startsWith(FLOW_TEST))
  if (step < 0) {
    return `it has no step test: ${JSON.stringify(titles)}`
  }
  if (flow < 0) {
    return `it has no '${FLOW_TEST}' test: ${JSON.stringify(titles)}`
  }
  if (!suite.tests[flow].body) {
    return `its flow test is pending: '${titles[flow]}'`
  }
  if (flow < step) {
    return `its flow test runs before its step test: ${JSON.stringify(titles)}`
  }
  return undefined
}

/** The smoke specs `just test-wdio-smoke-langs` runs. */
const SMOKE_SPECS = path.resolve(__dirname, '..', 'specs', 'smoke')

/** The smoke specs whose suite `defineLanguageSmokeTests` generates: those that import it. */
function generatedSmokeSpecs(): string[] {
  const importsGenerator =
    /import\s*\{[^}]*\bdefineLanguageSmokeTests\b[^}]*\}\s*from\s*'\.\.\/\.\.\/helpers\/language-smoke-helpers'/
  return readdirSync(SMOKE_SPECS)
    .filter((file) => file.endsWith('.e2e.ts'))
    .filter((file) => importsGenerator.test(readFileSync(path.join(SMOKE_SPECS, file), 'utf8')))
    .sort()
}

test('every smoke spec defineLanguageSmokeTests generates loads flow after its step test', async () => {
  const specs = generatedSmokeSpecs()
  // The sudoku suites at least: a scan that found no spec would pass vacuously.
  for (const sudoku of ['c', 'go', 'nim', 'python', 'ruby', 'rust'].map((lang) => `${lang}-sudoku.e2e.ts`)) {
    assert.ok(specs.includes(sudoku), `precondition: ${sudoku} is generated (found ${JSON.stringify(specs)})`)
  }
  const gaps: string[] = []
  for (const spec of specs) {
    const suites = await defineSuites(() => import(path.join(SMOKE_SPECS, spec)))
    assert.equal(suites.length, 1, `${spec} defines one suite`)
    const gap = flowCheckGap(suites[0])
    if (gap) {
      gaps.push(`${spec}: ${gap}`)
    }
  }
  // None of these languages is documented to record no flow, so none may
  // skip the check: a pending flow test is listed here too.
  assert.deepEqual(gaps, [])
})

// ---- Running a generated flow test against a fake extension host ----

/** The Python smoke suite's configuration (`python-sudoku.e2e.ts`). */
const PYTHON: LanguageSmokeConfig = {
  language: 'Python',
  traceName: 'python-sudoku',
  expectedFileName: 'main.py',
  calltraceFunction: 'solve_sudoku',
  variableName: 'board',
  langId: 'Python',
  terminalText: '1',
}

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

/**
 * A `FlowUpdate` (the `ct/updated-flow` body) of call `key` of
 * `functionName`, which begins at step `rrTicks` and visits `lines`; trimmed
 * to the fields `checkFlowAtStop` reads, as in `flow-at-stop.test.ts`.
 */
function flowUpdate(functionName: string, key: string, rrTicks: number, lines: number[]): unknown {
  const location = { path: MAIN_PY, line: lines[0], functionName, key, rrTicks }
  return {
    location,
    viewUpdates: [{ location, steps: lines.map((position, i) => ({ position, rrTicks: rrTicks + i })) }],
    error: false,
    errorMessage: '',
    finished: true,
  }
}

/** The flow of the stop's call: solve_sudoku's call 5, from step 100, over lines 26-34. */
const SOLVE_SUDOKU_FLOW = flowUpdate('solve_sudoku', '5', 100, [26, 27, 28, 29, 30, 31, 32, 33, 34])

/** What the replay server serves for a zeroed location: the flow of the call containing step 0. */
const STEP_0_FLOW = flowUpdate('<toplevel>', '0', 0, [1, 2, 3])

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

/** Make WDIO's `browser.executeWorkbench` run its callbacks here, against `host`. */
function runWorkbenchIn(host: FakeExtensionHost): void {
  _setGlobal('browser', {
    executeWorkbench(callback: (vscode: unknown, ...args: unknown[]) => unknown, ...args: unknown[]): unknown {
      // The callbacks race each request against a timer they never clear.
      // In the extension host it lapses unseen; here it would hold the test
      // process open until it fires, so the timers a callback starts before
      // its first `await` (every one, on these paths) are unref'd.
      const setTimeoutHere = globalThis.setTimeout
      globalThis.setTimeout = ((handler: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
        setTimeoutHere(handler, ms, ...rest).unref()) as unknown as typeof setTimeout
      try {
        return callback(host.vscode, ...args)
      } finally {
        globalThis.setTimeout = setTimeoutHere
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

/** The runnable flow test `defineLanguageSmokeTests` generates for `config`. */
async function flowTestOf(config: LanguageSmokeConfig): Promise<() => unknown> {
  const [suite] = await defineSuites(() => defineLanguageSmokeTests(config))
  const flow = suite.tests.find((t) => t.title === FLOW_TEST)
  assert.ok(
    flow?.body,
    `the ${config.language} suite has a runnable '${FLOW_TEST}' test: ${JSON.stringify(suite.tests.map((t) => t.title))}`,
  )
  return flow.body
}

/** The arguments of each `ct/load-flow` request `host` was sent. */
function flowRequests(host: FakeExtensionHost): unknown[] {
  return host.requests.filter((r) => r.command === 'ct/load-flow').map((r) => r.args)
}

test('the flow test requests the flow of the current stop, and passes when it is the stop\'s', async () => {
  const flowTest = await flowTestOf(PYTHON)
  const host = await stoppedSession(() => SOLVE_SUDOKU_FLOW)
  await flowTest()
  assert.deepEqual(flowRequests(host), [
    { flowMode: 0, location: { path: MAIN_PY, line: 30, rrTicks: 120, callstackDepth: 2 } },
  ])
})

test('the flow test fails on a non-empty flow of another call', async () => {
  const flowTest = await flowTestOf(PYTHON)
  await stoppedSession(() => STEP_0_FLOW)
  await assert.rejects(
    async () => flowTest(),
    /the flow is of '<toplevel>', but the session is stopped in 'solve_sudoku'/,
  )
})

test('the flow test fails when the adapter fails ct/load-flow', async () => {
  const flowTest = await flowTestOf(PYTHON)
  await stoppedSession(() => {
    throw new Error('no flow at step 120')
  })
  await assert.rejects(async () => flowTest(), /loadFlow failed: no flow at step 120/)
})

test('the flow test fails, sending nothing, when the adapter has reported no stop', async () => {
  const flowTest = await flowTestOf(PYTHON)
  const host = await stoppedSession(() => SOLVE_SUDOKU_FLOW, false)
  await assert.rejects(async () => flowTest(), /no ct\/complete-move has been observed/)
  assert.deepEqual(flowRequests(host), [])
})

// ---- The opt-out ----

test('a language documented to record no flow gets a pending flow test that says why', async () => {
  const reason = 'its recorder writes events only'
  const [suite] = await defineSuites(() => defineLanguageSmokeTests({ ...PYTHON, flowUnsupported: reason }))
  const flowTests = suite.tests.filter((t) => t.title.startsWith(FLOW_TEST))
  assert.deepEqual(flowTests.map((t) => ({ title: t.title, runnable: t.body !== undefined })), [
    { title: `${FLOW_TEST} (not checked: ${reason})`, runnable: false },
  ])
})

test('an opt-out that gives no reason does not skip the flow check', async () => {
  for (const flowUnsupported of ['', '   ']) {
    const [suite] = await defineSuites(() => defineLanguageSmokeTests({ ...PYTHON, flowUnsupported }))
    assert.equal(flowCheckGap(suite), undefined, `flowUnsupported: ${JSON.stringify(flowUnsupported)}`)
  }
})
