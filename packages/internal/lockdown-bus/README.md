# @repo/lockdown-bus

Private contract for the Lockdown file-policy bus: channel names, types, validators, `respond` (Lockdown side) and `createClient` (consumer side, e.g. Pi Speech). It is not published; each extension's bundler inlines it.

## Claim protocol

- The client emits one mutable request on `FILES_REQUEST` with `responders: 0`.
- A responder whose session cwd matches synchronously increments `responders` and sets `reply` to a promise.
- The client accepts the reply only when exactly one responder claimed it; none or several fail closed (`undefined`) immediately, with no timeout.
- Replies are validated; any malformed, stale or rejected reply yields `undefined`.

## BUS_HASH

`BUS_HASH` is `'dev'` when loaded from source (both sides share this file) and the real content hash when bundled (see below). A mismatch yields `'incompatible'`.

`scripts/bundle.mjs` is called from each extension's `build` (`node ../internal/lockdown-bus/scripts/bundle.mjs <entry> <outfile> [--external <name>]...`). It hashes `src/index.ts` with SHA-256 and injects the hash via esbuild `define`; `@earendil-works/*` and `typebox` stay external. Any bus edit requires rebuilding and releasing both extensions together. The no-op `build` script exists only so Turbo's `^build` dependency invalidates both extensions' cached bundles when the bus source changes.

This is compatibility checking, not authentication: any extension can emit or answer on the bus.
