/**
 * Structural views of the upstream runtime events the default Android
 * notification consumer listens to. They intentionally describe only the
 * fields this package reads, so the package compiles without the (private)
 * `@deepseek-ai/*` packages and never pins their internal types.
 */

/** `Agent` subset: only the session id is needed to route a click back. */
export interface AgentLike {
  readonly session: { readonly id: string };
}

/** Payload of the upstream `agent/status` event. */
export interface AgentStatusEventLike {
  readonly agent: AgentLike;
  readonly status: 'idle' | 'running';
}

/** Payload of the upstream `agent/turn-stopping` event. */
export interface AgentTurnStoppingEventLike {
  readonly agent: AgentLike;
  readonly turn: number;
}

/** Payload of the upstream `approval/request` waterfall event. */
export interface ApprovalRequestEventLike {
  readonly agent: AgentLike;
  readonly callId?: string;
  readonly toolName?: string;
}

export interface AndroidNotificationsConfig {
  /** Master switch for the default consumer. Default: true. */
  readonly enabled?: boolean;
  /** Post only while the app is backgrounded. Default: true. */
  readonly onlyWhenBackground?: boolean;
  /** Notify on completed agent turns. Default: true. */
  readonly notifyTurnComplete?: boolean;
  /**
   * Notify once per pending approval. Default: true.
   *
   * The listener stays a transparent waterfall delegate (`next()`) so it can
   * never answer or stall an approval by itself.
   */
  readonly notifyApprovalWait?: boolean;
  /** Prefix for notification keys. Default: `dsh`. */
  readonly keyPrefix?: string;
}
