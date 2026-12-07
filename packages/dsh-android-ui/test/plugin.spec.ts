import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FakeDocument,
  FakeElement,
  FakeEvent,
  FakeWindow,
  androidUserAgent,
  type FakeMediaQueryList,
} from './dom-harness.js';

/**
 * The Client half ships as a hand-written browser bundle: it has no `export`s
 * (the Client Loader evaluates it as a script) and it publishes its testable
 * surface on `globalThis.__DSH_ANDROID_UI__`.
 */
const clientSource = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8');

const OVERLAY_SELECTOR = '[role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"]';
const COMPLETION_MENU_SELECTOR = '[role="listbox"], [data-menu-popup], [role="menu"]';
const DRAWER_SELECTOR = '[data-shortcut-modal="sidebar"]';
const SCOPE = 'html[data-dsh-android-host]';

interface ClientPlugin {
  readonly name: string;
  readonly inject: readonly string[];
  apply(ctx: FakeContext): void;
}

interface ClientBundle {
  readonly LOADER_ID: string;
  readonly HOST_MARKER: string;
  readonly BACK_HANDLER: string;
  readonly VIEWPORT_SINK: string;
  readonly ROOT_ATTRIBUTE: string;
  readonly IME_ATTRIBUTE: string;
  readonly STYLE_ATTRIBUTE: string;
  readonly CSS: string;
  createPlugin(env: { window: FakeWindow; document: FakeDocument }): ClientPlugin;
}

type Mock = ReturnType<typeof vi.fn>;

interface FakeLayout {
  panelInfo: { getSnapshot(): { activePanelId: string | null } };
  toggleSidebar: Mock;
  selectPanel: Mock;
  closeRightbar: Mock;
}

interface FakeSidebarRight {
  isExpanded: Mock;
  toggleExpanded: Mock;
}

interface FakeContext {
  layout: FakeLayout;
  effect(fn: () => () => void): () => void;
  get(name: string): unknown;
}

function loadBundle(): ClientBundle {
  const api = new Function(`${clientSource}\n;return globalThis.__DSH_ANDROID_UI__;`)() as ClientBundle | undefined;
  if (!api || typeof api.createPlugin !== 'function') {
    throw new Error('the Client bundle did not publish __DSH_ANDROID_UI__');
  }
  return api;
}

const bundle = loadBundle();

interface HarnessOptions {
  readonly userAgent?: string;
  readonly coarse?: boolean;
  readonly panelId?: string | null;
  readonly rightPanelExpanded?: boolean;
  readonly previousHandlers?: boolean;
}

interface Harness {
  readonly win: FakeWindow;
  readonly doc: FakeDocument;
  readonly layout: FakeLayout;
  readonly panel: { activePanelId: string | null };
  readonly rightPanel: { expanded: boolean } | undefined;
  readonly coarse: FakeMediaQueryList;
  readonly plugin: ClientPlugin;
  back(): boolean;
  viewport(payload: unknown): unknown;
  dispose(): void;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const doc = new FakeDocument();
  const win = new FakeWindow();
  win.navigator = { userAgent: options.userAgent ?? androidUserAgent() };
  win.coarse.matches = options.coarse ?? true;

  const panel = { activePanelId: options.panelId ?? null };
  const layout: FakeLayout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: panel.activePanelId }) },
    toggleSidebar: vi.fn(),
    selectPanel: vi.fn(),
    closeRightbar: vi.fn(),
  };

  const services = new Map<string, unknown>();
  let rightPanel: { expanded: boolean } | undefined;
  let sidebarRight: FakeSidebarRight | undefined;
  if (options.rightPanelExpanded !== undefined) {
    rightPanel = { expanded: options.rightPanelExpanded };
    sidebarRight = {
      isExpanded: vi.fn(() => rightPanel?.expanded === true),
      toggleExpanded: vi.fn(() => {
        if (rightPanel) rightPanel.expanded = false;
      }),
    };
    services.set('sidebarRight', sidebarRight);
  }

  const disposers: Array<() => void> = [];
  const ctx: FakeContext = {
    layout,
    effect(fn) {
      const dispose = fn();
      disposers.push(dispose);
      return dispose;
    },
    get(name) {
      return services.get(name) ?? null;
    },
  };

  if (options.previousHandlers === true) {
    win[bundle.BACK_HANDLER] = () => 'previous-back';
    win[bundle.VIEWPORT_SINK] = () => 'previous-viewport';
  }

  const plugin = bundle.createPlugin({ window: win, document: doc });
  plugin.apply(ctx);

  return {
    win,
    doc,
    layout,
    panel,
    rightPanel,
    coarse: win.coarse,
    plugin,
    back: () => (win[bundle.BACK_HANDLER] as () => boolean)(),
    viewport: (payload) => (win[bundle.VIEWPORT_SINK] as (value: unknown) => unknown)(payload),
    dispose: () => {
      for (const disposer of disposers.splice(0)) disposer();
    },
  };
}

