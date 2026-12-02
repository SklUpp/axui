# Device benchmark

`bench/run.ts` asks a deterministic question: **can this tool drive a real Android
system through the `ax` CLI?** It runs eighteen short tasks against a booted
emulator, using only the CLI's JSON output for pass/fail decisions. Screenshots and
human judgement are not used.

The task shape is inspired by
[AndroidWorld](https://github.com/google-research/android_world), but this is not an
agent benchmark: there is no planner under test, only the bridge and CLI plumbing a
planner would rely on.

## Tasks

| id | What it proves |
|---|---|
| `settings-open` | Launches Settings and reads its accessibility tree. |
| `wifi-page` | Opens Network & internet and matches Wi‑Fi with a dash-tolerant regex (`Wi[\u2010\u2011\u2013\u2014-]Fi`). |
| `back-navigation` | Enters a page, presses back, and returns to the Settings root. |
| `about-phone` | Scrolls to About phone / About emulated device and reads model/Android version rows. |
| `display-settings` | Opens Display and sees Brightness level / Night Light. |
| `accessibility-settings` | Clicks the bridge app's button and lands in accessibility settings. |
| `selftest-type` | Types into the bridge app's own self-test field and reads it back. |
| `swipe-list` | Swipes a Settings list using viewport-derived geometry and observes the tree change. |
| `screen-key-click` | Picks a `key` from `ax inspect --json` and clicks that exact node. |
| `wait-label` | Uses `ax act wait --json` for a known label with a timeout. |
| `nested-scroll` | Scrolls a fixed-height nested `ScrollView` vertically, then its horizontal row, and clicks `Nested target`. |
| `zero-size-click` | Coordinate-clicks the center of `Zero-size real target` while a 1x1 clickable trap (desc `fixture-trap-zero`) sits next to it; proves coordinate hit-testing on the real bounds, and the trap must stay idle. |
| `overlay-sheet` | Opens a bottom-anchored sheet, detects it from `ax inspect --windows` (title `Fixture sheet`) or its `Covering fixture sheet` label, clicks `Sheet control`, then the now-revealed `Covered action`. Proves window layering, not exact geometry. |
| `dialog-guard` | Triggers a guard dialog, dismisses it with `Got it`, and completes the scenario with `Guard continue`. |
| `ambiguous-ok` | Opens the test app's **Ambiguity fixture** (two identical `OK` buttons), runs `ax auto "click OK"`, and requires exit 1 with `code:"ambiguous"`, at least two candidates with distinct tree keys and accessibility ids, and no recorded click. |
| `compose-lazy-reveal` | Opens the test app's **Compose fixture**, proves `Compose target 27` is absent before scrolling, then scrolls the 220dp `LazyColumn` through its scrollable node until item 27 is composed. |
| `webview-semantics` | Opens the test app's **WebView fixture** and requires `Web fixture page`, `Web submit`, the `Web note field` input, and the `Waiting` status in the accessibility tree; no OCR or screenshot fallback. |
| `testapp-dialog` | Opens the test app's **Dialog fixture**, checks `inspect --windows` reports a focused test-app window smaller than the screen (the dialog is the only interactive window while it covers the base), dismisses with `Got it`, and proves the base screen survives after dismissal. |

The bridge app's **Test fixtures** header and its `Show/Hide test fixtures` toggle
are always visible at the bottom of the page; only the fixture controls start
collapsed. The bench expands them with the stable `Show test fixtures` label.
Fixture result labels reset in `onResume`/`onNewIntent`, so repeat launches against
the reused `singleTop` activity start from idle. The fixtures are plain platform
views with no extra dependencies and do not alter the normal setup UI.

The four test-app tasks launch `dev.axui.testapp`, return it to the menu with
BACK, then open a fixture by its stable menu label. Re-entering a fixture discards
its Compose state, so the list starts at the top and the dialog starts closed.
Selectors come from `docs/TESTAPP.md`: `Ambiguity fixture`, `Compose fixture`'s
`Compose target 27`, the WebView's `Web fixture page`, and `Dialog fixture`'s
`Show guard`/`Test guard`/`Got it`. The ambiguity task parses `ax auto`'s JSON
document directly: it requires `code:"ambiguous"`, candidate tree keys and
accessibility ids that are distinct, and no successful click step.

Page movement goes through `ax act scroll` on the outer page scrollable node and
asserts that each successful scroll changes the tree; the bench does not use
screen-edge swipes. A reveal search stops after at most 18 page scrolls, well
inside the per-task 30 s limit.

All tasks are read-only with respect to device configuration: navigation, reading
trees, typing into the bridge app's own test field, and mutating only the bridge
app's or test app's in-process UI state. None of them toggle network/battery/locale,
install or uninstall apps, or change device settings.

Settings labels differ between images. API 30 AOSP writes "Wi‑Fi" with U+2011
NON-BREAKING HYPHEN, so matching uses `Wi[\u2010\u2011\u2013\u2014-]Fi`; the
emulator product entry is "About emulated device" (older images) or "About
emulator" (newer images), not "About phone", so all are matched by the anchored
regex `^About (phone|emulated device|emulator|device)$`. Swipe
coordinates come from the tree's reported screen size (`x = w/2`, upward is
`0.75h -> 0.35h`, downward is the reverse) rather than a fixed resolution.

