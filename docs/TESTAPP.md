# ax test app

`android/testapp` is a test-only Android application (`dev.axui.testapp`, label
**ax test app**) that provides deterministic fixtures for Compose, WebView, and
hostile accessibility-tree cases. It exists so the bridge can be verified against
UI shapes the bridge app itself does not produce.

It is not part of the bridge artifact. The `:app` module stays zero-dependency and
uses platform APIs only; this module is the only place that pulls AndroidX/Kotlin
dependencies.

## Build and install

```bash
cd android
gradle :testapp:assembleDebug
adb install -r testapp/build/outputs/apk/debug/testapp-debug.apk
adb shell am start -n dev.axui.testapp/.MainActivity
```

Requirements: minSdk 26, target/compileSdk 34, JDK 17. The module uses Kotlin
2.0.21 with the Compose compiler plugin 2.0.21 and Compose BOM `2024.06.00`
(`activity-compose`, `ui`, `foundation`, `material3`). `android.useAndroidX=true`
in `android/gradle.properties` is required for those artifacts; the bridge app
still has no dependencies.

CI builds both APKs in the `apk` job and uploads the test app as
`ax-testapp-debug-apk`. The `emulator` job downloads it, installs it, launches
`dev.axui.testapp/.MainActivity`, checks the process stays alive, then runs the
existing bridge e2e and benchmark. The release workflow builds only `:app`, so
the test app cannot block a release.

## Fixtures

The app is one activity with a menu. Every label is stable ASCII. There are no
timers, permissions, network calls, or external URLs.

### 1. Compose fixture

Menu item: **Compose fixture**.

- `Email` — `OutlinedTextField` label; editable text input.
- `Continue` — button immediately below the field.
- `Custom checkbox` — visible text next to a custom-drawn box whose
  `contentDescription` is `Custom checkbox control`; its check mark is drawn on
  a `Canvas`, and it exposes **no checked state** (only a click action). Tapping
  toggles the visible check mark.
- `Compose item 1` … `Compose item 30` — 30-item `LazyColumn` in a 220dp-tall
  box, so most items require scrolling.
- `Compose target 27` — item 27 of that list; not composed until the list is
  scrolled.

This screen deliberately does **not** use `Modifier.testTagsAsResourceId`, so
there are no Compose resource-id nodes. Selectors must use text and
content-description.

Expected limitation: Compose semantics are exposed as accessibility nodes, not
resource ids. A `TextField`'s label may appear as a text node or as input
description depending on the Compose version; the adjacent `Email` label is the
stable selector. Lazy items outside the viewport are absent from the tree until
scrolled into composition.

### 2. Ambiguity fixture

Menu item: **Ambiguity fixture**.

- `Section A` followed by an `OK` button.
- `Section B` followed by an identical `OK` button.

Both buttons have the exact same text; context comes from the sibling section
heading. This is the fixture for "ambiguous selector" handling: a text-only
match returns two nodes and must not silently pick one.

### 3. Nested scroll fixture

Menu item: **Nested scroll fixture**.

- Vertical `LazyColumn` of 30 rows; row 21 contains a horizontal `LazyRow` of 20
  chips.
- `Chip 15` is the target chip in that horizontal row.

Reaching `Chip 15` requires a vertical scroll to row 21 and then a horizontal
scroll. Expected limitation: when both axes are scrollable, a generic scroll
must pick the correct axis; verify the tree shows the row before scrolling
horizontally. Chips outside the horizontal viewport are absent until composed.

### 4. Bottom sheet overlay

Menu item: **Overlay fixture**.

- `Covered action` — button pinned near the bottom.
- A 200dp bottom `Surface` overlay is visible on entry and covers that button.
- `Sheet control` — button inside the sheet; tapping it hides the sheet.
- `Reopen sheet` — top-level control rendered only while the sheet is hidden;
  tapping it restores the overlay. It is deliberately outside the sheet so it
  is reachable after dismissal.

Expected limitation: Compose overlays share one window, so the covered button
may still be present in the accessibility tree while obscured. Use
`Sheet control` first when the fixture requires the underlying button to be
reachable. Tree presence is not the same as visual reachability.

### 5. WebView fixture

Menu item: **WebView fixture**.

- Platform `android.webkit.WebView` with JavaScript enabled, loading inline HTML
  via `loadDataWithBaseURL(null, ...)`; `blockNetworkLoads` is on.
- `Web fixture page` — page heading (`h1`).
- `Web note` — visible label for the input; the input itself has `aria-label`
  `Web note field`.
- `Web submit` — button.
- `Status: Waiting` — status text; tapping `Web submit` changes the status text
  to `Submitted`.

Expected limitation: WebView content is exposed through virtual accessibility
nodes only when the system accessibility service is active. Depending on the
Android version, nodes may need `inspect --full`. There is no `INTERNET`
permission and no external URL, so failures cannot be network-related.

### 6. Dialog fixture

Menu item: **Dialog fixture**.

- `Show guard` — opens the dialog.
- `Test guard` — dialog title.
- `Got it` — dialog confirm button; closes the dialog.

Expected limitation: the dialog is its own window. Use window-aware inspection
(`inspect --windows`) to observe `Test guard` and `Got it` while the underlying
screen remains the active base window. Back dismisses the dialog before the
activity-level back handler.

## Selector summary

| Fixture | Stable selectors |
|---|---|
| Compose | `Email`, `Continue`, `Custom checkbox`, `Custom checkbox control`, `Compose item N`, `Compose target 27` |
| Ambiguity | `Section A`, `OK`, `Section B`, `OK` |
| Nested scroll | `Nested scroll fixture`, `Nested row N`, `Chip 15` |
| Overlay | `Overlay fixture`, `Covered action`, `Sheet control`, `Reopen sheet` |
| WebView | `Web fixture page`, `Web note`, `Web note field`, `Web submit`, status `Waiting` → `Submitted` |
| Dialog | `Show guard`, `Test guard`, `Got it` |

## Local validation limits

The Gradle build is validated in CI (SDK + JDK 17). A local checkout without an
Android SDK can only be checked syntactically: Kotlin compilation, resource
linking, and APK packaging are not run here.
