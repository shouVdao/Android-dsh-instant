/**
 * A tiny DOM/`window` harness for the Android UI Client bundle.
 *
 * `jsdom` is deliberately not a dependency of this repository, and jsdom would
 * not help anyway: it has no layout, so every `getBoundingClientRect()` is zero
 * and the visibility probes the bundle relies on could not be exercised. This
 * harness models exactly the surface the bundle touches.
 *
 * @module @dsh-instant/dsh-android-ui/test/dom-harness
 */

export interface FakeRect {
  width: number;
  height: number;
}

export interface FakeComputedStyle {
  visibility: string;
  display: string;
  opacity: string;
}

export class FakeStyle {
  readonly properties = new Map<string, string>();

  setProperty(name: string, value: string): void {
    this.properties.set(name, value);
  }

  removeProperty(name: string): string {
    const previous = this.properties.get(name) ?? '';
    this.properties.delete(name);
    return previous;
  }

  getPropertyValue(name: string): string {
    return this.properties.get(name) ?? '';
  }
}

export class FakeEvent {
  readonly type: string;
  defaultPrevented = false;
  [key: string]: unknown;

  constructor(type: string, init: Readonly<Record<string, unknown>> = {}) {
    this.type = type;
    for (const [key, value] of Object.entries(init)) this[key] = value;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

export interface DispatchRecord {
  target: unknown;
  event: FakeEvent;
}

export class FakeElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style = new FakeStyle();
  readonly events: FakeEvent[] = [];
  textContent = '';
  rect: FakeRect;
  computed: FakeComputedStyle = { visibility: 'visible', display: 'block', opacity: '1' };
  ownerDocument: FakeDocument | null = null;
  parentElement: FakeElement | null = null;

  constructor(tagName: string, rect: FakeRect = { width: 0, height: 0 }) {
    this.tagName = tagName;
    this.rect = rect;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getBoundingClientRect(): FakeRect & { top: number; left: number; right: number; bottom: number } {
    return {
      width: this.rect.width,
      height: this.rect.height,
      top: 0,
      left: 0,
      right: this.rect.width,
      bottom: this.rect.height,
    };
  }

  getClientRects(): ReadonlyArray<FakeRect> {
    return this.rect.width > 0 && this.rect.height > 0 ? [this.rect] : [];
  }

  dispatchEvent(event: FakeEvent): boolean {
    if (event['target'] === undefined) event['target'] = this;
    this.ownerDocument?.notifyListeners(event, true);
    this.events.push(event);
    this.ownerDocument?.dispatches.push({ target: this, event });
    this.ownerDocument?.notifyListeners(event, false);
    return !event.defaultPrevented;
  }

  remove(): void {
    this.ownerDocument?.head.removeChild(this);
  }
}

export class FakeHead {
  readonly children: FakeElement[] = [];

  appendChild(element: FakeElement): FakeElement {
    this.children.push(element);
    return element;
  }

  removeChild(element: FakeElement): FakeElement {
    const index = this.children.indexOf(element);
    if (index >= 0) this.children.splice(index, 1);
    return element;
  }
}

interface ListenerEntry {
  readonly type: string;
  readonly listener: (event: FakeEvent) => void;
  readonly capture: boolean;
}

export class FakeDocument {
  readonly documentElement = new FakeElement('html');
  readonly head = new FakeHead();
  readonly body = new FakeElement('body');
  readonly matches = new Map<string, FakeElement[]>();
  readonly dispatches: DispatchRecord[] = [];
  readonly listeners: ListenerEntry[] = [];
  activeElement: FakeElement | null = null;

  constructor() {
    this.documentElement.ownerDocument = this;
    this.body.ownerDocument = this;
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const exists = this.listeners.some(
      (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
    );
    if (!exists) this.listeners.push({ type, listener, capture });
  }

  removeEventListener(type: string, listener: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const index = this.listeners.findIndex(
      (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
    );
    if (index >= 0) this.listeners.splice(index, 1);
  }

  notifyListeners(event: FakeEvent, capture: boolean): void {
    for (const entry of [...this.listeners]) {
      if (entry.type === event.type && entry.capture === capture) entry.listener(event);
    }
  }

  querySelectorAll(selector: string): readonly FakeElement[] {
    return this.matches.get(selector) ?? [];
  }

  querySelector(selector: string): FakeElement | null {
    const list = this.querySelectorAll(selector);
    return list.length > 0 ? (list[list.length - 1] ?? null) : null;
  }

  createElement(tagName: string): FakeElement {
    const element = new FakeElement(tagName);
    element.ownerDocument = this;
    return element;
  }

  dispatchEvent(event: FakeEvent): boolean {
    this.notifyListeners(event, true);
    this.dispatches.push({ target: this, event });
    this.notifyListeners(event, false);
    return !event.defaultPrevented;
  }

  register(selector: string, element: FakeElement): FakeElement {
    element.ownerDocument = this;
    const list = this.matches.get(selector) ?? [];
    list.push(element);
    this.matches.set(selector, list);
    return element;
  }

  unregister(selector: string, element: FakeElement): void {
    const list = this.matches.get(selector) ?? [];
    const index = list.indexOf(element);
    if (index >= 0) list.splice(index, 1);
  }
}

export class FakeMediaQueryList {
  matches: boolean;
  readonly listeners = new Set<() => void>();

  constructor(matches: boolean) {
    this.matches = matches;
  }

  addEventListener(_type: string, listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: () => void): void {
    this.listeners.delete(listener);
  }

  emitChange(): void {
    for (const listener of this.listeners) listener();
  }
}

export class FakeWindow {
  [key: string]: unknown;
  navigator = {
    userAgent:
      'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.6668.100 Mobile Safari/537.36 DshInstantShell/1',
  };
  innerWidth = 390;
  innerHeight = 844;
  readonly coarse = new FakeMediaQueryList(true);
  readonly queries: string[] = [];
  readonly KeyboardEvent = FakeEvent;

  matchMedia(query: string): FakeMediaQueryList {
    this.queries.push(query);
    return this.coarse;
  }

  getComputedStyle(element: FakeElement): FakeComputedStyle {
    return element.computed;
  }
}

export function androidUserAgent(marker = ' DshInstantShell/1'): string {
  return `Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.6668.100 Mobile Safari/537.36${marker}`;
}
