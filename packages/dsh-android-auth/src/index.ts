/**
 * Android loopback authentication Provider plugin for Cordis.
 *
 * Aligned with upstream `@deepseek-ai/dsh-host-authentication-desktop`:
 * registers an `AuthenticationProvider` via `ctx.connection.authentication.register(...)`
 * without modifying any upstream code, owns one `owner` PeerScope, verifies the
 * single-use `dsh-android-session` cookie in constant time, and guards `/plugins`
 * dynamic module routes through `ctx.connection.admit(...)`.
 *
 * @module @dsh-instant/dsh-android-auth
 */

import { Buffer } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  ANDROID_SESSION_COOKIE_NAME,
  constantTimeVerifyCredential,
  extractSingleCookieValue,
  isProtectedPluginPath,
  isValidAndroidCredential,
  type HeaderBag,
} from './credential.js';

export {
  ANDROID_CREDENTIAL_BYTES,
  ANDROID_CREDENTIAL_LENGTH,
  ANDROID_SESSION_COOKIE_NAME,
  constantTimeVerifyCredential,
  extractSingleCookieValue,
  isProtectedPluginPath,
  isValidAndroidCredential,
  normalizeRequestPathname,
  type HeaderBag,
} from './credential.js';

export {
  AndroidAuthHandshakeEnd,
  createSocketFrameChannel,
  HOST_AUTH_PROTOCOL_VERSION,
  MAX_IPC_FRAME_BYTES,
  receiveAndroidCredential,
  type AndroidAuthChannel,
  type AndroidCredentialReceipt,
  type ReceiveAndroidCredentialOptions,
  type SocketFrameChannel,
} from './handshake.js';

/** Minimal structural representation of upstream `PeerScope`. */
export interface AndroidAuthPeerScope {
  readonly id: string;
  readonly principal: { readonly kind: 'owner' } | { readonly kind: string };
  readonly interactions: 'answer' | 'none';
  readonly signal: AbortSignal;
  dispose(): Promise<void>;
}

/** Minimal structural representation of upstream `ConnectionTrustRequest`. */
export interface AndroidAuthTrustRequest {
  readonly headers: HeaderBag;
  readonly signal?: AbortSignal | undefined;
  readonly socket?: { readonly destroyed: boolean } | undefined;
}

/** Minimal structural representation of upstream `PeerAdmission`. */
export type AndroidAuthPeerAdmission =
  | { readonly peer: AndroidAuthPeerScope }
  | { readonly rejection: 401 | 403 | 503 };

/** Minimal structural representation of upstream `AuthenticationProvider`. */
export interface AndroidAuthenticationProvider {
  authenticate(request: AndroidAuthTrustRequest): AndroidAuthPeerScope | undefined;
}

/** Minimal structural representation of upstream Cordis `Context` services this plugin uses. */
export interface AndroidAuthContext {
  readonly connection: {
    createPeer(options: {
      readonly principal: { readonly kind: 'owner' };
      readonly interactions?: 'answer' | 'none';
    }): AndroidAuthPeerScope;
    admit(request: AndroidAuthTrustRequest): AndroidAuthPeerAdmission;
    readonly authentication: {
      register(provider: AndroidAuthenticationProvider): () => Promise<void> | void;
    };
  };
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): () => void;
  inject?(
    services: readonly string[],
    callback: (ctx: AndroidAuthWebContext) => void,
  ): unknown;
}

export interface AndroidAuthWebContext extends AndroidAuthContext {
  on(
    event: 'webserver/request',
    listener: (
      request: IncomingMessage,
      response: ServerResponse,
      next: () => Promise<void>,
    ) => Promise<void>,
  ): () => void;
}

/** Stable Cordis plugin name. */
export const name = 'android-auth';

/** Services required before this authentication provider can mount. */
export const inject = ['connection', 'connection.authentication'] as const;

/** In-memory startup input supplied by the Android host bootstrap. */
export interface Config {
  /** Read the 256-bit base64url credential already validated on the private IPC channel. */
  readSecret: () => string;
  /**
   * Enforce authenticated admission on `/plugins` and `/plugins/*` dynamic module routes
   * whenever `webServer` is mounted (defaults to `true`).
   */
  protectPluginRoutes?: boolean;
}

/**
 * Own one Android loopback owner Peer and register its constant-time cookie verifier.
 *
 * When `webServer` is mounted and `protectPluginRoutes` is not `false`, this plugin also
 * enforces `ctx.connection.admit(request)` on `/plugins` and `/plugins/*` so unauthenticated
 * local apps cannot probe loaded plugin bundles while keeping upstream `Host`/`Origin`
 * checks intact.
 */
export function apply(ctx: AndroidAuthContext, config: Config): void {
  const secret = config.readSecret();
  if (!isValidAndroidCredential(secret)) {
    throw new Error('android-auth: startup credential is invalid');
  }

  const expected = Buffer.from(secret, 'ascii');
  ctx.effect(() => () => {
    expected.fill(0);
  }, 'android-auth: wipe credential');

  const peer = ctx.connection.createPeer({
    principal: { kind: 'owner' },
    interactions: 'answer',
  });

  ctx.connection.authentication.register({
    authenticate(request: AndroidAuthTrustRequest): AndroidAuthPeerScope | undefined {
      if (peer.signal.aborted || request.signal?.aborted || request.socket?.destroyed) {
        return undefined;
      }
      const value = extractSingleCookieValue(request.headers, ANDROID_SESSION_COOKIE_NAME);
      if (value === undefined) return undefined;
      return constantTimeVerifyCredential(value, expected) ? peer : undefined;
    },
  });

  if (config.protectPluginRoutes !== false && typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.on('webserver/request', async (request, response, next) => {
        if (request.socket?.destroyed || response.destroyed) return;
        const rawUrl = request.url ?? '/';
        if (!isProtectedPluginPath(rawUrl)) {
          await next();
          return;
        }
        const admission = webCtx.connection.admit(request);
        if ('rejection' in admission) {
          response.writeHead(admission.rejection, { 'Cache-Control': 'no-store' });
          response.end(
            admission.rejection === 401
              ? 'unauthorized'
              : admission.rejection === 503
                ? 'authentication unavailable'
                : 'forbidden',
          );
          return;
        }
        await next();
      });
    });
  }
}