Failures are self-describing: each failed task records `error` plus `diagnostics`
with the foreground `pkg`, up to 15 visible text/desc labels, and an `ax inspect --windows
--json` summary (`activeId` plus `id/typeName/active/focused/pkg/title` per window).
`launchBridge` retries once after pressing home when `ax open` times out, and on a
double failure reports whether any window has package `dev.axui.bridge`.
`launchTestappMenu` uses the same retry and then presses BACK until `ax test app`
is visible, so each test-app task starts from the menu.
`about-phone` matches `^(Android version|Device name|Model)$` and scrolls down up to
three times before failing. Retries run only on failure.

Before the first task, the runner also probes device state best-effort with adb:
the raw `SYSTEM_ALERT_WINDOW` appop line and foreground-service markers
(`isForeground`/`foregroundId`) from `dumpsys activity services`. Both are printed
to stderr and stored in the summary JSON as
`device: {overlay, foreground}` (null when adb is unavailable); the probe never
fails the run.

## Running locally

With a device or emulator where `scripts/emulator-e2e.sh` has already succeeded
and the test app is installed:

```sh
gradle -p android :testapp:assembleDebug
adb install -r android/testapp/build/outputs/apk/debug/testapp-debug.apk

bun bench/run.ts --list              # task ids/titles; no device needed
bun bench/run.ts                     # compact table
bun bench/run.ts --json --out bench/results.json
bash scripts/bench-emulator.sh       # CI wrapper: port forward + token + run
```

The runner bootstraps itself: `AX_URL` defaults to `http://127.0.0.1:9318`,
`AX_TOKEN` is read with `adb shell run-as dev.axui.bridge cat
shared_prefs/axbridge.xml` when unset, and a temporary `AX_CONFIG_DIR` is used.
Exit codes: `0` all tasks passed, `1` a task failed, `2` usage, `3` bridge
unreachable. Each task has a 30 s limit; the suite targets under 240 s.

## CI

The pull-request `ci.yml` `emulator` job runs on API 30 and executes the
benchmark inside the same `ReactiveCircus/android-emulator-runner` `script:`
block, immediately after `scripts/emulator-e2e.sh`, because that action stops the
emulator when its step ends. An appended `actions/upload-artifact` step
(`if: always()`) uploads `bench/results.json`; the wrapper runs
`bun bench/run.ts --json` and tees the summary into that artifact path.

The nightly `nightly.yml` workflow (`schedule` plus `workflow_dispatch`) runs the
same `test`, `apk`, and `emulator` jobs on API 34. Its artifacts add an `-api34`
suffix so they never collide with a pull-request run: `axbridge-debug-apk-api34`,
`ax-testapp-debug-apk-api34`, and `axui-bench-results-api34`.

## Interpretation

Pass rate and per-task wall time are **regression signals** for the CLI, the bridge,
the test app's accessibility surfaces, and the device-side accessibility tree. A red
task means the tool stopped being able to perform one concrete operation; inspect its
recorded `steps` and `error`. It is not a measure of model or agent capability —
there is no agent making choices here.
Latencies vary with the emulator image and host load, so compare trends on the same
image rather than absolute numbers.
