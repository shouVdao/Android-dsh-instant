/**
 * `@dsh-instant/android-protocol`
 *
 * Single source of truth for the contracts shared by the Kotlin shell and the
 * Node host: the startup/auth handshake, the `ctx.android` capability IPC
 * envelope, and the persisted host registry. The JSON Schemas in `schema/` are
 * mirrored into the Android module by `tooling/sync-schemas.mjs`.
 */
export {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  IPC_ERROR_CODES,
  WIRE_ERROR_CODES,
  FATAL_CODES,
  FORBIDDEN_SECRET_KEY_PATTERNS,
  isForbiddenSecretKey,
  type IpcErrorCode,
  type WireErrorCode,
  type FatalCode,
} from './errors.js';

export type { JsonPrimitive, JsonValue } from './json.js';
export { isJsonObject } from './json.js';

export {
  IPC_LIMITS,
  UUID_V4_PATTERN,
  METHOD_PATTERN,
  CAPABILITY_IPC_KINDS,
  isUuidV4,
  isValidRequestId,
  parseIpcFrame,
  encodeIpcFrame,
  JsonlFrameReader,
  RequestIdGuard,
  type RequestId,
  type IpcLimits,
  type IpcRequestFrame,
  type IpcResponseFrame,
  type IpcWireError,
  type IpcErrorFrame,
  type IpcEventFrame,
  type IpcCancelFrame,
  type CapabilityIpcFrame,
  type CapabilityIpcKind,
  type IpcParseOptions,
  type IpcParseResult,
  type IpcParseFailure,
  type IpcParseSuccess,
  type IdScheme,
  type IdRegistration,
} from './ipc.js';

export {
  HOST_AUTH_FRAME_TYPES,
  HOST_AUTH_DIRECTIONS,
  AUTH_CREDENTIAL_BYTES,
  AUTH_CREDENTIAL_MIN_LENGTH,
  isHostAuthFrameType,
  parseHostAuthFrame,
  type HostAuthFrame,
  type HostAuthFrameType,
  type HandshakeDirection,
  type StartingFrame,
  type AuthCredentialFrame,
  type ReadyFrame,
  type FatalFrame,
  type FatalCodeName,
  type ShutdownFrame,
  type ShutdownCompleteFrame,
  type HostAuthParseOptions,
  type HostAuthParseResult,
  type HostAuthParseFailure,
  type HostAuthParseSuccess,
} from './host-auth.js';

export {
  HOST_REGISTRY_SCHEMA_VERSION,
  LOOPBACK_TUNNEL_IP_PATTERN,
  LOOPBACK_TUNNEL_IP_REGEX,
  LOOPBACK_BINDING_TRANSPORTS,
  isLoopbackTunnelIp,
  collectForbiddenSecretKeys,
  findRegistryIssues,
  parseHostRegistry,
  type HostRegistry,
  type HostEntry,
  type LocalHostEntry,
  type DirectHostEntry,
  type SshTransportConfig,
  type SshTunnelHostEntry,
  type CustomHostEntry,
  type RegistryIssue,
  type RegistryIssueCode,
  type HostRegistryParseResult,
  type HostRegistryParseFailure,
  type HostRegistryParseSuccess,
} from './hosts.js';

export {
  SCHEMA_FILES,
  SCHEMAS,
  HOST_AUTH_SCHEMA,
  CAPABILITY_IPC_SCHEMA,
  HOSTS_SCHEMA,
  validateHostAuthFrame,
  validateCapabilityIpcFrame,
  validateHostRegistry,
  formatAjvErrors,
  compileSchema,
  type SchemaName,
} from './schemas.js';
