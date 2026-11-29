// `layout: split` puts every panel in a fixed place: the source alone on the
// left, and one row per panel on the right, in the order the scenario names
// them. Against a model of VS Code's editor groups (where each group sits, its
// tabs, the active group and tab, and the commands splitPanes and the previous
// arrangement use), from the arrangements a session can leave: nothing open,
// panels in the source's group, and a panel already alone in a group below the
// source, which is where the Event Log was when tour step 7.1 failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitPanes } from "./codetracer-binding.ts";

type Group = { col: number; row: number; tabs: string[]; active: number };

/** VS Code's editor groups, as far as the arrangement uses them. Groups are
 *  numbered (viewColumn) in grid order: by column, then by row. */
class Workbench {
  groups: Group[];
  activeGroup = 0;
  constructor(groups: Array<{ col: number; row: number; tabs: string[] }>) {
    this.groups = groups.map((g) => ({ ...g, tabs: [...g.tabs], active: 0 }));
    this.order();
  }
  private order() {
    const a = this.groups[this.activeGroup];
    this.groups.sort((x, y) => x.col - y.col || x.row - y.row);
    this.activeGroup = Math.max(0, this.groups.indexOf(a));
  }
  private moveActiveTo(target: Group) {
    const g = this.groups[this.activeGroup];
    const [tab] = g.tabs.splice(g.active, 1);
    g.active = 0;
    target.tabs.push(tab);
    target.active = target.tabs.length - 1;
    this.activeGroup = this.groups.indexOf(target);
  }
  private newGroup(col: number, row: number): Group {
    const g = { col, row, tabs: [], active: 0 };
    this.groups.push(g);
    return g;
  }
  open(title: string) {
    // a panel's command opens it in the active group
    const g = this.groups[this.activeGroup];
    g.tabs.push(title);
    g.active = g.tabs.length - 1;
  }
  vscode(commands: Record<string, string>) {
    const nth = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth"];
    const wb = this;
    return {
      window: {
        tabGroups: {
          get all() {
            return wb.groups.map((g, i) => ({ viewColumn: i + 1, tabs: g.tabs.map((label) => ({ label })) }));
          },
        },
      },
      commands: {
        async executeCommand(c: string, arg?: any) {
          const focus = /^workbench\.action\.focus(\w+)EditorGroup$/.exec(c);
          if (focus) wb.activeGroup = nth.indexOf(focus[1]);
          else if (c === "workbench.action.openEditorAtIndex") wb.groups[wb.activeGroup].active = arg;
          else if (c === "vscode.setEditorLayout") {
            // the first leaf is the left column, the nested ones the right column's rows
            const want = 1 + (arg.groups[1].groups?.length ?? 1);
            while (wb.groups.length > want) {
              const extra = wb.groups.pop()!;
              wb.groups[wb.groups.length - 1].tabs.push(...extra.tabs);
            }
            while (wb.groups.length < want) wb.newGroup(9, wb.groups.length);
            wb.groups.forEach((g, i) => Object.assign(g, i === 0 ? { col: 0, row: 0 } : { col: 1, row: i - 1 }));
            wb.activeGroup = Math.min(wb.activeGroup, wb.groups.length - 1);
          } else if (c === "workbench.action.moveEditorToNextGroup") wb.moveActiveTo(wb.groups[Math.min(wb.activeGroup + 1, wb.groups.length - 1)]);
          else if (c === "workbench.action.moveEditorToPreviousGroup") wb.moveActiveTo(wb.groups[Math.max(wb.activeGroup - 1, 0)]);
          else if (c === "workbench.action.moveEditorToFirstGroup") wb.moveActiveTo(wb.groups[0]);
          else if (c === "workbench.action.moveEditorToLastGroup") wb.moveActiveTo(wb.groups[wb.groups.length - 1]);
          else if (c === "workbench.action.moveEditorToRightGroup") {
            const g = wb.groups[wb.activeGroup];
            wb.moveActiveTo(wb.groups.find((x) => x.col === g.col + 1) ?? wb.newGroup(g.col + 1, 0));
          } else if (c === "workbench.action.moveEditorToBelowGroup") {
            const g = wb.groups[wb.activeGroup];
            wb.moveActiveTo(wb.newGroup(g.col, g.row + 0.5));
          } else if (commands[c]) wb.open(commands[c]);
          else throw new Error(`the model has no command ${c}`);
          wb.order();
        },
      },
    };
  }
  /** Where each tab is: [column, row index within the column]. */
  where(title: string): [number, number] | undefined {
    const g = this.groups.find((x) => x.tabs.includes(title));
    if (!g) return undefined;
    const rows = this.groups.filter((x) => x.col === g.col).sort((x, y) => x.row - y.row);
    return [g.col, rows.indexOf(g)];
  }
}

const PANES = [
  { command: "ct-vscode.openCalltrace", title: "Calltrace" },
  { command: "ct-vscode.openEventLog", title: "Event Log" },
  { command: "ct-vscode.openState", title: "State" },
];
const COMMANDS = Object.fromEntries(PANES.map((p) => [p.command, p.title]));

const STARTS: Record<string, Array<{ col: number; row: number; tabs: string[] }>> = {
  "nothing open": [{ col: 0, row: 0, tabs: ["main.py"] }],
  "panels in the source's group": [{ col: 0, row: 0, tabs: ["main.py", "Scratchpad", "Calltrace", "Event Log", "State"] }],
  "the Event Log alone below the source": [
    { col: 0, row: 0, tabs: ["main.py"] },
    { col: 0, row: 1, tabs: ["Event Log"] },
  ],
};

for (const [name, start] of Object.entries(STARTS)) {
  test(`split from ${name}: the source alone on the left, each panel alone in its row on the right, in order`, async () => {
    const wb = new Workbench(start);
    for (let k = 0; k < 3 && !(await splitPanes(wb.vscode(COMMANDS), PANES)); k++);
    assert.deepEqual(wb.where("main.py"), [0, 0]);
    assert.deepEqual(PANES.map((p) => wb.where(p.title)), [[1, 0], [1, 1], [1, 2]]);
    assert.equal(wb.groups.length, 4);
    for (const p of PANES) assert.equal(wb.groups.find((g) => g.tabs.includes(p.title))!.tabs.length, 1, p.title);
    assert.equal(await splitPanes(wb.vscode(COMMANDS), PANES), true, "the arrangement reads as done");
  });
}

test("splitPanes survives the trip into the workbench: its source evaluates to the function", () => {
  // `executeWorkbench` sends the function's source and the service `eval`s it
  // as an expression, then calls the result; a function declaration evaluates
  // to undefined there ("Cannot read properties of undefined (reading 'call')").
  const f = (0, eval)(splitPanes.toString());
  assert.equal(typeof f, "function");
});
