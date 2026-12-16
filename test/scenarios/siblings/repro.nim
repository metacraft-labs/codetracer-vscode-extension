## repro.nim — the siblings the extension's scenario lane runs against.
##
## This is a project of its own, nested in the extension, with its own
## `repro.lock`. It pins the scenario runner (DemoVideoScript: the format, the
## linter and `dvs`) and the WebDriver arm (DemoVideoScript-WebDriverIO) that
## `scripts/scenarios.sh` builds and stages from the checkouts beside this
## repository. Without it the lane built whatever revision happened to be
## checked out there, so no scenario result could be tied to the runner or
## arm it ran with.
##
## It is kept out of a top-level `repro.lock` on purpose, as codetracer keeps
## its own scenario siblings in `ci/test/siblings`: the extension's
## `repro.nim` only activates the dev shell, and a lock refreshed from it
## would name nothing the lane needs.
##
## Consumers:
##   * `scripts/scenarios.sh` reads the pins from `repro.lock` here, refuses to
##     build the runner or stage the arm from a checkout at another revision
##     (unless CT_SCENARIOS_ALLOW_OFF_PIN=1), and records what each was built
##     from;
##   * the `wdio-integration` job of `.github/workflows/ci.yml` runs
##     `repro develop --all --reset` in this directory, so CI clones both at
##     the revisions this lock pins;
##   * `scripts/scenarios-sibling-pin-test.sh` checks the refusal.
##
## To move a pin: check the sibling out at the new, published revision next to
## this repository (CI clones it, so it must be pushed), run
## `repro lock refresh .` in this directory, and commit the lock. Keep
## DemoVideoScript at the revision codetracer's `ci/test/siblings/repro.lock`
## pins unless the lane needs a newer runner: the pack the lane runs is
## codetracer's, checked against that runner.
import repro_project_dsl

package codetracer_vscode_scenario_siblings:
  defaultToolProvisioning "path"
  uses:
    "DemoVideoScript"
    "DemoVideoScript-WebDriverIO"
  build:
    # Nothing is built here: the siblings are consumed as source by the
    # scenario lane. A package with no `build:` block is not solved, so the
    # lock would record nothing.
    discard
