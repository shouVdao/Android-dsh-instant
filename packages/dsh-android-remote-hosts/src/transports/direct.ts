/**
 * Built-in `direct` transport provider (Task 09 §2.2).
 *
 * Connects the Android WebView directly to a LAN/public `http(s)://` origin
 * with zero local proxy and zero subpath rewriting. When invoked from a
 * one-shot QR/token login flow, validates that the ephemeral URL stays on the
 * exact same bare origin and hands it back without persisting any secret.
 *
 * @module @dsh-instant/dsh-android-remote-hosts
 */

import {
  RemoteTransportError,
  type RemoteHostTransportConfig,
  type RemoteTransportEndpoint,
  type RemoteTransportProvider,
} from '@dsh-instant/dsh-remote-transport';

import { parseRemoteHostUrl, validateDirectOrigin } from '../url.js';

export const DIRECT_TRANSPORT_KIND = 'direct' as const;

export function createDirectTransportProvider(): RemoteTransportProvider {
  return {
    label: 'Direct (LAN / HTTPS)',
    requiresLoopback: false,

    async open(hostConfig: RemoteHostTransportConfig, signal?: AbortSignal): Promise<RemoteTransportEndpoint> {
      if (signal?.aborted) {
        throw new RemoteTransportError('ABORTED', 'direct transport open was aborted');
      }

      const rawOrigin = hostConfig.origin;
      if (typeof rawOrigin !== 'string' || rawOrigin.trim().length === 0) {
        throw new RemoteTransportError('INVALID_ENDPOINT', 'direct host requires an http(s) origin');
      }

      const origin = validateDirectOrigin(rawOrigin);
      if (origin === undefined) {
        throw new RemoteTransportError(
          'INVALID_ENDPOINT',
          'direct host origin must be a valid non-loopback http(s)://host[:port]',
        );
      }

      let url = origin;
      const oneShot = hostConfig.runtimeSecrets?.['oneShotNavigationUrl'];
      if (typeof oneShot === 'string' && oneShot.length > 0) {
        const parsed = parseRemoteHostUrl(oneShot);
        if (!parsed.ok || parsed.origin !== origin) {
          throw new RemoteTransportError(
            'INVALID_ENDPOINT',
            'one-shot login URL does not match the configured direct host origin',
          );
        }
        url = parsed.oneShotNavigationUrl ?? origin;
      }

      return {
        url,
        origin,
        async close(): Promise<void> {
          // Direct transport holds no local sockets or proxy resources.
        },
      };
    },
  };
}
