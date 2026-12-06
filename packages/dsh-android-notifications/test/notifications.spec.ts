import { describe, expect, it, vi } from 'vitest';

import type { AndroidCapabilityApi, AndroidNotificationRequest } from '@dsh-instant/dsh-android';

import { apply, type AndroidNotificationsContext } from '../src/index.js';

type Listener = (...args: never[]) => unknown;

class FakeBus {
  readonly listeners = new Map<string, Set<Listener>>();

  on(event: string, listener: Listener): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      (listener as (...values: unknown[]) => unknown)(...args);
    }
  }

  count(): number {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

function fakeAndroid(
  post: (input: AndroidNotificationRequest) => Promise<{ posted: boolean; suppressedBy?: 'foreground' | 'permission-denied' | 'service-unavailable'; key?: string }> = async () => ({ posted: true }),
): AndroidCapabilityApi {
  return {
    notifications: {
      post: vi.fn(post),
      cancel: vi.fn(async () => true),
    },
  } as unknown as AndroidCapabilityApi;
}

function makeHarness(android: AndroidCapabilityApi, config = {}): {
  ctx: AndroidNotificationsContext;
  bus: FakeBus;
  posts: AndroidNotificationRequest[];
  cleanup: () => void;
} {
  const bus = new FakeBus();
  const posts: AndroidNotificationRequest[] = [];
  const wrapped: AndroidCapabilityApi = {
    ...android,
    notifications: {
      ...android.notifications,
      post: (input) => {
        posts.push(input);
        return android.notifications.post(input);
      },
    },
  };
  let cleanup: (() => void) | undefined;
  const ctx: AndroidNotificationsContext = {
    android: wrapped,
    effect(callback) {
      cleanup = callback() ?? undefined;
      return () => {
        cleanup?.();
      };
    },
    on: bus.on.bind(bus),
  };
  apply(ctx, config);
  return {
    ctx,
    bus,
    posts,
    cleanup: () => {
      cleanup?.();
    },
  };
}

const TURN = (sessionId: string, turn: number) => ({
  agent: { session: { id: sessionId } },
  turn,
});

describe('android notification consumer', () => {
  it('posts one background-only notification per completed turn', async () => {
    const post = vi.fn(async () => ({ posted: true }));
    const harness = makeHarness(fakeAndroid(post));

    harness.bus.emit('agent/turn-stopping', TURN('s1', 3));
    harness.bus.emit('agent/turn-stopping', TURN('s1', 3));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'dsh:turn:s1:3',
        sessionId: 's1',
        category: 'agent-turn',
        onlyWhenBackground: true,
      }),
    );
    harness.cleanup();
  });

  it('keeps foreground delivery silent but does not throw', async () => {
    const post = vi.fn(async () => ({ posted: false, suppressedBy: 'foreground' as const }));
    const harness = makeHarness(fakeAndroid(post));

    harness.bus.emit('agent/turn-stopping', TURN('s2', 1));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(harness.posts[0]?.onlyWhenBackground).toBe(true);
    harness.cleanup();
  });

  it('notifies once per pending approval and delegates the waterfall', async () => {
    const post = vi.fn(async () => ({ posted: true }));
    const harness = makeHarness(fakeAndroid(post));

    const next = vi.fn(() => 'allowed-once');
    harness.bus.emit(
      'approval/request',
      {
        agent: { session: { id: 's3' } },
        callId: 'call-1',
        toolName: 'run_code',
      },
      next,
    );
    harness.bus.emit(
      'approval/request',
      {
        agent: { session: { id: 's3' } },
        callId: 'call-1',
        toolName: 'run_code',
      },
      next,
    );

    expect(next).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'dsh:approval:s3:call-1', category: 'approval' }),
    );
    harness.cleanup();
  });

  it('allows a new approval notification after a new turn starts', async () => {
    const post = vi.fn(async () => ({ posted: true }));
    const harness = makeHarness(fakeAndroid(post));

    harness.bus.emit('approval/request', {
      agent: { session: { id: 's4' } },
      callId: 'call-1',
      toolName: 'bash',
    });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    harness.bus.emit('agent/status', { agent: { session: { id: 's4' } }, status: 'running' });
    harness.bus.emit('approval/request', {
      agent: { session: { id: 's4' } },
      callId: 'call-1',
      toolName: 'bash',
    });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    harness.cleanup();
  });

  it('swallows capability failures', async () => {
    const harness = makeHarness(
      fakeAndroid(async () => {
        throw new Error('PERMISSION_DENIED');
      }),
    );

    expect(() => harness.bus.emit('agent/turn-stopping', TURN('s5', 1))).not.toThrow();
    await vi.waitFor(() => expect(harness.posts).toHaveLength(1));
    harness.cleanup();
  });

  it('unsubscribes through ctx.effect and stays inert afterwards', async () => {
    const post = vi.fn(async () => ({ posted: true }));
    const harness = makeHarness(fakeAndroid(post));
    expect(harness.bus.count()).toBe(3);

    harness.cleanup();
    expect(harness.bus.count()).toBe(0);
    harness.bus.emit('agent/turn-stopping', TURN('s6', 1));
    await Promise.resolve();
    expect(post).not.toHaveBeenCalled();
  });

  it('honours enabled:false without subscribing', () => {
    const harness = makeHarness(fakeAndroid(), { enabled: false });
    expect(harness.bus.count()).toBe(0);
    harness.cleanup();
  });
});
