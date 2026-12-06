import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import * as AndroidAuth from '../src/index.js';
import {
  ANDROID_SESSION_COOKIE_NAME,
  isProtectedPluginPath,
  isValidAndroidCredential,
  normalizeRequestPathname,
  type AndroidAuthenticationProvider,
  type AndroidAuthContext,
  type AndroidAuthPeerAdmission,
  type AndroidAuthPeerScope,
  type AndroidAuthTrustRequest,
  type AndroidAuthWebContext,
} from '../src/index.js';

function makeCredential(): string {
  return randomBytes(32).toString('base64url');
}

interface Harness {
  ctx: AndroidAuthContext;
  authenticate(request: AndroidAuthTrustRequest): AndroidAuthPeerAdmission;
  dispatchWebRequest(req: Partial<IncomingMessage>): Promise<{
    status: number | undefined;
    headers: Record<string, string>;
    body: string;
    nextCalled: boolean;
  }>;
  dispose(): Promise<void>;
  createdPeers: AndroidAuthPeerScope[];
}

function createHarness(options: { originPolicy?: (req: AndroidAuthTrustRequest) => boolean } = {}): Harness {
  const providers = new Set<AndroidAuthenticationProvider>();
  const disposers: Array<() => void | Promise<void>> = [];
  const createdPeers: AndroidAuthPeerScope[] = [];
  const webListeners: Array<
    (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void>
  > = [];

  const authenticate = (request: AndroidAuthTrustRequest): AndroidAuthPeerAdmission => {
    if (request.signal?.aborted || request.socket?.destroyed) return { rejection: 401 };
    for (const provider of [...providers]) {
      const peer = provider.authenticate(request);
      if (peer !== undefined && !peer.signal.aborted) {
        return { peer };
      }
    }
    return { rejection: 401 };
  };

  const admit = (request: AndroidAuthTrustRequest): AndroidAuthPeerAdmission => {
    if (options.originPolicy && !options.originPolicy(request)) {
      return { rejection: 403 };
    }
    return authenticate(request);
  };

  const connection: AndroidAuthContext['connection'] = {
    createPeer(peerOptions) {
      const abort = new AbortController();
      const peer: AndroidAuthPeerScope = {
        id: `peer-${String(createdPeers.length + 1)}`,
        principal: peerOptions.principal,
        interactions: peerOptions.interactions ?? 'answer',
        signal: abort.signal,
        async dispose() {
          abort.abort(new Error('peer disposed'));
        },
      };
      createdPeers.push(peer);
      disposers.push(() => peer.dispose());
      return peer;
    },
    admit,
    authentication: {
      register(provider) {
        providers.add(provider);
        const unregister = (): void => {
          providers.delete(provider);
        };
        disposers.push(unregister);
        return unregister;
      },
    },
  };

  const webCtx: AndroidAuthWebContext = {
    connection,
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return () => {
        if (typeof cleanup === 'function') void cleanup();
      };
    },
    on(_event, listener) {
      webListeners.push(listener);
      const remove = (): void => {
        const index = webListeners.indexOf(listener);
        if (index >= 0) webListeners.splice(index, 1);
      };
      disposers.push(remove);
      return remove;
    },
  };

  const ctx: AndroidAuthContext = {
    connection,
    effect: webCtx.effect,
    inject(services, callback) {
      if (services.includes('webServer')) {
        callback(webCtx);
      }
    },
  };

  return {
    ctx,
    authenticate,
    createdPeers,
    async dispatchWebRequest(partialReq) {
      let status: number | undefined;
      const headers: Record<string, string> = {};
      let body = '';
      let nextCalled = false;

      const req = {
        url: '/',
        headers: {},
        socket: { destroyed: false },
        ...partialReq,
      } as unknown as IncomingMessage;

      const res = {
        destroyed: false,
        writeHead(code: number, hdrs?: Record<string, string>) {
          status = code;
          if (hdrs) Object.assign(headers, hdrs);
          return this;
        },
        end(chunk?: string) {
          if (typeof chunk === 'string') body += chunk;
          return this;
        },
      } as unknown as ServerResponse;

      let index = 0;
      const next = async (): Promise<void> => {
        const listener = webListeners[index];
        index += 1;
        if (listener !== undefined) {
          await listener(req, res, next);
          return;
        }
        nextCalled = true;
      };
      await next();
      return { status, headers, body, nextCalled };
    },
    async dispose() {
      for (const cleanup of disposers.splice(0).reverse()) {
        await cleanup();
      }
    },
  };
}

