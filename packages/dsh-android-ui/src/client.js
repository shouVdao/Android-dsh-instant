/**
 * Client half of `@dsh-instant/dsh-android-ui`.
 *
 * A thin, incremental layer that only activates inside the DSH Android shell
 * (WebView user agent contains {@link HOST_MARKER}) on a coarse-pointer device:
 *
 * 1. Back-gesture stack — publishes `window.__DSH_ANDROID_BACK__`, which the
 *    Kotlin shell calls before its own overlay probe. Priority: top modal or
 *    popup → expanded right panel → open drawer → global panel → root
 *    conversation (returns `false` so the shell keeps its double-back exit).
 * 2. Viewport sink — `window.__DSH_ANDROID_VIEWPORT__(geometry)` maps the shell's
 *    safe-area / keyboard / viewport report onto CSS custom properties.
 * 3. Composer Enter-to-newline — on Android soft keyboards there is no
 *    Shift+Enter; plain Enter inside `[data-composer-input]` (when not
 *    composing and no completion menu is open) is promoted to `shiftKey: true`
 *    before Lexical's keydown listener runs, so Enter inserts a line break
 *    while the Send button (or hardware Ctrl/Cmd+Enter) submits.
 * 4. Stylesheet — scoped under `html[data-dsh-android-host]`, every rule either
 *    additive or reversible; `data-dsh-adapt="off"` opts an element out.
 *
 * The file is a hand-written browser ESM bundle: it must not use `import`,
 * `export`, JSX or TypeScript. `factory()` returns the Cordis plugin object for
 * `window.__ModuleLoader__`, and `globalThis.__DSH_ANDROID_UI__` exposes the
 * internals to the jsdom-free unit tests in `test/`.
 *
 * @module @dsh-instant/dsh-android-ui/client
 */
