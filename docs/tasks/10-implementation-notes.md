# Task 10 — Android UI polish plugin: implementation notes

Status: **implemented; automated checks green (typecheck, 21 unit tests,
`:app:testArm64DebugUnitTest`, `:app:assembleArm64Debug`, profile dump-config);
real-device verification pending (lead)**. Per
`docs/tasks/10-android-ui-polish-plugin.md` §5.2 every adb/device step below is
**unverified** — this task had no device access. The two P1 items in
`s5-webview-ux-report.md` §6 are **not** closed by this task; see
[Remaining work](#remaining-work).

## What was built

| Area | Files | State |
| --- | --- | --- |
| Client plugin | `packages/dsh-android-ui/src/client.js` (hand-written browser bundle) | loads through `window.__ModuleLoader__`; 21 unit tests green |
| Host face | `packages/dsh-android-ui/src/index.ts` | no-op definition plugin (`inject: []`), matches upstream client-only packages |
| Styles | CSS string compiled in `src/client.js`, injected as `<style data-dsh-android-ui>` | every selector scoped to `html[data-dsh-android-host]`; asserted by a test that walks the CSS |
| Build | `packages/dsh-android-ui/scripts/build.mjs` (workspace `tsc` + copy `src/client.js` → `dist/`) | `tsc -p tsconfig.json` then copy |
| Tests | `packages/dsh-android-ui/test/{dom-harness.ts,plugin.spec.ts}` | 21 tests; harness is a hand-rolled DOM (jsdom is not available offline and would report zero rects anyway) |
| Kotlin bridge | `android/app/src/main/java/dev/dshinstant/app/shell/AndroidUiBridge.kt` + `android/app/src/test/java/dev/dshinstant/app/shell/AndroidUiBridgeTest.kt` | 5 JVM tests; `:app:testArm64DebugUnitTest` green |
| Kotlin wiring | `MainActivity.kt` (`onBackPressed`, `pushPageViewport`, page/insets hooks) | `:app:assembleArm64Debug` green |
| Runtime | `packages/bundle-android-app/cordis.patch.yml` + `package.json`, `runtime-builder/pack-dsh.mjs` | dump-config row resolves; packer checks pass |
| Evidence | `docs/tasks/10-dump-config.log` | composed tree, `OK: all structural checks passed` |

## Contract decisions

### Back gesture (`window.__DSH_ANDROID_BACK__`)

The shell still owns the gesture; the plugin only consumes it when it has a
layer to close. `AndroidUiBridge.BACK_PROBE` evaluates
`window.__DSH_ANDROID_BACK__` and answers one of three states:

| Answer | Meaning | Shell action |
| --- | --- | --- |
| `consumed` | the plugin closed a layer | stop; nothing else happens |
| `pass` | the plugin is active but has nothing to close | fall through to the original `OverlayProbe` + `BackRouter` + `Escape` path |
| `absent` | no plugin on this page (original remote host, boot page) | same fall-through |

The three-state answer is why the fallback survives: `false` cannot distinguish
"plugin present and idle" from "no plugin", and the shell must keep its own
behaviour for original hosts that never load `@dsh-instant/dsh-android-ui`.

Priority, in order:

1. topmost visible `[role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"]`
   → dispatch a bubbling `keydown`/`Escape` (upstream `useModalLayer` closes the
   top layer and calls `preventDefault`, so the browser's own Escape handlers
   keep working);
2. expanded right panel → `ctx.sidebarRight.isExpanded()` → `toggleExpanded()`;
3. open left drawer → `[data-shortcut-modal="sidebar"]` visible **and** wider
   than 120 px → `ctx.layout.toggleSidebar()`;
4. any other global panel → `ctx.layout.panelInfo.activePanelId !== null` →
   `ctx.layout.selectPanel(null)`;
5. otherwise return `false` so Kotlin runs its double-back exit confirm.

Two deliberate deviations from the task text, both recorded because they change
behaviour:

- **`ctx.sidebarRight.toggleExpanded()` instead of `ctx.layout.closeRightbar()`.**
  `closeRightbar()` is a *report* from the rightbar occupant, not a request:
  `LayoutController.closeRightbar()` only flips `rightbarShown` in the frame
  store, and `ui-sidebar-right` re-reports `openRightbar(true)` on its next
  render, so calling it from a plugin desynchronises the frame instead of
  closing the panel. `ctx.sidebarRight` is the cross-plugin service the
  sidebar-right plugin publishes (`packages/client/ui-sidebar-right/src/client/index.ts:186`)
  and `toggleExpanded()` is its documented "collapse the column" entry point.
  The lookup is **optional** (try `ctx.get('sidebarRight')`, then a property
  read, both guarded) and is **not** added to `inject`: the lean
  `bundle-android-client` profile does not load `ui-sidebar-right`, and a
  mandatory dependency would make the plugin unloadable there.
- **Visibility rules are shared with the shell's `OverlayProbe`.** Dialogs,
  menus and the drawer use the same selectors and the same "visible = has
  rects, ≥ 8 px, not hidden" test, so the plugin and the shell can never
  disagree about what is on screen.

### Viewport contract (`window.__DSH_ANDROID_VIEWPORT__`)

The shell pushes one record after every page load, resize and inset change:

```js
{ insets: { top, right, bottom, left }, ime: { height }, viewport: { height } }
```

The plugin writes these custom properties on `document.documentElement`:

| Property | Source |
| --- | --- |
| `--dsh-android-inset-top` / `-right` / `-bottom` / `-left` | system bars ∪ display cutout, in CSS px |
| `--dsh-android-ime-height` | keyboard height above the visible frame, in CSS px |
| `--dsh-android-viewport-height` | WebView height, in CSS px |

It also toggles `data-dsh-android-ime="1"` while the keyboard is up. The shell
keeps `windowSoftInputMode="adjustResize"` and de-pads the page (insets are
applied to the Android `root` view, not to the page), so these variables are a
*fallback* for the layers that do not follow `adjustResize`: `position: fixed`
overlays, `100dvh` fullscreen dialogs and bottom composers. `pushPageViewport`
divides the Android physical pixels by the display density before sending —
a WebView maps 1 CSS px to 1 dp, so dividing is what makes the numbers usable
in CSS — and debounces on the computed signature so an unchanged inset pass
costs no JS bridge call.

### Gating

`html[data-dsh-android-host]` is set only when **both** hold:

- `navigator.userAgent` contains `DshInstantShell/1` (the shell already appends
  that token at `MainActivity.kt:419-436`), and
- `matchMedia('(pointer: coarse)')` matches.

The `matchMedia` change listener removes the attribute, the `<style>` element,
all variables and the two globals when a fine pointer appears, so a desktop
browser pointed at the shared page is never touched. CSS itself is scoped by the
attribute rather than a `@media (pointer: coarse)` block: CSS cannot read the
user agent, and the attribute already encodes both halves of the gate. A test
walks the compiled CSS and fails if any selector escapes the attribute scope.

`data-dsh-adapt="off"` on a subtree restores natural sizing (`min-width` /
`min-height` back to `auto`) for plugins that manage their own touch layout.

### Touch targets and overflow

- `[role="menuitem"]`, `[role="menuitemcheckbox"]`, `[role="menuitemradio"]`,
  `[role="option"]` get `min-height: 44px`; helper classes
  `.dsh-android-touch-target` (44 × 44), `.dsh-android-safe-top`,
  `.dsh-android-safe-bottom`, `.dsh-android-fullscreen`,
  `.dsh-android-above-keyboard` are available to the app's own components.
- `body { max-width: 100vw; overflow-x: clip; overscroll-behavior-x: contain }`
  plus `table`/`pre` internal horizontal scrolling
  (`overflow-x: auto; overscroll-behavior-x: contain`) keeps wide tables and
  long code blocks inside the 390 px viewport and stops an inner scroll from
  reaching the system back gesture.
- Dialogs cap at `--dsh-android-dialog-max-height`
  (`calc(var(--dsh-android-viewport-height) - 16px)`), tightened in landscape
  with `@media (orientation: landscape) and (max-height: 500px)`.

### Not done on purpose

- **No new UI copy**, so §2.2.4 (locale) has nothing to translate — the plugin
  renders no text. Any future copy must go through `ctx.locale`.
- **No haptics.** `ctx.android.haptics` is a *host* service
  (`packages/dsh-android/src/types.ts`); the browser bundle cannot reach it
  without a host→client RPC, and `navigator.vibrate` needs the `VIBRATE`
  permission plus a user-facing toggle. §2.2.3 marks haptics optional, so it is
  deferred rather than faked.
- **No reconnect/auth UI.** See [Remaining work](#remaining-work).

## Tests

`packages/dsh-android-ui/test/plugin.spec.ts` (21 tests):

- activation: native WebView + coarse pointer installs the style, sets the
  attribute and exports `__DSH_ANDROID_BACK__` / `__DSH_ANDROID_VIEWPORT__`;
  desktop UA, fine pointer, or a missing `__ModuleLoader__` install nothing;
- priority order: modal → right panel → drawer → global panel → `false`, one
  assertion per level and one end-to-end order walk;
- an invisible drawer (zero width) or an unregistered dialog element does not
  consume the back event;
- Escape is dispatched to the dialog element, bubbles, and does not carry
  `ctrl`/`alt`/`meta`;
- a pre-existing `__DSH_ANDROID_BACK__`/`__DSH_ANDROID_VIEWPORT__` is restored
  by dispose, and a handler installed *after* activation is left in place (the
  plugin only restores what it replaced);
- viewport records map to the six variables (including missing `insets`
  defaults), and a later record refreshes them;
- dispose removes the `<style>` element, clears every variable, removes both
  attributes, deletes or restores the globals, drops the `matchMedia` listener
  and leaves the layout untouched; re-applying after dispose works;
- a pointer change to fine tears everything down; a change to coarse while
  active is a no-op;
- CSS: every selector is scoped, and the touch-target plus horizontal-overflow
  rules exist.

`AndroidUiBridgeTest.kt` (5 tests): `consumed()` accepts only `"consumed"`;
`BACK_PROBE` guards the function and catches; `viewportScript` renders every
coordinate and clamps negatives.

## Verification

```powershell
pnpm --filter @dsh-instant/dsh-android-ui run typecheck   # exit 0
pnpm --filter @dsh-instant/dsh-android-ui run test        # 21 passed
pnpm --filter @dsh-instant/dsh-android-ui run build        # dist/{client.js,index.js}
cd android; .\gradlew.bat :app:testArm64DebugUnitTest      # BUILD SUCCESSFUL
cd android; .\gradlew.bat :app:assembleArm64Debug          # BUILD SUCCESSFUL, 14 s
node runtime-builder/pack-dsh.mjs --reuse-stage --json     # checks passed, no problems
# the staged runtime ships the freshly built bundle: sha256(stage/.../dist/client.js)
# equals sha256(packages/dsh-android-ui/dist/client.js)
# profile composition (see docs/tasks/10-dump-config.log)
node runtime-builder\.work\check-task10.mjs <android dump>  # OK: 231 rows, 10 dsh-instant-* rows
```

The composed tree contains the new row once and still satisfies the task 06
invariants (no duplicate ids, `office-kit` disabled, `webserver` on
`127.0.0.1:0`, `web-runtime` without browser output, sqlite
`openAt: first-search`, `hmr.root: []`).

## Remaining work

`docs/tasks/10-android-ui-polish-plugin.md` §5.3 requires every P0/P1 item in
`s5-webview-ux-report.md` §6 to be verified solved. Two of those are shell or
upstream work this plugin cannot perform — it runs late in the page, cannot see
the `/api/remote.mux` state, and must never inject native capability:

| Report item | Status after this task | Where it belongs |
| --- | --- | --- |
| P1 hard disconnect: SPA stays white while the shell dot is green | open. Needs the shell's periodic same-origin probe (`fetch('/')`), yellow-then-red indicator and auto reload, plus the upstream backoff/snapshot reconnect. | `MainActivity`/host health + upstream |
| P1 401: blank home + login card, shell cannot tell | open. Needs an explicit signal (login URL or a `dsh-unauthorized` response) and a "re-login" action. | `dsh-remote-transport`/shell |
| P2 whale widget covers the composer's bottom-right buttons | open, by design. It is a user plugin; this task adds `data-dsh-adapt="off"` and the safe-area variables the widget can adopt, but does not hide other plugins' UI. | demo profile owner |
| P2 no "re-login" entry when adding a host | open. Clears the origin cookie and returns to the host list. | shell host list |
| P3 release cannot use cleartext LAN http | open, decision deferred. | task 09/11 |

Device acceptance (§5.2) is also pending: the five-level back walk, the 390 px
regression pass (wide tables, long code, floating IME), the canary/third-party
conflict pass, and hot-disable/re-enable on the Plugins page.

## Notes for reviewers

- The bundle is a **script**, not a module: it has no `export`s and publishes
  through `window.__ModuleLoader__.load({ id, factory })`. Keeping it export-free
  is what lets the loader evaluate it and lets the tests evaluate the same file
  under Node.
- `src/client.js` and `dist/client.js` are byte-identical by construction; the
  build only copies. Never edit `dist/`.
- The style element is the single source of truth for every visual change, so
  disabling the plugin removes all of it in one step — that is the §2.2.5
  uninstallability requirement, and a test asserts the `<style>` node is gone
  after dispose.
