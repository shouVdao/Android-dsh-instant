/**
 * Host half of `@dsh-instant/dsh-android-ui`.
 *
 * The plugin has no Host-side behavior: the whole layer is the browser bundle in
 * `./client` (see `src/client.js`), which the Client Loader mounts through the
 * `dsh.client` metadata in `package.json`. This Host face exists so the package
 * is a regular Cordis row (`id` + `name` in the Android bundle patch) and so the
 * row can be disabled and re-enabled from the Plugins page without a Host-side
 * error.
 *
 * Deliberately free of `@deepseek-ai/*` imports: the Host mounts plugins
 * structurally, exactly like `@dsh-instant/dsh-android`.
 *
 * @module @dsh-instant/dsh-android-ui
 */

/** Cordis plugin label. */
export const name = 'android-ui';

/** No Host-side services are required. */
export const inject = [] as const;

/** No-op `apply`: the Client half owns every effect. */
export function apply(): void {}
