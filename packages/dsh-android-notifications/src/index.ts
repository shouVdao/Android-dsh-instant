import type {
  AndroidCapabilityApi,
  AndroidNotificationRequest,
} from '@dsh-instant/dsh-android';

import type {
  AgentLike,
  AgentStatusEventLike,
  AgentTurnStoppingEventLike,
  AndroidNotificationsConfig,
  ApprovalRequestEventLike,
} from './types.js';

export const name = 'android-notifications';

/**
 * The default consumer needs the capability definition to be provided under the
 * `android` service; Cordis resolves it lazily through `inject`.
 */
export const inject = ['android'] as const;

/** Minimal structural context: enough to register scoped effects and events. */
export interface AndroidNotificationsContext {
  readonly android: AndroidCapabilityApi;
  effect(callback: () => (() => void) | void, label?: string): () => void;
  on?<E extends string>(event: E, listener: (...args: never[]) => unknown): () => void;
}

export type {
  AgentLike,
  AgentStatusEventLike,
  AgentTurnStoppingEventLike,
  AndroidNotificationsConfig,
  ApprovalRequestEventLike,
} from './types.js';

const MAX_REMEMBERED_KEYS = 64;

/**
 * Default notification consumer.
 *
 * It subscribes to the upstream turn/approval lifecycle and posts through
 * `ctx.android.notifications.post`, leaving all background suppression and
 * notification plumbing to the Android side. Failures are swallowed on
 * purpose: a capability hiccup must never abort an agent turn.
 */
export class SessionNotifier {
  private readonly disposers: (() => void)[] = [];
  private readonly remembered = new Set<string>();
  private readonly runningSessions = new Set<string>();
  private stopped = false;

  constructor(
    private readonly ctx: AndroidNotificationsContext,
    private readonly config: AndroidNotificationsConfig = {},
  ) {}

  start(): void {
    if (this.config.enabled === false) return;
    const on = this.ctx.on;
    if (on === undefined) return;

    this.disposers.push(
      on('agent/status', (event: AgentStatusEventLike) => {
        this.onStatus(event);
      }),
    );
    if (this.config.notifyTurnComplete !== false) {
      this.disposers.push(
        on('agent/turn-stopping', (event: AgentTurnStoppingEventLike) => {
          this.onTurnStopping(event);
        }),
      );
    }
    if (this.config.notifyApprovalWait !== false) {
      this.disposers.push(
        on('approval/request', (request: ApprovalRequestEventLike, next?: () => unknown) => {
          this.onApprovalRequest(request);
          // Transparent waterfall delegate: never answer or stall the approval.
          return typeof next === 'function' ? next() : undefined;
        }),
      );
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // A disposed Cordis scope may already have dropped the listener.
      }
    }
    this.remembered.clear();
    this.runningSessions.clear();
  }

  private onStatus(event: AgentStatusEventLike): void {
    const sessionId = sessionOf(event.agent);
    if (sessionId === undefined) return;
    if (event.status === 'running') {
      // A new turn started: allow its approval notification to fire again.
      this.runningSessions.add(sessionId);
      for (const key of [...this.remembered]) {
        if (key.includes(`:approval:${sessionId}:`)) this.remembered.delete(key);
      }
    } else {
      this.runningSessions.delete(sessionId);
    }
  }

  private onTurnStopping(event: AgentTurnStoppingEventLike): void {
    const sessionId = sessionOf(event.agent);
    if (sessionId === undefined) return;
    const turn = typeof event.turn === 'number' ? event.turn : 0;
    const key = `${this.prefix}:turn:${sessionId}:${turn}`;
    if (!this.remember(key)) return;
    void this.post(
      {
        key,
        title: 'DSH turn completed',
        body: `Session ${sessionId} finished its turn.`,
        sessionId,
        category: 'agent-turn',
      },
      key,
    );
  }

  private onApprovalRequest(request: ApprovalRequestEventLike): void {
    if (this.config.enabled === false) return;
    const sessionId = sessionOf(request.agent);
    if (sessionId === undefined) return;
    const scope = request.callId ?? request.toolName ?? 'request';
    const key = `${this.prefix}:approval:${sessionId}:${scope}`;
    if (!this.remember(key)) return;
    void this.post(
      {
        key,
        title: 'DSH needs your approval',
        body:
          request.toolName === undefined
            ? `Session ${sessionId} is waiting for approval.`
            : `Session ${sessionId} is waiting to run ${request.toolName}.`,
        sessionId,
        category: 'approval',
      },
      key,
    );
  }

  private remember(key: string): boolean {
    if (this.remembered.has(key)) return false;
    this.remembered.add(key);
    if (this.remembered.size > MAX_REMEMBERED_KEYS) {
      const oldest = this.remembered.values().next().value;
      if (oldest !== undefined) this.remembered.delete(oldest);
    }
    return true;
  }

  private async post(notification: AndroidNotificationRequest, key: string): Promise<void> {
    try {
      await this.ctx.android.notifications.post({
        ...notification,
        key,
        onlyWhenBackground: this.config.onlyWhenBackground !== false,
      });
    } catch {
      // Missing permission / user cancellation / unavailable bridge: never throw
      // into the turn lifecycle from a convenience notification.
    }
  }

  private get prefix(): string {
    return this.config.keyPrefix ?? 'dsh';
  }
}

function sessionOf(agent: AgentLike | undefined): string | undefined {
  const id = agent?.session?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Default plugin entry: keeps one consumer for the plugin's lifetime and
 * unsubscribes it through `ctx.effect` when the plugin fiber is disposed.
 */
export function apply(ctx: AndroidNotificationsContext, config: AndroidNotificationsConfig = {}): void {
  const notifier = new SessionNotifier(ctx, config);
  ctx.effect(() => {
    notifier.start();
    return () => {
      notifier.stop();
    };
  }, 'android-notifications');
}
