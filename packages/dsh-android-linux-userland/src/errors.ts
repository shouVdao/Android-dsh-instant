/**
 * Structured error codes for `@dsh-instant/dsh-android-linux-userland`.
 * @module @dsh-instant/dsh-android-linux-userland/errors
 */

export type LinuxUserlandErrorCode =
  | 'INVALID_URL'
  | 'INVALID_SHA256'
  | 'DOWNLOAD_FAILED'
  | 'SHA256_MISMATCH'
  | 'TAR_PATH_TRAVERSAL'
  | 'EXTRACT_FAILED'
  | 'INVALID_ROOTFS'
  | 'ISOLATION_VIOLATION'
  | 'LAUNCHER_UNAVAILABLE'
  | 'OPERATION_IN_PROGRESS'
  | 'INVALID_REQUEST';

export class LinuxUserlandError extends Error {
  readonly code: LinuxUserlandErrorCode;

  constructor(code: LinuxUserlandErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LinuxUserlandError';
    this.code = code;
  }
}
