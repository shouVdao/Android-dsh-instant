/**
 * Typed `AndroidCapabilityApi` on top of {@link CapabilityClient}.
 *
 * Every request/response is validated here: the native host is trusted code,
 * but a malformed response must surface as `UNAVAILABLE`, never as a half-typed
 * object that leaks into plugin logic.
 *
 * @module @dsh-instant/dsh-android-bridge
 */

import type { JsonValue } from '@dsh-instant/android-protocol';

import {
  ANDROID_CAPABILITY_LIMITS,
  AndroidCapabilityError,
  type AndroidCapabilityApi,
  type AndroidDeviceInfo,
  type AndroidHapticStyle,
  type AndroidHostActivateEvent,
  type AndroidHostSwitchRequest,
  type AndroidHostsSnapshot,
  type AndroidNetworkChangedEvent,
  type AndroidNotificationClick,
  type AndroidNotificationReceipt,
  type AndroidNotificationRequest,
  type AndroidPickedDirectory,
  type AndroidPickedDocument,
  type AndroidProfileMode,
  type AndroidQrScanOptions,
  type AndroidQrScanResult,
  type AndroidShareHandler,
  type AndroidSharePayload,
  type AndroidSshKeyImportRequest,
  type AndroidSshKeyInfo,
  type AndroidStagedFile,
  type AndroidTunnelStateUpdate,
} from '@dsh-instant/dsh-android';

import { CAPABILITY_METHODS } from './frames.js';
import type { CapabilityClient } from './client.js';

const HAPTIC_STYLES: readonly AndroidHapticStyle[] = [
  'light',
  'medium',
  'heavy',
  'selection',
  'success',
  'warning',
  'error',
];

const CATEGORIES = ['agent-turn', 'approval', 'info'] as const;

export interface CapabilityApiBundle {
  readonly api: AndroidCapabilityApi;
  /** Feed a `share.received` event payload; invalid payloads are ignored. */
  dispatchShare(payload: JsonValue | undefined): void;
  /** Feed a `notification.clicked` payload; returns a valid click or `undefined`. */
  parseNotificationClick(payload: JsonValue | undefined): AndroidNotificationClick | undefined;
  /** Feed a `host.activate` payload; returns the parsed event and notifies listeners. */
  dispatchHostActivate(payload: JsonValue | undefined): AndroidHostActivateEvent | undefined;
  /** Feed a `network.changed` payload; returns the parsed event and notifies listeners. */
  dispatchNetworkChanged(payload: JsonValue | undefined): AndroidNetworkChangedEvent | undefined;
}

export interface CapabilityApiOptions {
  /** Maximum staged bytes accepted from one share intent. */
  readonly maxIncomingShareBytes?: number;
  readonly maxClipboardChars?: number;
}