;(function (global) {
  'use strict';

  var LOADER_ID = '@dsh-instant/dsh-android-ui';
  /** Marker the Kotlin shell appends to the WebView user agent. */
  var HOST_MARKER = 'DshInstantShell/1';
  var BACK_HANDLER = '__DSH_ANDROID_BACK__';
  var VIEWPORT_SINK = '__DSH_ANDROID_VIEWPORT__';
  var ROOT_ATTRIBUTE = 'data-dsh-android-host';
  var IME_ATTRIBUTE = 'data-dsh-android-ime';
  var STYLE_ATTRIBUTE = 'data-dsh-android-ui';
  var ENTER_HINT_ATTRIBUTE = 'data-dsh-android-enter-hint';
  var COARSE_POINTER_QUERY = '(pointer: coarse)';
  var MENU_SELECTOR = '[data-menu-popup], [role="menu"]';
  var COMPLETION_MENU_SELECTOR = '[role="listbox"], ' + MENU_SELECTOR;
  var OVERLAY_SELECTOR = '[role="dialog"][aria-modal="true"], ' + MENU_SELECTOR;
  var DRAWER_SELECTOR = '[data-shortcut-modal="sidebar"]';
  var COMPOSER_SELECTOR = '[data-composer-input]';
  var DRAWER_MIN_WIDTH = 120;
  var VARIABLES = [
    '--dsh-android-inset-top',
    '--dsh-android-inset-right',
    '--dsh-android-inset-bottom',
    '--dsh-android-inset-left',
    '--dsh-android-ime-height',
    '--dsh-android-viewport-height',
  ];

  /* eslint-disable */
  var CSS = [
    '/* Incremental Android WebView polish. Scoped to the shell; nothing is',
    '   replaced and every rule can be opted out with data-dsh-adapt="off". */',
    'html[data-dsh-android-host] {',
    '  --dsh-android-inset-top: 0px;',
    '  --dsh-android-inset-right: 0px;',
    '  --dsh-android-inset-bottom: 0px;',
    '  --dsh-android-inset-left: 0px;',
    '  --dsh-android-ime-height: 0px;',
    '  --dsh-android-viewport-height: 100dvh;',
    '  --dsh-android-touch-target: 44px;',
    '}',
    '',
    '/* The page never scrolls sideways: wide content scrolls in its own box. */',
    'html[data-dsh-android-host] body {',
    '  max-width: 100vw;',
    '  overflow-x: clip;',
    '  overscroll-behavior-x: contain;',
    '}',
    '',
    '/* Markdown tables: internal horizontal scrolling instead of a wide page. */',
    "html[data-dsh-android-host] :where(table:not([data-dsh-adapt='off'])) {",
    '  display: block;',
    '  max-width: 100%;',
    '  overflow-x: auto;',
    '  overscroll-behavior-x: contain;',
    '  -webkit-overflow-scrolling: touch;',
    '}',
    '',
    '/* Code blocks: horizontal scrolling that never chains into a back gesture. */',
    "html[data-dsh-android-host] :where(pre:not([data-dsh-adapt='off'])) {",
    '  max-width: 100%;',
    '  overflow-x: auto;',
    '  overscroll-behavior-x: contain;',
    '  -webkit-overflow-scrolling: touch;',
    '}',
    '',
    '/* Popups and dialogs keep their own scroll; the page behind must not move. */',
    "html[data-dsh-android-host] :where([data-menu-popup], [role='menu'], [role='dialog'][aria-modal='true']) {",
    '  overscroll-behavior: contain;',
    '}',
    '',
    '/* Touch targets: menu rows are the highest-risk surface at 390px. */',
    'html[data-dsh-android-host] :where(',
    "  [role='menuitem'], [role='menuitemcheckbox'], [role='menuitemradio'],",
    "  [role='option']:not([data-dsh-adapt='off'])",
    ') {',
    '  min-height: var(--dsh-android-touch-target);',
    '}',
    '',
    '/* Opt-in helpers for plugin-owned surfaces. */',
    "html[data-dsh-android-host] :where(.dsh-android-touch-target:not([data-dsh-adapt='off'])) {",
    '  min-width: var(--dsh-android-touch-target);',
    '  min-height: var(--dsh-android-touch-target);',
    '}',
    'html[data-dsh-android-host] :where(.dsh-android-safe-top) {',
    '  padding-top: var(--dsh-android-inset-top);',
    '}',
    'html[data-dsh-android-host] :where(.dsh-android-safe-bottom) {',
    '  padding-bottom: var(--dsh-android-inset-bottom);',
    '}',
    'html[data-dsh-android-host] :where(.dsh-android-fullscreen) {',
    '  height: var(--dsh-android-viewport-height);',
    '}',
    'html[data-dsh-android-host][data-dsh-android-ime="1"] :where(.dsh-android-above-keyboard) {',
    '  bottom: calc(var(--dsh-android-ime-height) + var(--dsh-android-inset-bottom));',
    '}',
    '',
    '/* Explicit opt-out restores the untouched element. */',
    "html[data-dsh-android-host] :where([data-dsh-adapt='off']) {",
    '  min-width: auto;',
    '  min-height: auto;',
    '}',
    '',
    '/* Foldables and landscape: dialogs must fit the usable height. */',
    "html[data-dsh-android-host] :where([role='dialog'][aria-modal='true']) {",
    '  max-height: var(--dsh-android-dialog-max-height, calc(var(--dsh-android-viewport-height) - 16px));',
    '}',
    '@media (orientation: landscape) and (max-height: 500px) {',
    '  html[data-dsh-android-host] {',
    '    --dsh-android-dialog-max-height: calc(var(--dsh-android-viewport-height) - 8px);',
    '  }',
    '}',
  ].join('\n');
  /* eslint-enable */

  /** Coerce a shell-reported measurement into a safe, non-negative CSS pixel value. */
  function cssPixels(value) {
    var number = typeof value === 'number' ? value : Number(value);
    if (!isFinite(number) || number <= 0) return '0px';
    return Math.round(number) + 'px';
  }

  /** Read a finite number, for payload sanitising. */
  function finiteNumber(value, fallback) {
    var number = typeof value === 'number' ? value : Number(value);
    if (!isFinite(number)) return fallback;
    return number;
  }

  function elementWidth(element) {
    var rect = element.getBoundingClientRect ? element.getBoundingClientRect() : null;
    return rect && isFinite(rect.width) ? rect.width : 0;
  }

  /**
   * The shell's own visibility test (OverlayProbe.visible), kept identical so
   * both halves agree on what "open" means.
   */
  function isVisible(win, element) {
    if (!element) return false;
    var rects = element.getClientRects ? element.getClientRects() : [];
    var rect = element.getBoundingClientRect ? element.getBoundingClientRect() : null;
    var width = rect && isFinite(rect.width) ? rect.width : 0;
    var height = rect && isFinite(rect.height) ? rect.height : 0;
    if (!rects || rects.length === 0 || width < 8 || height < 8) return false;
    var style = win.getComputedStyle ? win.getComputedStyle(element) : null;
    if (style) {
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      if (Number(style.opacity) === 0) return false;
    }
    return true;
  }

  /** Last visible match in document order, i.e. the layer on top. */
  function topMostVisible(win, doc, selector) {
    var nodes = doc.querySelectorAll ? doc.querySelectorAll(selector) : [];
    for (var index = nodes.length - 1; index >= 0; index -= 1) {
      var node = nodes[index];
      if (isVisible(win, node)) return node;
    }
    return null;
  }

  /**
   * Close the top layer the way the product itself does: a bubbling `keydown`
   * for Escape, which `useModalLayer` handles (it calls preventDefault before
   * closing, so `defaultPrevented` tells us whether the layer reacted).
   */
  function dispatchEscape(win, doc, overlay) {
    var init = {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      bubbles: true,
      cancelable: true,
    };
    var target = overlay || doc.activeElement || doc;
    var KeyboardEventCtor = typeof win.KeyboardEvent === 'function' ? win.KeyboardEvent : null;
    var event = KeyboardEventCtor
      ? new KeyboardEventCtor('keydown', init)
      : Object.assign({ type: 'keydown', defaultPrevented: false, preventDefault: function () { this.defaultPrevented = true; } }, init);
    target.dispatchEvent(event);
    return event;
  }

  /** Optional cross-plugin service (`sidebarRight`), never injected: it may be absent. */
  function optionalService(ctx, name) {
    try {
      if (ctx && typeof ctx.get === 'function') {
        var provided = ctx.get(name);
        if (provided) return provided;
      }
    } catch (_error) {
      /* Service not provided in this profile. */
    }
    try {
      var service = ctx ? ctx[name] : null;
      return service || null;
    } catch (_error) {
      return null;
    }
  }

  /** `ctx.layout.panelInfo` is a HostObservable; accept snapshot-style and plain objects. */
  function activePanelId(layout) {
    var info = layout && layout.panelInfo;
    if (!info) return null;
    try {
      var snapshot = typeof info.getSnapshot === 'function' ? info.getSnapshot() : typeof info.get === 'function' ? info.get() : info;
      if (!snapshot) return null;
      var id = snapshot.activePanelId;
      return id === undefined ? null : id;
    } catch (_error) {
      return null;
    }
  }

  /** Walk up from an event target to find the enclosing composer surface, if any. */
  function findComposerInput(node) {
    var current = node;
    if (current && current.nodeType === 3) current = current.parentElement || current.parentNode;
    if (current && typeof current.closest === 'function') return current.closest(COMPOSER_SELECTOR);
    while (current) {
      if (typeof current.hasAttribute === 'function' && current.hasAttribute('data-composer-input')) return current;
      current = current.parentElement || current.parentNode;
    }
    return null;
  }

  /** True when the element or any ancestor opted out via `data-dsh-adapt="off"`. */
  function isOptedOut(node) {
    var current = node;
    if (current && current.nodeType === 3) current = current.parentElement || current.parentNode;
    if (current && typeof current.closest === 'function') return Boolean(current.closest('[data-dsh-adapt="off"]'));
    while (current) {
      if (typeof current.getAttribute === 'function' && current.getAttribute('data-dsh-adapt') === 'off') return true;
      current = current.parentElement || current.parentNode;
    }
    return false;
  }

  /** True for an unmodified, non-composing Enter keydown event. */
  function isPlainEnter(event) {
    if (!event) return false;
    if (event.isComposing || event.keyCode === 229) return false;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')) return false;
    return event.key === 'Enter' || event.keyCode === 13;
  }

  /** The five-level back stack. Returns true only when the page consumed the press. */
  function consumeBack(ctx, win, doc) {
    // 1. Top modal, popup menu or approval popup.
    var overlay = topMostVisible(win, doc, OVERLAY_SELECTOR);
    if (overlay) {
      dispatchEscape(win, doc, overlay);
      return true;
    }

    var layout = ctx ? ctx.layout : null;
    if (!layout) return false;

    // 2. Expanded (or floating) right panel.
    var rightPanel = optionalService(ctx, 'sidebarRight');
    if (rightPanel && typeof rightPanel.isExpanded === 'function' && rightPanel.isExpanded()) {
      if (typeof rightPanel.toggleExpanded === 'function') {
        rightPanel.toggleExpanded();
        return true;
      }
    }

    // 3. Drawer: the product's own marker, visible and wider than its rail.
    var drawer = doc.querySelector ? doc.querySelector(DRAWER_SELECTOR) : null;
    if (drawer && isVisible(win, drawer) && elementWidth(drawer) > DRAWER_MIN_WIDTH) {
      if (typeof layout.toggleSidebar === 'function') {
        layout.toggleSidebar();
        return true;
      }
    }

    // 4. Global panel (Settings, Plugins, …) back to the conversation.
    var panelId = activePanelId(layout);
    if (panelId !== null && panelId !== undefined && typeof layout.selectPanel === 'function') {
      try {
        layout.selectPanel(null);
        return true;
      } catch (_error) {
        return false;
      }
    }

    // 5. Root conversation: hand the press back for the double-back exit.
    return false;
  }

  function createPlugin(env) {
    var win = env.window;
    var doc = env.document;
    var state = {
      ctx: null,
      enabled: false,
      style: null,
      media: null,
      mediaListener: null,
      backHandler: undefined,
      viewportHandler: undefined,
      composerKeyDown: null,
      composerInteract: null,
      previousBack: undefined,
      previousViewport: undefined,
      lastViewport: null,
      disposed: false,
    };

    function isAndroidHostPage() {
      var agent = win.navigator && typeof win.navigator.userAgent === 'string' ? win.navigator.userAgent : '';
      return agent.indexOf(HOST_MARKER) !== -1;
    }

    function isCoarsePointer() {
      return Boolean(state.media && state.media.matches);
    }

    function applyViewport(payload) {
      var root = doc.documentElement;
      if (!root || !root.style || typeof root.style.setProperty !== 'function') return null;
      var insets = payload && payload.insets ? payload.insets : {};
      var ime = payload && payload.ime ? payload.ime : {};
      var viewport = payload && payload.viewport ? payload.viewport : {};
      var imeHeight = Math.max(0, finiteNumber(ime.height, 0));
      var values = {
        '--dsh-android-inset-top': cssPixels(insets.top),
        '--dsh-android-inset-right': cssPixels(insets.right),
        '--dsh-android-inset-bottom': cssPixels(insets.bottom),
        '--dsh-android-inset-left': cssPixels(insets.left),
        '--dsh-android-ime-height': cssPixels(imeHeight),
        '--dsh-android-viewport-height': cssPixels(viewport.height || win.innerHeight),
      };
      for (var name in values) {
        if (Object.prototype.hasOwnProperty.call(values, name)) root.style.setProperty(name, values[name]);
      }
      if (imeHeight > 0) root.setAttribute(IME_ATTRIBUTE, '1');
      else root.removeAttribute(IME_ATTRIBUTE);
      state.lastViewport = payload;
      return values;
    }

    function installStyle() {
      if (state.style) return;
      var style = doc.createElement('style');
      style.setAttribute(STYLE_ATTRIBUTE, '');
      style.textContent = CSS;
      if (doc.head && typeof doc.head.appendChild === 'function') doc.head.appendChild(style);
      state.style = style;
    }

    function removeStyle() {
      if (!state.style) return;
      if (typeof state.style.remove === 'function') state.style.remove();
      else if (doc.head && typeof doc.head.removeChild === 'function') doc.head.removeChild(state.style);
      state.style = null;
    }

    function clearVariables() {
      var root = doc.documentElement;
      if (!root || !root.style || typeof root.style.removeProperty !== 'function') return;
      for (var index = 0; index < VARIABLES.length; index += 1) root.style.removeProperty(VARIABLES[index]);
      if (root.removeAttribute) root.removeAttribute(IME_ATTRIBUTE);
    }

    function applyEnterKeyHint(composer) {
      if (!composer || isOptedOut(composer)) return;
      if (typeof composer.getAttribute !== 'function' || typeof composer.setAttribute !== 'function') return;
      if (composer.getAttribute('enterkeyhint')) return;
      composer.setAttribute('enterkeyhint', 'enter');
      composer.setAttribute(ENTER_HINT_ATTRIBUTE, '1');
    }

    function clearEnterKeyHints() {
      var nodes = doc.querySelectorAll ? doc.querySelectorAll('[' + ENTER_HINT_ATTRIBUTE + ']') : [];
      for (var index = 0; index < nodes.length; index += 1) {
        var node = nodes[index];
        if (node && typeof node.removeAttribute === 'function') {
          node.removeAttribute('enterkeyhint');
          node.removeAttribute(ENTER_HINT_ATTRIBUTE);
        }
      }
    }

    function installComposerBehavior() {
      var composers = doc.querySelectorAll ? doc.querySelectorAll(COMPOSER_SELECTOR) : [];
      for (var index = 0; index < composers.length; index += 1) applyEnterKeyHint(composers[index]);
      if (typeof doc.addEventListener !== 'function') return;
      state.composerKeyDown = function onComposerKeyDown(event) {
        if (!state.enabled || state.disposed) return;
        if (!isPlainEnter(event)) return;
        var composer = findComposerInput((event && event.target) || doc.activeElement);
        if (!composer || isOptedOut(composer)) return;
        if (topMostVisible(win, doc, COMPLETION_MENU_SELECTOR)) return;
        try {
          Object.defineProperty(event, 'shiftKey', {
            configurable: true,
            get: function () { return true; },
          });
        } catch (_error) {
          /* Leave non-configurable synthetic events untouched. */
        }
      };
      state.composerInteract = function onComposerInteract(event) {
        if (!state.enabled || state.disposed) return;
        var composer = findComposerInput(event && event.target);
        if (composer) applyEnterKeyHint(composer);
      };
      doc.addEventListener('keydown', state.composerKeyDown, true);
      doc.addEventListener('focusin', state.composerInteract, true);
      doc.addEventListener('pointerdown', state.composerInteract, true);
    }

    function removeComposerBehavior() {
      if (typeof doc.removeEventListener === 'function') {
        if (state.composerKeyDown) doc.removeEventListener('keydown', state.composerKeyDown, true);
        if (state.composerInteract) {
          doc.removeEventListener('focusin', state.composerInteract, true);
          doc.removeEventListener('pointerdown', state.composerInteract, true);
        }
      }
      state.composerKeyDown = null;
      state.composerInteract = null;
      clearEnterKeyHints();
    }

    function activate() {
      installStyle();
      installComposerBehavior();
      if (doc.documentElement && doc.documentElement.setAttribute) doc.documentElement.setAttribute(ROOT_ATTRIBUTE, '');
      state.previousBack = win[BACK_HANDLER];
      state.backHandler = function back() {
        if (!state.enabled || state.disposed) return false;
        return consumeBack(state.ctx, win, doc);
      };
      win[BACK_HANDLER] = state.backHandler;
      state.previousViewport = win[VIEWPORT_SINK];
      state.viewportHandler = function reportViewport(payload) {
        if (!state.enabled || state.disposed) return null;
        return applyViewport(payload);
      };
      win[VIEWPORT_SINK] = state.viewportHandler;
      if (state.lastViewport) applyViewport(state.lastViewport);
      else applyViewport({ viewport: { height: win.innerHeight }, ime: { height: 0 } });
    }

    function deactivate() {
      removeComposerBehavior();
      removeStyle();
      clearVariables();
      if (doc.documentElement && doc.documentElement.removeAttribute) doc.documentElement.removeAttribute(ROOT_ATTRIBUTE);
      // Restore only what this plugin installed: a later occupant (or a hot reload
      // that swapped the handler) keeps its own global.
      if (win[BACK_HANDLER] === state.backHandler) {
        if (state.previousBack === undefined) delete win[BACK_HANDLER];
        else win[BACK_HANDLER] = state.previousBack;
      }
      if (win[VIEWPORT_SINK] === state.viewportHandler) {
        if (state.previousViewport === undefined) delete win[VIEWPORT_SINK];
        else win[VIEWPORT_SINK] = state.previousViewport;
      }
      state.backHandler = undefined;
      state.viewportHandler = undefined;
      state.previousBack = undefined;
      state.previousViewport = undefined;
    }

    function syncEnabled() {
      if (state.disposed) return;
      var next = isAndroidHostPage() && isCoarsePointer();
      if (next === state.enabled) return;
      state.enabled = next;
      if (next) activate();
      else deactivate();
    }

    function dispose() {
      if (state.disposed) return;
      state.disposed = true;
      if (state.media && state.mediaListener && typeof state.media.removeEventListener === 'function') {
        state.media.removeEventListener('change', state.mediaListener);
      }
      if (state.enabled) {
        state.enabled = false;
        deactivate();
      }
      state.media = null;
      state.mediaListener = null;
      state.ctx = null;
      state.lastViewport = null;
    }

    return {
      name: 'android-ui',
      inject: ['layout'],
      apply: function apply(ctx) {
        if (state.ctx) return;
        state.ctx = ctx;
        state.media = typeof win.matchMedia === 'function' ? win.matchMedia(COARSE_POINTER_QUERY) : null;
        state.mediaListener = syncEnabled;
        if (state.media && typeof state.media.addEventListener === 'function') {
          state.media.addEventListener('change', state.mediaListener);
        }
        syncEnabled();
        if (ctx && typeof ctx.effect === 'function') ctx.effect(function () { return dispose; });
      },
    };
  }

  var api = {
    LOADER_ID: LOADER_ID,
    HOST_MARKER: HOST_MARKER,
    BACK_HANDLER: BACK_HANDLER,
    VIEWPORT_SINK: VIEWPORT_SINK,
    ROOT_ATTRIBUTE: ROOT_ATTRIBUTE,
    IME_ATTRIBUTE: IME_ATTRIBUTE,
    STYLE_ATTRIBUTE: STYLE_ATTRIBUTE,
    CSS: CSS,
    createPlugin: createPlugin,
  };

  global.__DSH_ANDROID_UI__ = api;

  if (typeof window !== 'undefined' && window && window.__ModuleLoader__) {
    window.__ModuleLoader__.load({
      id: LOADER_ID,
      factory: function factory() {
        return createPlugin({ window: window, document: window.document });
      },
    });
  }

  return api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
