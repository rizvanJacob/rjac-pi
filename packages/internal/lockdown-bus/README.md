# @repo/lockdown-bus

Private contract for the Lockdown file-policy bus: channel names, types, validators, `respond` (Lockdown side) and `createClient` (consumer side, e.g. Pi Speech). It is not published; each extension's bundler inlines it.

## Claim protocol

- The client emits one mutable request on `FILES_REQUEST` with `responders: 0`.
- A responder whose session cwd matches synchronously increments `responders` and sets `reply` to a promise.
- The client accepts the reply only when exactly one responder claimed it; none or several fail closed (`undefined`) immediately, with no timeout.
- Replies are validated; any malformed, stale or rejected reply yields `undefined`.

## BUS_HASH

`BUS_HASH` is `'dev'` when loaded from source (both sides share this file) and the real content hash when bundled (the bundle script arrives in step 4). A mismatch yields `'incompatible'`.

This is compatibility checking, not authentication: any extension can emit or answer on the bus.