describe('dsh-android-auth Cordis plugin', () => {
  it('declares Cordis metadata aligned with ConnectionAuthentication', () => {
    expect(AndroidAuth.name).toBe('android-auth');
    expect(AndroidAuth.inject).toEqual(['connection', 'connection.authentication']);
  });

  it('authenticates valid dsh-android-session cookie and returns owner Peer', async () => {
    const harness = createHarness();
    const secret = makeCredential();
    AndroidAuth.apply(harness.ctx, { readSecret: () => secret });

    const admission = harness.authenticate({
      headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${secret}` },
    });
    expect('peer' in admission).toBe(true);
    if ('peer' in admission) {
      expect(admission.peer.principal).toEqual({ kind: 'owner' });
      expect(admission.peer.interactions).toBe('answer');
      expect(admission.peer).toBe(harness.createdPeers[0]);
    }

    // Also works with WHATWG Headers and alongside unrelated cookies.
    const withOthers = harness.authenticate({
      headers: new Headers({ cookie: `foo=1; ${ANDROID_SESSION_COOKIE_NAME}=${secret}; bar=2` }),
    });
    expect('peer' in withOthers).toBe(true);

    await harness.dispose();
  });

  it('returns 401 for missing, empty, wrong, malformed, or duplicate cookies', async () => {
    const harness = createHarness();
    const secret = makeCredential();
    AndroidAuth.apply(harness.ctx, { readSecret: () => secret });

    const invalidRequests: AndroidAuthTrustRequest[] = [
      { headers: {} },
      { headers: { cookie: '' } },
      { headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=` } },
      { headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=wrong` } },
      { headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${makeCredential()}` } },
      { headers: { cookie: `other-cookie=${secret}` } },
      // Non-canonical 43-char base64url (last char has non-zero trailing bits).
      { headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${'A'.repeat(42)}B` } },
      // Duplicate session cookie must be refused even if one matches.
      { headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${secret}; ${ANDROID_SESSION_COOKIE_NAME}=${secret}` } },
      { headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=wrong; ${ANDROID_SESSION_COOKIE_NAME}=${secret}` } },
    ];

    for (const req of invalidRequests) {
      expect(harness.authenticate(req)).toEqual({ rejection: 401 });
    }

    await harness.dispose();
  });

  it('rejects invalid startup credentials without echoing them', () => {
    const harness = createHarness();
    const badSecret = 'not-a-valid-256bit-secret-value';
    expect(() => AndroidAuth.apply(harness.ctx, { readSecret: () => badSecret })).toThrow(
      'android-auth: startup credential is invalid',
    );
    try {
      AndroidAuth.apply(harness.ctx, { readSecret: () => badSecret });
    } catch (error) {
      expect(String(error)).not.toContain(badSecret);
    }
  });

  it('revokes provider and disposes Peer on plugin unload', async () => {
    const harness = createHarness();
    const secret = makeCredential();
    AndroidAuth.apply(harness.ctx, { readSecret: () => secret });

    const before = harness.authenticate({ headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${secret}` } });
    expect('peer' in before).toBe(true);

    await harness.dispose();
    expect(harness.createdPeers[0]?.signal.aborted).toBe(true);

    const after = harness.authenticate({ headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${secret}` } });
    expect(after).toEqual({ rejection: 401 });
  });

  it('guards /plugins routes with authentication and Host/Origin checks', async () => {
    const originPolicy = vi.fn((req: AndroidAuthTrustRequest) => {
      const headers = req.headers as Record<string, string | undefined>;
      return headers['origin'] !== 'http://evil.example';
    });
    const harness = createHarness({ originPolicy });
    const secret = makeCredential();
    AndroidAuth.apply(harness.ctx, { readSecret: () => secret });

    // Unauthenticated /plugins request -> 401 with no-store.
    const unauth = await harness.dispatchWebRequest({ url: '/plugins/demo/client.js', headers: {} });
    expect(unauth.status).toBe(401);
    expect(unauth.headers['Cache-Control']).toBe('no-store');
    expect(unauth.nextCalled).toBe(false);

    // Encoded / traversal attempts targeting /plugins -> 401.
    const encoded = await harness.dispatchWebRequest({ url: '/%70lugins/demo/client.js', headers: {} });
    expect(encoded.status).toBe(401);
    expect(encoded.nextCalled).toBe(false);

    const traversed = await harness.dispatchWebRequest({ url: '/api/%2e%2e/plugins/demo/client.js', headers: {} });
    expect(traversed.status).toBe(401);
    expect(traversed.nextCalled).toBe(false);

    // Cross-site Origin on /plugins -> 403.
    const crossSite = await harness.dispatchWebRequest({
      url: '/plugins/demo/client.js',
      headers: {
        cookie: `${ANDROID_SESSION_COOKIE_NAME}=${secret}`,
        origin: 'http://evil.example',
      },
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers['Cache-Control']).toBe('no-store');
    expect(crossSite.nextCalled).toBe(false);

    // Authenticated same-origin /plugins request -> passes through.
    const allowed = await harness.dispatchWebRequest({
      url: '/plugins/demo/client.js',
      headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${secret}` },
    });
    expect(allowed.status).toBeUndefined();
    expect(allowed.nextCalled).toBe(true);

    // Non-plugin route passes through to upstream route handler.
    const other = await harness.dispatchWebRequest({ url: '/assets/app.js', headers: {} });
    expect(other.nextCalled).toBe(true);

    await harness.dispose();
  });
});

describe('credential and path normalization utilities', () => {
  it('validates canonical 32-byte base64url credentials strictly', () => {
    expect(isValidAndroidCredential(makeCredential())).toBe(true);
    expect(isValidAndroidCredential('A'.repeat(43))).toBe(true);
    expect(isValidAndroidCredential('A'.repeat(42) + 'B')).toBe(false);
    expect(isValidAndroidCredential('A'.repeat(42))).toBe(false);
    expect(isValidAndroidCredential('A'.repeat(44))).toBe(false);
    expect(isValidAndroidCredential(`${'A'.repeat(42)}+`)).toBe(false);
    expect(isValidAndroidCredential(null)).toBe(false);
  });

  it('normalizes traversal and percent-encoding when classifying /plugins', () => {
    expect(normalizeRequestPathname('/api/../internal/secret')).toBe('/internal/secret');
    expect(normalizeRequestPathname('/api/%2e%2e/secret')).toBe('/secret');
    expect(normalizeRequestPathname('/plugins/%00evil')).toBeUndefined();
    expect(isProtectedPluginPath('/plugins')).toBe(true);
    expect(isProtectedPluginPath('/plugins/foo/client.js')).toBe(true);
    expect(isProtectedPluginPath('/%70lugins/foo')).toBe(true);
    expect(isProtectedPluginPath('/x/%2e%2e/plugins/a')).toBe(true);
    expect(isProtectedPluginPath('/plugins-other/a')).toBe(false);
  });
});
