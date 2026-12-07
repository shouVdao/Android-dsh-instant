/**
 * `@dsh-instant/dsh-android-bridge/directory-picker` — Android native
 * `ctx.directoryPicker` Provider over `ctx.android.files.pickDirectory()`.
 *
 * Implements the structural contract of `@deepseek-ai/dsh-host-directory-picker`
 * (`capability(): { kind: 'native', pick(signal): Promise<string | null> }`)
 * without importing upstream packages directly. Paired with upstream
 * `@deepseek-ai/dsh-client-ui-directory-picker-native`, tapping "Add workspace"
 * launches Android's system SAF folder chooser so users can pick any folder in
 * shared/public storage (or SD card) as a workspace.
 *
 * @module @dsh-instant/dsh-android-bridge/directory-picker
 */

import {
  ANDROID_SERVICE_NAME,
  AndroidCapabilityError,
  type AndroidCapabilityApi,
} from '@dsh-instant/dsh-android';

/** Stable Cordis plugin name. */
export const name = 'android-directory-picker';

/** Injects the `android` capability bridge provided by `@dsh-instant/dsh-android-bridge`. */
export const inject = [ANDROID_SERVICE_NAME] as const;

/** Structural slice of `@deepseek-ai/dsh-host-directory-picker`'s native capability. */
export interface NativeDirectoryPickerCapability {
  readonly kind: 'native';
  pick(signal: AbortSignal): Promise<string | null>;
}

/** Structural service surface expected by upstream `DirectoryPickerController`. */
export interface DirectoryPickerServiceLike {
  capability(): NativeDirectoryPickerCapability;
}

/** Minimal structural Cordis context required by this provider. */
export interface AndroidDirectoryPickerContext {
  readonly android: AndroidCapabilityApi;
  provide(name: string, value: unknown): () => void;
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): () => void;
}

/**
 * Create the structural `directoryPicker` service backed by `ctx.android.files.pickDirectory`.
 */
export function createAndroidDirectoryPicker(
  android: AndroidCapabilityApi,
): DirectoryPickerServiceLike {
  const nativeCapability: NativeDirectoryPickerCapability = {
    kind: 'native',
    async pick(signal: AbortSignal): Promise<string | null> {
      if (signal.aborted) return null;
      try {
        const picked = await android.files.pickDirectory({}, signal);
        if (typeof picked.path === 'string' && picked.path.startsWith('/')) {
          return picked.path;
        }
        throw new Error(
          '所选目录位于云端或非本地存储，请选择本机存储或 SD 卡中的文件夹作为工作区',
        );
      } catch (error: unknown) {
        if (signal.aborted) return null;
        if (error instanceof AndroidCapabilityError && error.code === 'USER_CANCELLED') {
          return null;
        }
        throw error;
      }
    },
  };

  return {
    capability(): NativeDirectoryPickerCapability {
      return nativeCapability;
    },
  };
}

/** Cordis plugin entry mounted by `@dsh-instant/dsh-android-app`. */
export function apply(ctx: AndroidDirectoryPickerContext): void {
  const service = createAndroidDirectoryPicker(ctx.android);
  ctx.effect(() => {
    const dispose = ctx.provide('directoryPicker', service);
    return () => {
      dispose();
    };
  }, 'android-directory-picker');
}

export default apply;