function styleElements(doc: FakeDocument): readonly FakeElement[] {
  return doc.head.children.filter((element) => element.tagName === 'style');
}

function registerOverlay(doc: FakeDocument, selector = OVERLAY_SELECTOR): FakeElement {
  return doc.register(selector, new FakeElement('div', { width: 390, height: 400 }));
}

/** Every CSS rule must stay inside the shell scope; `@media` wrappers are fine. */
function unscopedSelectors(css: string): readonly string[] {
  const unscoped: string[] = [];
  const stack: boolean[] = [];
  let buffer = '';
  for (const character of css) {
    if (character === '{') {
      const selector = buffer.trim();
      const isAtRule = selector.startsWith('@');
      stack.push(isAtRule);
      if (!isAtRule && !selector.includes(SCOPE)) unscoped.push(selector);
      buffer = '';
    } else if (character === '}') {
      stack.pop();
      buffer = '';
    } else {
      buffer += character;
    }
  }
  return unscoped;
}

describe('dsh-android-ui Client bundle shape', () => {
  it('is a Cordis Client plugin that declares only the layout dependency', () => {
    const harness = createHarness();
    expect(harness.plugin.name).toBe('android-ui');
    expect(harness.plugin.inject).toEqual(['layout']);
    expect(bundle.LOADER_ID).toBe('@dsh-instant/dsh-android-ui');
    expect(bundle.HOST_MARKER).toBe('DshInstantShell/1');
  });

  it('ships CSS that never leaves the shell scope', () => {
    expect(bundle.CSS).toContain(SCOPE);
    expect(bundle.CSS).toContain('data-dsh-android-ime');
    expect(unscopedSelectors(bundle.CSS)).toEqual([]);
  });
});

describe('activation gate', () => {
  it('activates inside the Android shell on a coarse pointer', () => {
    const harness = createHarness();
    const { doc, win, layout } = harness;

    expect(styleElements(doc)).toHaveLength(1);
    const style = styleElements(doc)[0] as FakeElement;
    expect(style.getAttribute(bundle.STYLE_ATTRIBUTE)).toBe('');
    expect(style.textContent).toBe(bundle.CSS);
    expect(doc.documentElement.hasAttribute(bundle.ROOT_ATTRIBUTE)).toBe(true);
    expect(typeof win[bundle.BACK_HANDLER]).toBe('function');
    expect(typeof win[bundle.VIEWPORT_SINK]).toBe('function');
    expect(win.queries).toContain('(pointer: coarse)');
    // Seeding the variables is not a navigation: no layout call happens.
    expect(layout.toggleSidebar).not.toHaveBeenCalled();
    expect(layout.selectPanel).not.toHaveBeenCalled();
  });

  it('stays inert for a desktop browser user agent', () => {
    const harness = createHarness({ userAgent: androidUserAgent('').replace(' Mobile', '') });
    const { doc, win } = harness;

    expect(styleElements(doc)).toHaveLength(0);
    expect(doc.documentElement.hasAttribute(bundle.ROOT_ATTRIBUTE)).toBe(false);
    expect(win[bundle.BACK_HANDLER]).toBeUndefined();
    expect(win[bundle.VIEWPORT_SINK]).toBeUndefined();
  });

  it('stays inert on a fine pointer', () => {
    const harness = createHarness({ coarse: false });
    const { doc, win } = harness;

    expect(styleElements(doc)).toHaveLength(0);
    expect(doc.documentElement.hasAttribute(bundle.ROOT_ATTRIBUTE)).toBe(false);
    expect(win[bundle.BACK_HANDLER]).toBeUndefined();
  });

  it('tears itself down when the pointer becomes fine', () => {
    const harness = createHarness();
    harness.coarse.matches = false;
    harness.coarse.emitChange();

    expect(styleElements(harness.doc)).toHaveLength(0);
    expect(harness.doc.documentElement.hasAttribute(bundle.ROOT_ATTRIBUTE)).toBe(false);
    expect(harness.win[bundle.BACK_HANDLER]).toBeUndefined();
  });
});

