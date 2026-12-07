/**
 * Public type surface of `ctx.android`.
 *
 * The definition package is intentionally platform-agnostic TypeScript: it
 * contains no IPC transport, no Kotlin, and no Cordis import. A provider
 * (`@dsh-instant/dsh-android-bridge`) installs an implementation of
 * {@link AndroidCapabilityApi} as the `android` service; consumers only see
 * these types.
 *
 * Every asynchronous method accepts an optional `AbortSignal`. Aborting a
 * request rejects with an {@link AndroidCapabilityError} whose `code` is
 * `USER_CANCELLED`, and the provider is expected to release the native
 * resource (dialog, camera, document picker) promptly.
 *
 * @module @dsh-instant/dsh-android
 */

/** Stable Cordis service name provided by the bridge and injected by consumers. */
export const ANDROID_SERVICE_NAME = 'android';

/** Event emitted on the host context when the user taps a DSH notification. */
export const ANDROID_NOTIFICATION_CLICKED_EVENT = 'android/notification-clicked';

/** Event emitted on the host context when the Kotlin shell requests activating a host tunnel. */
export const ANDROID_HOST_ACTIVATE_EVENT = 'android/host-activate';

/** Event emitted on the host context when Android connectivity changes (Wi-Fi/5G handoff). */
export const ANDROID_NETWORK_CHANGED_EVENT = 'android/network-changed';

/** Hard limits enforced by the Android provider. */
export const ANDROID_CAPABILITY_LIMITS = {
  /** Total bytes accepted from one `ACTION_SEND`/`ACTION_VIEW` intent. */
  maxIncomingShareBytes: 33_554_432,
  /** Clipboard writes larger than this are rejected with `PAYLOAD_TOO_LARGE`. */
  maxClipboardChars: 262_144,
  /** Default QR scan timeout; the scanner also stops on back navigation. */
  defaultCameraTimeoutMs: 120_000,
} as const;

export type AndroidNotificationCategory = 'agent-turn' | 'approval' | 'info';

export interface AndroidNotificationRequest {
  /** One-line title; must not contain credentials or tool arguments. */
  readonly title: string;
  /** Optional second line, already redacted by the caller. */
  readonly body?: string;
  /**
   * Stable identity used to replace an existing notification in place
   * (`tag` + id on Android). When absent the provider derives it from
   * `sessionId`/`category`.
   */
  readonly key?: string;
  /** Session the notification belongs to; routed back on click. */
  readonly sessionId?: string;
  readonly category?: AndroidNotificationCategory;
  /**
   * When true (default) the provider suppresses the notification while the app
   * is in the foreground; the caller cannot override foreground suppression.
   */
  readonly onlyWhenBackground?: boolean;
}

export interface AndroidNotificationReceipt {
  readonly posted: boolean;
  /** Provider-assigned id, usable with {@link AndroidNotificationsApi.cancel}. */
  readonly notificationId?: number;
  /** Why nothing was posted, when `posted` is false. */
  readonly suppressedBy?: 'foreground' | 'permission-denied' | 'service-unavailable';
}

export interface AndroidNotificationClick {
  readonly notificationId: number;
  readonly key?: string;
  readonly sessionId?: string;
  readonly category?: AndroidNotificationCategory;
  /** ISO-8601 timestamp produced by the native side. */
  readonly clickedAt: string;
}

export interface AndroidNotificationsApi {
  post(request: AndroidNotificationRequest, signal?: AbortSignal): Promise<AndroidNotificationReceipt>;
  cancel(
    target: { readonly notificationId?: number; readonly key?: string },
    signal?: AbortSignal,
  ): Promise<boolean>;
}

/** A file already copied into app-private storage; never an external path. */
export interface AndroidStagedFile {
  /** Display name as provided by the source app, sanitized for display only. */
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  /**
   * Absolute path inside the app sandbox (`filesDir/incoming-shares/` or the
   * capability cache). Safe to hand to workspace-scoped tools because it is
   * not attacker-controlled.
   */
  readonly path: string;
  /** ISO-8601 receive time. */
  readonly receivedAt: string;
}

export interface AndroidSharePayload {
  readonly files: readonly AndroidStagedFile[];
  /** Plain text shared alongside files, if any. */
  readonly text?: string;
  readonly receivedAt: string;
  /** Packages that supplied accepted content, for auditability. */
  readonly providerPackages: readonly string[];
}

export type AndroidShareHandler = (payload: AndroidSharePayload) => void | Promise<void>;

