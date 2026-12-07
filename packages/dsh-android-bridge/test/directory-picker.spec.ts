import { describe, expect, it, vi } from 'vitest';

import {
  AndroidCapabilityError,
  type AndroidCapabilityApi,
  type AndroidPickedDirectory,
} from '@dsh-instant/dsh-android';

import {
  apply,
  type AndroidDirectoryPickerContext,
  type DirectoryPickerServiceLike,
} from '../src/directory-picker.js';

function makeHarness(pickDirectory: AndroidCapabilityApi['files']['pickDirectory']): {
  provided: Map<string, unknown>;
  dispose: () => void;
} {
  const provided = new Map<string, unknown>();
  let cleanup: (() => void) | undefined;
  const android = {
    files: {
      pickDirectory,
      pickDocument: vi.fn(),
    },
  } as unknown as AndroidCapabilityApi;

  const ctx: AndroidDirectoryPickerContext = {
    android,
    provide(serviceName, value) {
      provided.set(serviceName, value);
      return () => {
        provided.delete(serviceName);
      };
    },
    effect(callback) {
      cleanup = (callback() as (() => void) | undefined) ?? undefined;
      return () => {
        cleanup?.();
      };
    },
  };

  apply(ctx);
  return {
    provided,
    dispose: () => {
      cleanup?.();
    },
  };
}

describe('android native directoryPicker provider', () => {
  it('registers directoryPicker with native capability and returns the resolved POSIX path', async () => {
    const pickDirectory = vi.fn(
      async (): Promise<AndroidPickedDirectory> => ({
        name: 'my-project',
        treeUri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload%2Fmy-project',
        persisted: true,
        path: '/storage/emulated/0/Download/my-project',
      }),
    );

    const { provided, dispose } = makeHarness(pickDirectory);
    const service = provided.get('directoryPicker') as DirectoryPickerServiceLike | undefined;
    expect(service).toBeDefined();
    const capability = service!.capability();
    expect(capability.kind).toBe('native');

    const controller = new AbortController();
    await expect(capability.pick(controller.signal)).resolves.toBe(
      '/storage/emulated/0/Download/my-project',
    );
    expect(pickDirectory).toHaveBeenCalledWith({}, controller.signal);

    dispose();
    expect(provided.has('directoryPicker')).toBe(false);
  });

  it('returns null when the user cancels the SAF picker', async () => {
    const pickDirectory = vi.fn(async () => {
      throw new AndroidCapabilityError('USER_CANCELLED', 'user cancelled');
    });
    const { provided, dispose } = makeHarness(pickDirectory);
    const capability = (provided.get('directoryPicker') as DirectoryPickerServiceLike).capability();

    await expect(capability.pick(new AbortController().signal)).resolves.toBeNull();
    dispose();
  });

  it('throws an actionable error when the picked tree has no local POSIX path', async () => {
    const pickDirectory = vi.fn(
      async (): Promise<AndroidPickedDirectory> => ({
        name: 'Drive Folder',
        treeUri: 'content://com.google.android.apps.docs.storage/tree/42',
        persisted: true,
      }),
    );
    const { provided, dispose } = makeHarness(pickDirectory);
    const capability = (provided.get('directoryPicker') as DirectoryPickerServiceLike).capability();

    await expect(capability.pick(new AbortController().signal)).rejects.toThrow(/本机存储/);
    dispose();
  });

  it('surfaces permission errors instead of swallowing them as cancel', async () => {
    const pickDirectory = vi.fn(async () => {
      throw new AndroidCapabilityError('PERMISSION_DENIED', '需要授予所有文件访问权限');
    });
    const { provided, dispose } = makeHarness(pickDirectory);
    const capability = (provided.get('directoryPicker') as DirectoryPickerServiceLike).capability();

    await expect(capability.pick(new AbortController().signal)).rejects.toThrow(/所有文件访问权限/);
    dispose();
  });
});