describe('back gesture priority', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness({ panelId: 'settings', rightPanelExpanded: true });
    harness.panel.activePanelId = 'settings';
  });

  it('dismisses the top overlay with Escape before anything else', () => {
    const overlay = registerOverlay(harness.doc);
    expect(harness.back()).toBe(true);

    expect(harness.doc.dispatches).toHaveLength(1);
    const record = harness.doc.dispatches[0];
    expect(record?.target).toBe(overlay);
    expect(record?.event.type).toBe('keydown');
    expect(record?.event['key']).toBe('Escape');
    expect(record?.event['code']).toBe('Escape');
    expect(record?.event['bubbles']).toBe(true);
    // The product's own useModalLayer listener owns preventDefault().
    expect(record?.event.defaultPrevented).toBe(false);
    expect(harness.rightPanel?.expanded).toBe(true);
    expect(harness.layout.toggleSidebar).not.toHaveBeenCalled();
    expect(harness.layout.selectPanel).not.toHaveBeenCalled();
  });

  it('collapses an expanded right panel next', () => {
    expect(harness.back()).toBe(true);
    expect(harness.doc.dispatches).toHaveLength(0);
    expect(harness.layout.toggleSidebar).not.toHaveBeenCalled();
    expect(harness.layout.closeRightbar).not.toHaveBeenCalled();
    expect(harness.rightPanel?.expanded).toBe(false);
  });

  it('closes the drawer after the right panel and before a global panel', () => {
    if (harness.rightPanel) harness.rightPanel.expanded = false;
    harness.doc.register(DRAWER_SELECTOR, new FakeElement('aside', { width: 320, height: 700 }));

    expect(harness.back()).toBe(true);
    expect(harness.layout.toggleSidebar).toHaveBeenCalledTimes(1);
    expect(harness.layout.selectPanel).not.toHaveBeenCalled();
  });

  it('leaves a global panel back to the conversation', () => {
    if (harness.rightPanel) harness.rightPanel.expanded = false;
    expect(harness.back()).toBe(true);
    expect(harness.layout.selectPanel).toHaveBeenCalledWith(null);
  });

  it('hands the press back to the shell at the root conversation', () => {
    if (harness.rightPanel) harness.rightPanel.expanded = false;
    harness.panel.activePanelId = null;
    expect(harness.back()).toBe(false);
    expect(harness.doc.dispatches).toHaveLength(0);
    expect(harness.layout.toggleSidebar).not.toHaveBeenCalled();
    expect(harness.layout.selectPanel).not.toHaveBeenCalled();
  });

  it('never consumes an invisible drawer', () => {
    if (harness.rightPanel) harness.rightPanel.expanded = false;
    harness.panel.activePanelId = null;
    harness.doc.register(DRAWER_SELECTOR, new FakeElement('aside', { width: 56, height: 700 }));

    expect(harness.back()).toBe(false);
    expect(harness.layout.toggleSidebar).not.toHaveBeenCalled();
  });

  it('never consumes a hidden overlay', () => {
    if (harness.rightPanel) harness.rightPanel.expanded = false;
    harness.panel.activePanelId = null;
    const hidden = registerOverlay(harness.doc);
    hidden.computed.display = 'none';

    expect(harness.back()).toBe(false);
    expect(harness.doc.dispatches).toHaveLength(0);
  });

  it('consumes exactly one layer per press, in priority order', () => {
    const overlay = registerOverlay(harness.doc);
    const drawer = harness.doc.register(DRAWER_SELECTOR, new FakeElement('aside', { width: 320, height: 700 }));

    // 1. overlay
    expect(harness.back()).toBe(true);
    expect(harness.doc.dispatches).toHaveLength(1);
    harness.doc.unregister(OVERLAY_SELECTOR, overlay);

    // 2. right panel
    expect(harness.back()).toBe(true);
    expect(harness.rightPanel?.expanded).toBe(false);

    // 3. drawer
    expect(harness.back()).toBe(true);
    expect(harness.layout.toggleSidebar).toHaveBeenCalledTimes(1);
    harness.doc.unregister(DRAWER_SELECTOR, drawer);

    // 4. global panel
    expect(harness.back()).toBe(true);
    expect(harness.layout.selectPanel).toHaveBeenCalledWith(null);

    // 5. root conversation: the shell keeps the press.
    harness.panel.activePanelId = null;
    expect(harness.back()).toBe(false);
  });

  it('works without the optional sidebarRight service', () => {
    const lean = createHarness({ panelId: 'settings' });
    expect(lean.back()).toBe(true);
    expect(lean.layout.selectPanel).toHaveBeenCalledWith(null);
  });
});

