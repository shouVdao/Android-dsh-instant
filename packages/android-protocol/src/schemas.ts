import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import type { AnySchemaObject, ErrorObject, Options, ValidateFunction } from 'ajv';

import type { HostAuthFrame } from './host-auth.js';
import type { HostRegistry } from './hosts.js';
import type { CapabilityIpcFrame } from './ipc.js';

/** Structural view of the Ajv instance we use; keeps CJS/ESM interop out of the types. */
interface AjvCompiler {
  compile<T = unknown>(schema: AnySchemaObject): ValidateFunction<T>;
}

type AjvConstructor = new (options?: Options) => AjvCompiler;

// Ajv and ajv-formats are CommonJS packages without an `exports` map; their
// typings model the default export in a way NodeNext rejects for `import`.
// Loading them through createRequire keeps both runtime and types honest.
const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020.js') as AjvConstructor;
const addFormats = require('ajv-formats') as (ajv: AjvCompiler) => unknown;

export const SCHEMA_FILES = {
  hostAuth: 'host-auth.schema.json',
  capabilityIpc: 'capability-ipc.schema.json',
  hosts: 'hosts.schema.json',
} as const;

export type SchemaName = keyof typeof SCHEMA_FILES;

function loadSchema(fileName: string): AnySchemaObject {
  const url = new URL(`../schema/${fileName}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as AnySchemaObject;
}

export const HOST_AUTH_SCHEMA: AnySchemaObject = loadSchema(SCHEMA_FILES.hostAuth);
export const CAPABILITY_IPC_SCHEMA: AnySchemaObject = loadSchema(SCHEMA_FILES.capabilityIpc);
export const HOSTS_SCHEMA: AnySchemaObject = loadSchema(SCHEMA_FILES.hosts);

export const SCHEMAS: Readonly<Record<SchemaName, AnySchemaObject>> = {
  hostAuth: HOST_AUTH_SCHEMA,
  capabilityIpc: CAPABILITY_IPC_SCHEMA,
  hosts: HOSTS_SCHEMA,
};

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: false });
addFormats(ajv);

export const validateHostAuthFrame: ValidateFunction<HostAuthFrame> = ajv.compile<HostAuthFrame>(HOST_AUTH_SCHEMA);
export const validateCapabilityIpcFrame: ValidateFunction<CapabilityIpcFrame> =
  ajv.compile<CapabilityIpcFrame>(CAPABILITY_IPC_SCHEMA);
export const validateHostRegistry: ValidateFunction<HostRegistry> = ajv.compile<HostRegistry>(HOSTS_SCHEMA);

/** Renders Ajv errors as `instancePath: message` lines for logs and test output. */
export function formatAjvErrors(errors: readonly ErrorObject[] | null | undefined): string {
  if (errors === null || errors === undefined || errors.length === 0) return 'no errors';
  return errors
    .map((error) => `${error.instancePath === '' ? '/' : error.instancePath}: ${error.message ?? 'invalid'}`)
    .join('; ');
}

/** Compiles an arbitrary schema the same way the protocol validators are compiled. */
export function compileSchema<T>(schema: AnySchemaObject): ValidateFunction<T> {
  return ajv.compile<T>(schema);
}