export interface AndroidShareApi {
  /**
   * Subscribe to externally shared content (`ACTION_SEND`, `ACTION_SEND_MULTIPLE`,
   * `ACTION_VIEW`). Only content that passed `SafeUriPolicy` and the byte cap is
   * delivered; rejected intents are dropped silently by the native receiver.
   *
   * @returns unsubscribe function; idempotent.
   */
  onIncoming(handler: AndroidShareHandler): () => void;
}

export interface AndroidPickedDocument {
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  /** App-private staged copy of the picked document. */
  readonly path: string;
}

export interface AndroidPickedDirectory {
  readonly name: string;
  /** SAF tree URI granted by the user. */
  readonly treeUri: string;
  readonly persisted: boolean;
  /**
   * Resolved local POSIX filesystem path (e.g. `/storage/emulated/0/Download/proj`)
   * when the picked SAF tree resides on local device or SD storage and POSIX
   * access has been granted; absent for cloud-only document providers.
   */
  readonly path?: string;
}

export interface AndroidPickDocumentOptions {
  /** MIME filters such as `image/*`; empty means the picker default. */
  readonly mimeTypes?: readonly string[];
  /** Upper bound for the staged copy; defaults to 32 MiB. */
  readonly maxBytes?: number;
}

export interface AndroidFilesApi {
  /**
   * Open the Storage Access Framework document picker.
   *
   * Rejects with `USER_CANCELLED` when the user backs out and
   * `PAYLOAD_TOO_LARGE` when the document exceeds `maxBytes`.
   */
  pickDocument(
    options?: AndroidPickDocumentOptions,
    signal?: AbortSignal,
  ): Promise<AndroidPickedDocument>;

  /**
   * Open the SAF directory picker and persist the returned tree grant.
   * Rejects with `USER_CANCELLED` on back navigation.
   */
  pickDirectory(
    options?: { readonly prompt?: string },
    signal?: AbortSignal,
  ): Promise<AndroidPickedDirectory>;
}

export interface AndroidQrScanOptions {
  /** Text shown above the viewfinder; must not contain secrets. */
  readonly prompt?: string;
  /** Native timeout; defaults to {@link ANDROID_CAPABILITY_LIMITS.defaultCameraTimeoutMs}. */
  readonly timeoutMs?: number;
  /** Restrict the scanned formats; defaults to QR only. */
  readonly formats?: readonly ('qr' | 'code128' | 'ean13')[];
}

export interface AndroidQrScanResult {
  /** Decoded payload. Never log this value; it may contain user secrets. */
  readonly text: string;
  readonly format: string;
}

export interface AndroidCameraApi {
  /**
   * Show the native scanner and resolve with the first decoded value.
   *
   * Back navigation rejects with `USER_CANCELLED`; a denied camera permission
   * rejects with `PERMISSION_DENIED` and never starts a permission loop.
   */
  scanQr(options?: AndroidQrScanOptions, signal?: AbortSignal): Promise<AndroidQrScanResult>;
}

export interface AndroidClipboardApi {
  /** Resolve the clipboard text, or `''` when the clipboard is empty/restricted. */
  readText(signal?: AbortSignal): Promise<string>;
  /** Write text; rejects with `PAYLOAD_TOO_LARGE` past the character cap. */
  writeText(text: string, signal?: AbortSignal): Promise<void>;
}

export type AndroidHapticStyle =
  | 'light'
  | 'medium'
  | 'heavy'
  | 'selection'
  | 'success'
  | 'warning'
  | 'error';

export interface AndroidHapticsApi {
  impact(style: AndroidHapticStyle, signal?: AbortSignal): Promise<void>;
}

/**
 * Sanitized device snapshot: no IMEI, serial, Android ID, MAC address, phone
 * number, installed-package list, or per-user identifier.
 */
export interface AndroidDeviceInfo {
  readonly platform: 'android';
  readonly sdkInt: number;
  readonly release: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly supportedAbis: readonly string[];
  readonly appVersionName: string;
  readonly appVersionCode: number;
  readonly screenWidthPx: number;
  readonly screenHeightPx: number;
  readonly densityDpi: number;
  readonly orientation: 'portrait' | 'landscape';
  readonly locale: string;
  readonly nightMode: boolean;
  readonly appState: 'foreground' | 'background';
}

export interface AndroidDeviceApi {
  info(signal?: AbortSignal): Promise<AndroidDeviceInfo>;
}