describe('shell geometry bridge', () => {
  it('publishes system-bar insets, IME height and viewport height as CSS variables', () => {
    const harness = createHarness();
    const root = harness.doc.documentElement;

    harness.viewport({
      insets: { top: 24, right: 0, bottom: 48, left: 0 },
      ime: { height: 300 },
      viewport: { height: 800 },
    });

    expect(root.style.getPropertyValue('--dsh-android-inset-top')).toBe('24px');
    expect(root.style.getPropertyValue('--dsh-android-inset-bottom')).toBe('48px');
    expect(root.style.getPropertyValue('--dsh-android-ime-height')).toBe('300px');
    expect(root.style.getPropertyValue('--dsh-android-viewport-height')).toBe('800px');
    expect(root.getAttribute(bundle.IME_ATTRIBUTE)).toBe('1');

    harness.viewport({ insets: {}, ime: { height: 0 }, viewport: { height: 844 } });
    expect(root.style.getPropertyValue('--dsh-android-ime-height')).toBe('0px');
    expect(root.style.getPropertyValue('--dsh-android-viewport-height')).toBe('844px');
    expect(root.hasAttribute(bundle.IME_ATTRIBUTE)).toBe(false);
  });

  it('sanitises hostile or missing measurements to zero', () => {
    const harness = createHarness();
    const root = harness.doc.documentElement;

    harness.viewport({ insets: { top: -12, bottom: Number.NaN }, ime: { height: Number.NaN } });

    expect(root.style.getPropertyValue('--dsh-android-inset-top')).toBe('0px');
    expect(root.style.getPropertyValue('--dsh-android-inset-bottom')).toBe('0px');
    expect(root.style.getPropertyValue('--dsh-android-ime-height')).toBe('0px');
    expect(root.hasAttribute(bundle.IME_ATTRIBUTE)).toBe(false);
  });
});

describe('uninstallability', () => {
  it('removes styles, attributes, globals and variables on dispose', () => {
    const harness = createHarness();
    const root = harness.doc.documentElement;

    harness.viewport({ insets: { top: 24 }, ime: { height: 120 }, viewport: { height: 700 } });
    expect(harness.doc.dispatches).toHaveLength(0);

    harness.dispose();

    expect(styleElements(harness.doc)).toHaveLength(0);
    expect(root.hasAttribute(bundle.ROOT_ATTRIBUTE)).toBe(false);
    expect(root.hasAttribute(bundle.IME_ATTRIBUTE)).toBe(false);
    expect(root.style.getPropertyValue('--dsh-android-inset-top')).toBe('');
    expect(root.style.getPropertyValue('--dsh-android-viewport-height')).toBe('');
    expect(harness.win[bundle.BACK_HANDLER]).toBeUndefined();
    expect(harness.win[bundle.VIEWPORT_SINK]).toBeUndefined();
    expect(harness.coarse.listeners.size).toBe(0);
  });

  it('restores handlers that existed before the plugin was enabled', () => {
    const harness = createHarness({ previousHandlers: true });

    // While active the plugin owns both globals.
    expect(harness.back()).toBe(false);
    expect(typeof harness.win[bundle.VIEWPORT_SINK]).toBe('function');

    harness.dispose();

    expect((harness.win[bundle.BACK_HANDLER] as () => string)()).toBe('previous-back');
    expect((harness.win[bundle.VIEWPORT_SINK] as () => string)()).toBe('previous-viewport');
  });

  it('leaves a handler installed after activation alone', () => {
    const harness = createHarness();
    const foreignBack = () => 'foreign-back';
    const foreignViewport = () => 'foreign-viewport';
    harness.win[bundle.BACK_HANDLER] = foreignBack;
    harness.win[bundle.VIEWPORT_SINK] = foreignViewport;

    harness.dispose();

    expect(harness.win[bundle.BACK_HANDLER]).toBe(foreignBack);
    expect(harness.win[bundle.VIEWPORT_SINK]).toBe(foreignViewport);
  });

  it('stops consuming presses once disposed', () => {
    const harness = createHarness({ panelId: 'settings' });
    registerOverlay(harness.doc);
    harness.dispose();

    expect(harness.win[bundle.BACK_HANDLER]).toBeUndefined();
    expect(harness.doc.dispatches).toHaveLength(0);
    expect(harness.layout.selectPanel).not.toHaveBeenCalled();
  });
});