export function createAndroidCapabilityApi(
  client: CapabilityClient,
  options: CapabilityApiOptions = {},
): CapabilityApiBundle {
  const maxShareBytes = options.maxIncomingShareBytes ?? ANDROID_CAPABILITY_LIMITS.maxIncomingShareBytes;
  const maxClipboardChars = options.maxClipboardChars ?? ANDROID_CAPABILITY_LIMITS.maxClipboardChars;

  const shareHandlers = new Set<AndroidShareHandler>();
  let shareBacklog: AndroidSharePayload[] = [];
  const hostActivateHandlers = new Set<(event: AndroidHostActivateEvent) => void | Promise<void>>();
  let hostActivateBacklog: AndroidHostActivateEvent[] = [];
  const networkHandlers = new Set<(event: AndroidNetworkChangedEvent) => void | Promise<void>>();

  const api: AndroidCapabilityApi = {
    notifications: {
      async post(request: AndroidNotificationRequest, signal?: AbortSignal): Promise<AndroidNotificationReceipt> {
        if (typeof request.title !== 'string' || request.title.trim().length === 0) {
          throw new TypeError('notification title must be a non-empty string');
        }
        const raw = await client.request(
          CAPABILITY_METHODS.notificationsPost,
          {
            title: request.title,
            ...(request.body === undefined ? {} : { body: request.body }),
            ...(request.key === undefined ? {} : { key: request.key }),
            ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
            ...(request.category === undefined ? {} : { category: request.category }),
            onlyWhenBackground: request.onlyWhenBackground ?? true,
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
        const record = asRecord(raw, 'notifications.post');
        const receipt: AndroidNotificationReceipt = {
          posted: readBoolean(record, 'posted'),
          ...(typeof record['notificationId'] === 'number'
            ? { notificationId: record['notificationId'] }
            : {}),
          ...(typeof record['suppressedBy'] === 'string'
            && ['foreground', 'permission-denied', 'service-unavailable'].includes(record['suppressedBy'])
            ? { suppressedBy: record['suppressedBy'] as NonNullable<AndroidNotificationReceipt['suppressedBy']> }
            : {}),
        };
        return receipt;
      },

      async cancel(
        target: { readonly notificationId?: number; readonly key?: string },
        signal?: AbortSignal,
      ): Promise<boolean> {
        if (target.notificationId === undefined && target.key === undefined) {
          throw new TypeError('notification cancel requires notificationId or key');
        }
        const raw = await client.request(
          CAPABILITY_METHODS.notificationsCancel,
          {
            ...(target.notificationId === undefined ? {} : { notificationId: target.notificationId }),
            ...(target.key === undefined ? {} : { key: target.key }),
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
        return readBoolean(asRecord(raw, 'notifications.cancel'), 'cancelled');
      },
    },

    share: {
      onIncoming(handler: AndroidShareHandler): () => void {
        if (typeof handler !== 'function') throw new TypeError('share.onIncoming requires a function');
        shareHandlers.add(handler);
        if (shareBacklog.length > 0) {
          const pending = shareBacklog;
          shareBacklog = [];
          for (const payload of pending) {
            try {
              void handler(payload);
            } catch {
              // A late handler must not break event dispatch.
            }
          }
        }
        return () => {
          shareHandlers.delete(handler);
        };
      },
    },

    files: {
      async pickDocument(
        pick: { readonly mimeTypes?: readonly string[]; readonly maxBytes?: number } = {},
        signal?: AbortSignal,
      ): Promise<AndroidPickedDocument> {
        const raw = await client.request(
          CAPABILITY_METHODS.filesPickDocument,
          {
            ...(pick.mimeTypes === undefined ? {} : { mimeTypes: [...pick.mimeTypes] }),
            ...(pick.maxBytes === undefined ? {} : { maxBytes: pick.maxBytes }),
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
        const record = asRecord(raw, 'files.pickDocument');
        return {
          name: readString(record, 'name'),
          mimeType: readString(record, 'mimeType'),
          size: readNumber(record, 'size'),
          path: readString(record, 'path'),
        };
      },

      async pickDirectory(
        pick: { readonly prompt?: string } = {},
        signal?: AbortSignal,
      ): Promise<AndroidPickedDirectory> {
        const raw = await client.request(
          CAPABILITY_METHODS.filesPickDirectory,
          { ...(pick.prompt === undefined ? {} : { prompt: pick.prompt }) },
          {
            ...(signal === undefined ? {} : { signal }),
            // Allow enough time for the user to browse folders and complete the
            // one-time All Files Access prompt on Android 11+.
            timeoutMs: 125_000,
          },
        );
        const record = asRecord(raw, 'files.pickDirectory');
        const resolvedPath = record['path'];
        return {
          name: readString(record, 'name'),
          treeUri: readString(record, 'treeUri'),
          persisted: readBoolean(record, 'persisted'),
          ...(typeof resolvedPath === 'string' && resolvedPath.length > 0
            ? { path: resolvedPath }
            : {}),
        };
      },
    },

    camera: {
      async scanQr(
        scan: AndroidQrScanOptions = {},
        signal?: AbortSignal,
      ): Promise<AndroidQrScanResult> {
        // The bridge timeout must outlive the native scanner, which owns the
        // user-visible timeout and reports TIMEOUT itself.
        const scanTimeoutMs = scan.timeoutMs ?? ANDROID_CAPABILITY_LIMITS.defaultCameraTimeoutMs;
        const raw = await client.request(
          CAPABILITY_METHODS.cameraScanQr,
          {
            ...(scan.prompt === undefined ? {} : { prompt: scan.prompt }),
            ...(scan.timeoutMs === undefined ? {} : { timeoutMs: scan.timeoutMs }),
            ...(scan.formats === undefined ? {} : { formats: [...scan.formats] }),
          },
          {
            ...(signal === undefined ? {} : { signal }),
            timeoutMs: scanTimeoutMs + 5_000,
          },
        );
        const record = asRecord(raw, 'camera.scanQr');
        return { text: readString(record, 'text'), format: readString(record, 'format') };
      },
    },

    clipboard: {
      async readText(signal?: AbortSignal): Promise<string> {
        const raw = await client.request(
          CAPABILITY_METHODS.clipboardReadText,
          undefined,
          { ...(signal === undefined ? {} : { signal }) },
        );
        return readString(asRecord(raw, 'clipboard.readText'), 'text');
      },

      async writeText(text: string, signal?: AbortSignal): Promise<void> {
        if (typeof text !== 'string') throw new TypeError('clipboard.writeText requires a string');
        if (text.length > maxClipboardChars) {
          throw new AndroidCapabilityError(
            'PAYLOAD_TOO_LARGE',
            `clipboard text exceeds ${String(maxClipboardChars)} characters`,
          );
        }
        await client.request(
          CAPABILITY_METHODS.clipboardWriteText,
          { text },
          { ...(signal === undefined ? {} : { signal }) },
        );
      },
    },

    haptics: {
      async impact(style: AndroidHapticStyle, signal?: AbortSignal): Promise<void> {
        if (!HAPTIC_STYLES.includes(style)) {
          throw new TypeError(`unknown haptic style: ${String(style)}`);
        }
        await client.request(
          CAPABILITY_METHODS.hapticsImpact,
          { style },
          { ...(signal === undefined ? {} : { signal }) },
        );
      },
    },

    device: {
      async info(signal?: AbortSignal): Promise<AndroidDeviceInfo> {
        const raw = await client.request(
          CAPABILITY_METHODS.deviceInfo,
          undefined,
          { ...(signal === undefined ? {} : { signal }) },
        );
        return parseDeviceInfo(asRecord(raw, 'device.info'));
      },
    },

    hosts: {
      async list(signal?: AbortSignal): Promise<AndroidHostsSnapshot> {
        const raw = await client.request(
          CAPABILITY_METHODS.hostsList,
          undefined,
          { ...(signal === undefined ? {} : { signal }) },
        );
        const record = asRecord(raw, 'hosts.list');
        const profileMode = record['profileMode'];
        if (profileMode !== 'android' && profileMode !== 'android-client') {
          throw new AndroidCapabilityError('UNAVAILABLE', 'hosts.list returned an invalid profileMode');
        }
        const selected = record['selectedHostId'];
        if (selected !== null && selected !== undefined && typeof selected !== 'string') {
          throw new AndroidCapabilityError('UNAVAILABLE', 'hosts.list returned an invalid selectedHostId');
        }
        return {
          registryJson: readString(record, 'registryJson'),
          selectedHostId: typeof selected === 'string' && selected.length > 0 ? selected : null,
          profileMode,
        };
      },

      async sync(
        request: { readonly registryJson: string; readonly selectedHostId?: string | null },
        signal?: AbortSignal,
      ): Promise<void> {
        if (typeof request.registryJson !== 'string' || request.registryJson.length === 0) {
          throw new TypeError('hosts.sync requires registryJson');
        }
        await client.request(
          CAPABILITY_METHODS.hostsSync,
          {
            registryJson: request.registryJson,
            ...(request.selectedHostId === undefined ? {} : { selectedHostId: request.selectedHostId }),
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
      },

      async switchTo(
        target: AndroidHostSwitchRequest,
        signal?: AbortSignal,
      ): Promise<{ readonly switched: boolean }> {
        if (typeof target.hostId !== 'string' || target.hostId.trim().length === 0) {
          throw new TypeError('hosts.switchTo requires hostId');
        }
        const raw = await client.request(
          CAPABILITY_METHODS.hostsSwitchTo,
          {
            hostId: target.hostId,
            ...(target.origin === undefined ? {} : { origin: target.origin }),
            ...(target.url === undefined ? {} : { url: target.url }),
            ...(target.transportType === undefined ? {} : { transportType: target.transportType }),
            ...(target.loopbackIp === undefined ? {} : { loopbackIp: target.loopbackIp }),
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
        return { switched: readBoolean(asRecord(raw, 'hosts.switchTo'), 'switched') };
      },

      async notifyTunnelState(update: AndroidTunnelStateUpdate, signal?: AbortSignal): Promise<void> {
        await client.request(
          CAPABILITY_METHODS.hostsNotifyTunnelState,
          {
            hostId: update.hostId,
            state: update.state,
            ...(update.origin === undefined ? {} : { origin: update.origin }),
            ...(update.loopbackIp === undefined ? {} : { loopbackIp: update.loopbackIp }),
            ...(update.message === undefined ? {} : { message: update.message }),
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
      },

      async setProfileMode(
        profileMode: AndroidProfileMode,
        signal?: AbortSignal,
      ): Promise<{ readonly profileMode: AndroidProfileMode }> {
        if (profileMode !== 'android' && profileMode !== 'android-client') {
          throw new TypeError(`unsupported profileMode: ${String(profileMode)}`);
        }
        const raw = await client.request(
          CAPABILITY_METHODS.hostsSetProfileMode,
          { profileMode },
          { ...(signal === undefined ? {} : { signal }) },
        );
        const returned = asRecord(raw, 'hosts.setProfileMode')['profileMode'];
        if (returned !== 'android' && returned !== 'android-client') {
          throw new AndroidCapabilityError('UNAVAILABLE', 'hosts.setProfileMode returned an invalid profileMode');
        }
        return { profileMode: returned };
      },

      onActivateRequest(handler: (event: AndroidHostActivateEvent) => void | Promise<void>): () => void {
        if (typeof handler !== 'function') throw new TypeError('hosts.onActivateRequest requires a function');
        hostActivateHandlers.add(handler);
        if (hostActivateBacklog.length > 0) {
          const pending = hostActivateBacklog;
          hostActivateBacklog = [];
          for (const event of pending) {
            try {
              void handler(event);
            } catch {
              // Ignore late handler failures.
            }
          }
        }
        return () => {
          hostActivateHandlers.delete(handler);
        };
      },

      onNetworkChanged(handler: (event: AndroidNetworkChangedEvent) => void | Promise<void>): () => void {
        if (typeof handler !== 'function') throw new TypeError('hosts.onNetworkChanged requires a function');
        networkHandlers.add(handler);
        return () => {
          networkHandlers.delete(handler);
        };
      },
    },

    sshKeys: {
      async list(signal?: AbortSignal): Promise<readonly AndroidSshKeyInfo[]> {
        const raw = await client.request(
          CAPABILITY_METHODS.sshKeysList,
          undefined,
          { ...(signal === undefined ? {} : { signal }) },
        );
        const record = asRecord(raw, 'sshKeys.list');
        const keys = record['keys'];
        if (!Array.isArray(keys)) {
          throw new AndroidCapabilityError('UNAVAILABLE', 'sshKeys.list returned a non-array keys field');
        }
        return keys.map((entry) => parseSshKeyInfo(asRecord(entry as JsonValue, 'sshKeys.list.entry')));
      },

      async importKey(request: AndroidSshKeyImportRequest, signal?: AbortSignal): Promise<AndroidSshKeyInfo> {
        if (typeof request.label !== 'string' || request.label.trim().length === 0) {
          throw new TypeError('sshKeys.importKey requires a non-empty label');
        }
        if (typeof request.privateKeyPem !== 'string' || request.privateKeyPem.trim().length === 0) {
          throw new TypeError('sshKeys.importKey requires privateKeyPem');
        }
        const raw = await client.request(
          CAPABILITY_METHODS.sshKeysImport,
          {
            ...(request.identityRef === undefined ? {} : { identityRef: request.identityRef }),
            label: request.label,
            privateKeyPem: request.privateKeyPem,
          },
          { ...(signal === undefined ? {} : { signal }) },
        );
        return parseSshKeyInfo(asRecord(raw, 'sshKeys.importKey'));
      },

      async readPrivateKey(identityRef: string, signal?: AbortSignal): Promise<string> {
        if (typeof identityRef !== 'string' || identityRef.trim().length === 0) {
          throw new TypeError('sshKeys.readPrivateKey requires identityRef');
        }
        const raw = await client.request(
          CAPABILITY_METHODS.sshKeysRead,
          { identityRef },
          { ...(signal === undefined ? {} : { signal }) },
        );
        return readString(asRecord(raw, 'sshKeys.readPrivateKey'), 'privateKeyPem');
      },

      async deleteKey(identityRef: string, signal?: AbortSignal): Promise<boolean> {
        if (typeof identityRef !== 'string' || identityRef.trim().length === 0) {
          throw new TypeError('sshKeys.deleteKey requires identityRef');
        }
        const raw = await client.request(
          CAPABILITY_METHODS.sshKeysDelete,
          { identityRef },
          { ...(signal === undefined ? {} : { signal }) },
        );
        return readBoolean(asRecord(raw, 'sshKeys.deleteKey'), 'deleted');
      },
    },
  };

  return {
    api,

    dispatchShare(payload: JsonValue | undefined): void {
      const parsed = parseSharePayload(payload, maxShareBytes);
      if (parsed === undefined) return;
      if (shareHandlers.size === 0) {
        shareBacklog.push(parsed);
        if (shareBacklog.length > 8) shareBacklog.shift();
        return;
      }
      for (const handler of shareHandlers) {
        try {
          void handler(parsed);
        } catch {
          // Consumer failures are isolated from the channel.
        }
      }
    },

    parseNotificationClick(payload: JsonValue | undefined): AndroidNotificationClick | undefined {
      if (!isRecord(payload)) return undefined;
      const notificationId = payload['notificationId'];
      const clickedAt = payload['clickedAt'];
      if (typeof notificationId !== 'number' || !Number.isInteger(notificationId)) return undefined;
      if (typeof clickedAt !== 'string' || clickedAt.length === 0) return undefined;
      const category = payload['category'];
      return {
        notificationId,
        clickedAt,
        ...(typeof payload['key'] === 'string' ? { key: payload['key'] } : {}),
        ...(typeof payload['sessionId'] === 'string' ? { sessionId: payload['sessionId'] } : {}),
        ...(typeof category === 'string' && (CATEGORIES as readonly string[]).includes(category)
          ? { category: category as NonNullable<AndroidNotificationClick['category']> }
          : {}),
      };
    },

    dispatchHostActivate(payload: JsonValue | undefined): AndroidHostActivateEvent | undefined {
      if (!isRecord(payload)) return undefined;
      const hostId = payload['hostId'];
      const requestedAt = payload['requestedAt'];
      if (typeof hostId !== 'string' || hostId.length === 0) return undefined;
      const event: AndroidHostActivateEvent = {
        hostId,
        requestedAt: typeof requestedAt === 'string' && requestedAt.length > 0
          ? requestedAt
          : new Date().toISOString(),
      };
      if (hostActivateHandlers.size === 0) {
        hostActivateBacklog.push(event);
        if (hostActivateBacklog.length > 4) hostActivateBacklog.shift();
      } else {
        for (const handler of hostActivateHandlers) {
          try {
            void handler(event);
          } catch {
            // Isolate consumer failures from IPC dispatch.
          }
        }
      }
      return event;
    },

    dispatchNetworkChanged(payload: JsonValue | undefined): AndroidNetworkChangedEvent | undefined {
      if (!isRecord(payload)) return undefined;
      const online = payload['online'];
      if (typeof online !== 'boolean') return undefined;
      const transport = payload['transport'];
      const changedAt = payload['changedAt'];
      const event: AndroidNetworkChangedEvent = {
        online,
        ...(typeof transport === 'string' && transport.length > 0 ? { transport } : {}),
        changedAt: typeof changedAt === 'string' && changedAt.length > 0
          ? changedAt
          : new Date().toISOString(),
      };
      for (const handler of networkHandlers) {
        try {
          void handler(event);
        } catch {
          // Isolate consumer failures from IPC dispatch.
        }
      }
      return event;
    },
  };
}

function parseSshKeyInfo(record: Record<string, unknown>): AndroidSshKeyInfo {
  return {
    identityRef: readString(record, 'identityRef'),
    label: readString(record, 'label'),
    fingerprint: readString(record, 'fingerprint'),
    createdAt: readString(record, 'createdAt'),
  };
}

function parseSharePayload(
  payload: JsonValue | undefined,
  maxBytes: number,
): AndroidSharePayload | undefined {
  if (!isRecord(payload)) return undefined;
  const rawFiles = payload['files'];
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return undefined;
  const files: AndroidStagedFile[] = [];
  let total = 0;
  for (const item of rawFiles) {
    if (!isRecord(item)) return undefined;
    const name = item['name'];
    const mimeType = item['mimeType'];
    const size = item['size'];
    const path = item['path'];
    const receivedAt = item['receivedAt'];
    if (typeof name !== 'string' || typeof mimeType !== 'string') return undefined;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) return undefined;
    if (typeof path !== 'string' || path.length === 0) return undefined;
    if (typeof receivedAt !== 'string' || receivedAt.length === 0) return undefined;
    total += size;
    if (total > maxBytes) return undefined;
    files.push({ name, mimeType, size, path, receivedAt });
  }
  const receivedAt = payload['receivedAt'];
  if (typeof receivedAt !== 'string') return undefined;
  const providers = payload['providerPackages'];
  if (!Array.isArray(providers) || providers.some((entry) => typeof entry !== 'string')) {
    return undefined;
  }
  const text = payload['text'];
  if (text !== undefined && typeof text !== 'string') return undefined;
  return {
    files,
    receivedAt,
    providerPackages: providers as string[],
    ...(text === undefined ? {} : { text }),
  };
}

function parseDeviceInfo(record: Record<string, unknown>): AndroidDeviceInfo {
  const orientation = record['orientation'];
  const appState = record['appState'];
  if (orientation !== 'portrait' && orientation !== 'landscape') {
    throw new AndroidCapabilityError('UNAVAILABLE', 'device.info returned an invalid orientation');
  }
  if (appState !== 'foreground' && appState !== 'background') {
    throw new AndroidCapabilityError('UNAVAILABLE', 'device.info returned an invalid appState');
  }
  const abis = record['supportedAbis'];
  if (!Array.isArray(abis) || abis.some((entry) => typeof entry !== 'string')) {
    throw new AndroidCapabilityError('UNAVAILABLE', 'device.info returned invalid ABIs');
  }
  return {
    platform: 'android',
    sdkInt: readNumber(record, 'sdkInt'),
    release: readString(record, 'release'),
    manufacturer: readString(record, 'manufacturer'),
    model: readString(record, 'model'),
    supportedAbis: abis as string[],
    appVersionName: readString(record, 'appVersionName'),
    appVersionCode: readNumber(record, 'appVersionCode'),
    screenWidthPx: readNumber(record, 'screenWidthPx'),
    screenHeightPx: readNumber(record, 'screenHeightPx'),
    densityDpi: readNumber(record, 'densityDpi'),
    orientation,
    locale: readString(record, 'locale'),
    nightMode: readBoolean(record, 'nightMode'),
    appState,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: JsonValue | undefined, what: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new AndroidCapabilityError('UNAVAILABLE', `${what} returned a malformed response`);
  }
  return value;
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    throw new AndroidCapabilityError('UNAVAILABLE', `response is missing string field "${key}"`);
  }
  return value;
}

function readNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AndroidCapabilityError('UNAVAILABLE', `response is missing number field "${key}"`);
  }
  return value;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new AndroidCapabilityError('UNAVAILABLE', `response is missing boolean field "${key}"`);
  }
  return value;
}
