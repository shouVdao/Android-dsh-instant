/**
 * `@dsh-instant/dsh-android` — Service Definition for the Android capability
 * seam.
 *
 * This package owns only types, the error contract, and the service name. The
 * Provider lives in `@dsh-instant/dsh-android-bridge` (private IPC to the
 * Kotlin capability host); consumers such as
 * `@dsh-instant/dsh-android-notifications` inject the resulting `android`
 * service.
 *
 * Deliberately free of `@deepseek-ai/*` imports: the host mounts plugins
 * structurally, exactly like `@dsh-instant/dsh-android-auth`.
 *
 * @module @dsh-instant/dsh-android
 */

export {
  ANDROID_CAPABILITY_ERROR_CODES,
  AndroidCapabilityError,
  isAndroidCapabilityError,
  isAndroidCapabilityErrorCode,
  toAndroidCapabilityError,
  type AndroidCapabilityErrorCode,
  type AndroidCapabilityErrorOptions,
  type AndroidCapabilityWireError,
} from './errors.js';

export {
  ANDROID_CAPABILITY_LIMITS,
  ANDROID_HOST_ACTIVATE_EVENT,
  ANDROID_NETWORK_CHANGED_EVENT,
  ANDROID_NOTIFICATION_CLICKED_EVENT,
  ANDROID_SERVICE_NAME,
  type AndroidCameraApi,
  type AndroidCapabilityApi,
  type AndroidCapabilityContext,
  type AndroidCapabilityEvents,
  type AndroidClipboardApi,
  type AndroidDeviceApi,
  type AndroidDeviceInfo,
  type AndroidFilesApi,
  type AndroidHapticStyle,
  type AndroidHapticsApi,
  type AndroidHostActivateEvent,
  type AndroidHostSwitchRequest,
  type AndroidHostsApi,
  type AndroidHostsSnapshot,
  type AndroidNetworkChangedEvent,
  type AndroidNotificationCategory,
  type AndroidNotificationClick,
  type AndroidNotificationReceipt,
  type AndroidNotificationRequest,
  type AndroidNotificationsApi,
  type AndroidPickDocumentOptions,
  type AndroidPickedDirectory,
  type AndroidPickedDocument,
  type AndroidProfileMode,
  type AndroidQrScanOptions,
  type AndroidQrScanResult,
  type AndroidShareApi,
  type AndroidShareHandler,
  type AndroidSharePayload,
  type AndroidSshKeyImportRequest,
  type AndroidSshKeyInfo,
  type AndroidSshKeysApi,
  type AndroidStagedFile,
  type AndroidTunnelConnectionState,
  type AndroidTunnelStateUpdate,
} from './types.js';

/** Cordis plugin label; mounting this package is a no-op definition marker. */
export const name = 'android-capability';

/** The definition package requires no services. */
export const inject = [] as const;

/**
 * No-op `apply`: keeps the package mountable from a bundle patch (so the
 * definition is resolved in the same graph) without registering a service.
 * The Provider installs the `android` service.
 */
export function apply(_ctx: unknown, _config?: Readonly<Record<string, never>>): void {
  // Intentionally empty: definitions carry contracts, not behavior.
}