export type AndroidProfileMode = 'android' | 'android-client';

export type AndroidTunnelConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export interface AndroidHostsSnapshot {
  /** Canonical JSON document conforming to `hosts.schema.json` (metadata only, zero secrets). */
  readonly registryJson: string;
  readonly selectedHostId: string | null;
  readonly profileMode: AndroidProfileMode;
}

export interface AndroidHostSwitchRequest {
  /** Host id from `hosts.json`, or `'local'` to return to the on-device engine. */
  readonly hostId: string;
  /** Canonical bare `http(s)://host[:port]` origin (omitted when `hostId === 'local'`). */
  readonly origin?: string;
  /**
   * Optional one-shot navigation URL (e.g. `?login=qr#<256bit>` or `?token=…`).
   * Held strictly in memory for a single WebView load and never persisted or logged.
   */
  readonly url?: string;
  readonly transportType?: string;
  readonly loopbackIp?: string;
}

export interface AndroidTunnelStateUpdate {
  readonly hostId: string;
  readonly state: AndroidTunnelConnectionState;
  readonly origin?: string;
  readonly loopbackIp?: string;
  /** Short secret-free status text when `state === 'error'`. */
  readonly message?: string;
}

export interface AndroidHostActivateEvent {
  readonly hostId: string;
  readonly requestedAt: string;
}

export interface AndroidNetworkChangedEvent {
  readonly online: boolean;
  readonly transport?: string;
  readonly changedAt: string;
}

export interface AndroidHostsApi {
  list(signal?: AbortSignal): Promise<AndroidHostsSnapshot>;
  sync(
    request: { readonly registryJson: string; readonly selectedHostId?: string | null },
    signal?: AbortSignal,
  ): Promise<void>;
  switchTo(target: AndroidHostSwitchRequest, signal?: AbortSignal): Promise<{ readonly switched: boolean }>;
  notifyTunnelState(update: AndroidTunnelStateUpdate, signal?: AbortSignal): Promise<void>;
  setProfileMode(
    profileMode: AndroidProfileMode,
    signal?: AbortSignal,
  ): Promise<{ readonly profileMode: AndroidProfileMode }>;
  onActivateRequest(handler: (event: AndroidHostActivateEvent) => void | Promise<void>): () => void;
  onNetworkChanged(handler: (event: AndroidNetworkChangedEvent) => void | Promise<void>): () => void;
}

/** Public metadata for an SSH private key stored encrypted in Android Keystore. */
export interface AndroidSshKeyInfo {
  readonly identityRef: string;
  readonly label: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}

export interface AndroidSshKeyImportRequest {
  readonly identityRef?: string;
  readonly label: string;
  /** Plaintext PEM passed over the private 0600 socket and immediately encrypted in Keystore. */
  readonly privateKeyPem: string;
}

export interface AndroidSshKeysApi {
  list(signal?: AbortSignal): Promise<readonly AndroidSshKeyInfo[]>;
  importKey(request: AndroidSshKeyImportRequest, signal?: AbortSignal): Promise<AndroidSshKeyInfo>;
  readPrivateKey(identityRef: string, signal?: AbortSignal): Promise<string>;
  deleteKey(identityRef: string, signal?: AbortSignal): Promise<boolean>;
}

/**
 * The complete `ctx.android` service.
 *
 * Plugins should obtain it through `ctx.android` (declared structurally via
 * {@link AndroidCapabilityContext}) or `ctx.inject(['android'], ...)`.
 */
export interface AndroidCapabilityApi {
  readonly notifications: AndroidNotificationsApi;
  readonly share: AndroidShareApi;
  readonly files: AndroidFilesApi;
  readonly camera: AndroidCameraApi;
  readonly clipboard: AndroidClipboardApi;
  readonly haptics: AndroidHapticsApi;
  readonly device: AndroidDeviceApi;
  readonly hosts?: AndroidHostsApi;
  readonly sshKeys?: AndroidSshKeysApi;
}

/** Structural Cordis context that exposes the service. */
export interface AndroidCapabilityContext {
  readonly android: AndroidCapabilityApi;
}

/** Runtime event map contributed to the host context by the bridge. */
export interface AndroidCapabilityEvents {
  'android/notification-clicked'(click: AndroidNotificationClick): void;
  'android/host-activate'(event: AndroidHostActivateEvent): void;
  'android/network-changed'(event: AndroidNetworkChangedEvent): void;
}