describe('Android composer Enter inserts newline', () => {
  function createComposer(doc: FakeDocument): FakeElement {
    const composer = new FakeElement('div', { width: 320, height: 44 });
    composer.ownerDocument = doc;
    composer.setAttribute('data-composer-input', '');
    return composer;
  }

  function enterEvent(overrides: Readonly<Record<string, unknown>> = {}): FakeEvent {
    return new FakeEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      ...overrides,
    });
  }

  it('promotes plain Enter inside [data-composer-input] to shiftKey=true for newline', () => {
    const harness = createHarness();
    const composer = createComposer(harness.doc);
    const event = enterEvent();

    composer.dispatchEvent(event);

    expect(event['shiftKey']).toBe(true);
  });

  it('promotes plain Enter from a child node inside [data-composer-input]', () => {
    const harness = createHarness();
    const composer = createComposer(harness.doc);
    const line = new FakeElement('p', { width: 300, height: 20 });
    line.ownerDocument = harness.doc;
    line.parentElement = composer;
    const event = enterEvent();

    line.dispatchEvent(event);

    expect(event['shiftKey']).toBe(true);
  });

  it('leaves plain Enter untouched when a completion popup menu is visible', () => {
    const harness = createHarness();
    const composer = createComposer(harness.doc);
    harness.doc.register(COMPLETION_MENU_SELECTOR, new FakeElement('div', { width: 280, height: 180 }));
    const event = enterEvent();

    composer.dispatchEvent(event);

    expect(event['shiftKey']).toBe(false);
  });

  it('leaves Ctrl+Enter, Meta+Enter, composing Enter, non-composer targets and opted-out elements untouched', () => {
    const harness = createHarness();
    const composer = createComposer(harness.doc);

    const ctrlEnter = enterEvent({ ctrlKey: true });
    composer.dispatchEvent(ctrlEnter);
    expect(ctrlEnter['shiftKey']).toBe(false);

    const metaEnter = enterEvent({ metaKey: true });
    composer.dispatchEvent(metaEnter);
    expect(metaEnter['shiftKey']).toBe(false);

    const composingEnter = enterEvent({ isComposing: true });
    composer.dispatchEvent(composingEnter);
    expect(composingEnter['shiftKey']).toBe(false);

    const ime229Enter = enterEvent({ keyCode: 229 });
    composer.dispatchEvent(ime229Enter);
    expect(ime229Enter['shiftKey']).toBe(false);

    const otherInput = new FakeElement('input', { width: 200, height: 32 });
    otherInput.ownerDocument = harness.doc;
    const otherEnter = enterEvent();
    otherInput.dispatchEvent(otherEnter);
    expect(otherEnter['shiftKey']).toBe(false);

    composer.setAttribute('data-dsh-adapt', 'off');
    const optedOutEnter = enterEvent();
    composer.dispatchEvent(optedOutEnter);
    expect(optedOutEnter['shiftKey']).toBe(false);
  });

  it('sets enterkeyhint="enter" on composer interaction and cleans up listeners on dispose', () => {
    const harness = createHarness();
    const composer = createComposer(harness.doc);
    harness.doc.register('[data-dsh-android-enter-hint]', composer);

    composer.dispatchEvent(new FakeEvent('focusin'));
    expect(composer.getAttribute('enterkeyhint')).toBe('enter');
    expect(harness.doc.listeners.length).toBeGreaterThan(0);

    harness.dispose();

    expect(harness.doc.listeners).toHaveLength(0);
    expect(composer.getAttribute('enterkeyhint')).toBeNull();
    const afterDispose = enterEvent();
    composer.dispatchEvent(afterDispose);
    expect(afterDispose['shiftKey']).toBe(false);
  });
});
