# Generic Lockdown file-policy interface for trusted extensions

## Problem Context

Pi Speech builds a dictation vocabulary from file names and symbols in the project. Lockdown only polices agent `tool_call`s, so it cannot see Pi Speech's own `git ls-files` / `git grep` reads (see `2026-12-29-rfc-pi_speech.md`). To stay inside Lockdown policy, this branch added a query interface to Lockdown:

- `packages/pi-lockdown/src/vocabulary-policy.ts` holds the responder. It listens on `pi.events` for `rjac:lockdown:vocabulary:request:v1` and replies on `…:reply:v1` with `{ id, cwd, generation, scopes, decisions[] }`. A `decision` is `{ path, allowed, target }`. Whenever settings change it emits `…:changed:v1` with a fresh UUID generation: on `session_start`, `/lockdown:reset`, session-permission edits, and "Allow for this session" grants (`index.ts:112,185,244-265,298`).
- `packages/pi-speech/src/speech-policy.ts` holds the client. It emits a request and collects replies _synchronously during `emit`_. It accepts exactly one well-formed reply. With no reply or more than one, it fails closed.
- `vocabularyReadAllowed()` answers read only. It returns `true` only for an `allow` outcome: `evaluateFilePath(..., 'read')` in new mode, or `fileAccess[...].read === 'allow'` in legacy mode. `vocabularyScopes()` returns `cwd` plus the explicit `allowRead` directories.

There are two concerns with this design:

1. **It is named and shaped for a single consumer.** "Vocabulary" leaks Pi Speech's use case into Lockdown's API. It only answers _read_, and it collapses Lockdown's three-way outcome (`allow | prompt | block`) into a boolean. Another extension that reads or writes files on its own, such as an indexer, a formatter hook or a doc generator, would need another bespoke channel.
2. **Transport is a stringly-typed event bus.** The payload contract is duplicated by hand on both sides: constants, shapes and validation. Nothing checks it at compile time. Per `packages/pi-speech/README.md:91`, when Lockdown is not loaded, any extension can answer the request and allow every path.

## Goals

- Replace the vocabulary-specific interface with a generic file-policy query that answers both read and write.
- Choose the transport between Lockdown and its consumers. Specifically, decide whether Pi Speech should depend on Lockdown and call it directly instead of going through `pi.events`.
- Keep every security property of the current design.

## Requirements

### Functional requirements

- Consumers can ask "may I read / write these paths?" for a batch of paths, given a `cwd`.
- Every decision reflects the **live** effective policy: settings loaded at `session_start`, `/lockdown:reset`, session-permission edits, and in-memory "Allow for this session" grants.
- Read-scope discovery (`cwd` plus explicit `allowRead` directories) remains available to consumers that enumerate files.
- Consumers are notified when the policy changes (generation bump), so caches can be invalidated.
- The query never prompts, never grants permission, never uses Pi-installation exemptions, and is not an agent-callable tool.
- Both new (path-list) mode and legacy (matrix) mode are supported.
- If Lockdown is absent, ambiguous (two copies) or malformed, the consumer fails closed.

### Non-functional requirements

- The payload contract is defined once and type-checked in both packages.
- The query is asynchronous (returns a `Promise`) and cheap enough for batches of about 128 paths (current Pi Speech batch size; Lockdown caps a request at 256). An absent or duplicate responder is still detected immediately, with no timeout.
- No new runtime coupling that breaks loading the packages as separate extensions (`pi -e lockdown -e speech`).

## Options

### Part A: Generic request shape

#### A1: Two boolean predicates, `canReadFiles` / `canWriteFiles`

Expose two queries: `canReadFiles(paths) → { path, allowed, target }[]` and `canWriteFiles(paths) → …`. `allowed` is `outcome === 'allow'`. This is a direct rename of today's behaviour plus a write twin.

- Pro: simplest for consumers. It matches the user's mental model.
- Con: there are two endpoints to keep in sync. Collapsing to a boolean bakes one policy decision into Lockdown: "a soft read denial (`prompt`) counts as _no_". That decision is right for unattended scanners, but an interactive consumer might want to show its own prompt or escalate. Adding `edit`/`other` later means more endpoints.

#### A2: One `evaluate` query with an action and raw outcomes

Expose a single query, `evaluateFiles({ action: 'read' | 'write', paths }) → { path, outcome: 'allow' | 'prompt' | 'block', rule?, target }[]`. In legacy mode the matrix maps `allow → allow`, `warn → prompt`, `block → block`. `canReadFiles` / `canWriteFiles` become one-line consumer helpers: `outcome === 'allow'`.

- Pro: one endpoint. It mirrors the existing `evaluateFilePath(policy, cwd, path, action)` signature and `PathEvaluation` type (`path-policy.ts:16-27,195`). It adds no new concepts, and the "non-allow is a hard exclusion" rule stays explicit at the call site. Adding `edit` later is an enum widening, not a new channel.
- Con: consumers must remember that `prompt` is not permission. The helper and the docs mitigate this.
- Con: every consumer has to post-process the result to get what it actually wants, usually "the paths I may use". That filtering logic is repeated in each consumer and is easy to get subtly wrong.
- Note: write checks must never execute the soft-remove/`write` side effects or the prompt branch in `index.ts`. They evaluate policy only.

#### A3: A2 plus a separate `scopes` query

Same as A2, but discovery roots move to their own query, `readScopes() → string[]`, instead of being piggy-backed on every decision reply. Policy state queries (`generation`, `scopes`) are kept separate from per-path decisions.

- Pro: a write-only or path-only consumer never pays for scope resolution, which does `lstat` and evaluation per `allowRead` entry. The reply shape stays uniform.
- Con: one extra round trip for scanners. This is negligible: both queries are in-process.

#### A4: A3 plus a `policy` filter

Same as A3, but the request takes `policy: 'allow' | 'prompt' | 'block'`, defaulting to `'allow'`. In legacy mode `prompt` matches the matrix value `warn`. The reply contains only the paths whose outcome exactly equals `policy` (not a threshold: `'prompt'` does not include `allow` paths), as `{ path, target }[]`, in request order:

```ts
evaluateFiles({ action: 'read' | 'write', paths, policy?: 'allow' | 'prompt' | 'block' }): Promise<{ path: string; target: string }[] | undefined>
```

With the default, the reply is exactly "the paths I may use", and `canReadFiles(paths)` / `canWriteFiles(paths)` reduce to `evaluateFiles({ action, paths })`. `target` stays in the reply because Pi Speech checks that each file's realpath matches the canonical target before opening it. The consumer validates that the reply is an in-order, duplicate-free subset of the request.

- Pro: consumers get the answer they want without post-processing, and the safe choice is the default. It keeps A2's single endpoint and A3's separate scopes. An interactive consumer can still ask for `policy: 'prompt'` to find the paths it should confirm itself.
- Con: consumers that need all three outcomes make up to three calls. No current consumer needs this.

### Part B: Transport

Constraint discovered while evaluating: Pi loads every extension through jiti with `moduleCache: false` (`pi-coding-agent/dist/core/extensions/loader.js:504`). If Pi Speech `import`s `@rjac/pi-lockdown`, it gets a **separate module instance** of Lockdown. It does not get the one Pi loaded as an extension. That instance has none of the live state: no loaded settings, no session grants and no generation. This rules out the naive form of "call a function in Lockdown".

#### B1: Keep `pi.events` (status quo, generalized)

Rename the channels to `rjac:lockdown:files:request` / `rjac:lockdown:files:changed` and carry the A4 payload. The interface has not been released, so the `:v1` suffixes are dropped.

The query becomes asynchronous without giving up synchronous responder detection. Pi's bus calls `EventEmitter.emit`, which runs every handler synchronously up to its first `await` (`pi-coding-agent/dist/core/event-bus.js`). The consumer emits a mutable request object, and the responder _claims_ it during `emit`: it increments `request.responders` and sets `request.reply` to a `Promise` of the result. When `emit` returns, the consumer checks the claim count. Zero means Lockdown is absent and more than one means the reply is ambiguous; both fail closed immediately. Exactly one means the consumer awaits `request.reply` and validates the result. A rejected promise also fails closed. Awaiting is raced against the consumer's own `AbortSignal` (Pi Speech already has an 8-second scan timeout), so a hung responder cannot stall it. The separate reply channel and `id` correlation are no longer needed.

The alternative, an asynchronous reply channel, was rejected. It would need a timeout to detect both an absent responder and a duplicate one.

Async gives the responder room to move from `realpathSync`/`lstatSync` to `fs.promises`, so 256-path batches stop blocking the event loop, without a contract change. Today the evaluator is still synchronous, so the immediate gain is the API shape.

- Pro: the bus is already wired up and tested. Moving to claims changes the payload, not the mechanism. It is the documented Pi mechanism for inter-extension communication (`docs/extensions.md` "pi.events"). There is no package coupling, so the packages load and version independently. Duplicate responders are detectable (claim count ≠ 1 → fail closed).
- Con: the contract is duplicated by hand, with no compile-time checking. It is spoofable when Lockdown is absent. Detecting responders relies on `emit` running handlers synchronously up to their first `await`.

#### B2: Pi Speech depends on Lockdown and calls the pure evaluator directly

Add `@rjac/pi-lockdown` as a dependency. Export `loadSettings`, `evaluateFilePath` and the scope helper from a subpath, e.g. `@rjac/pi-lockdown/policy`. Pi Speech loads the settings itself and evaluates locally.

- Pro: fully typed, no bus, nothing to spoof, and works with no responder.
- Con: **it is not live.** It cannot see "Allow for this session" grants, `/lockdown:session-permissions` edits or `/lockdown:reset`, and it has no generation or change signal. Settings are parsed twice, and parse errors may surface twice. It also needs the subagent detection to match. It would use policy even when the user has _not_ loaded Lockdown. That is arguably safer, but it changes what "Lockdown not installed" means. This fails the live-policy functional requirement.

#### B3: Pi Speech depends on Lockdown; Lockdown publishes a live service on `globalThis`

The loaded Lockdown instance registers a service object under `globalThis[Symbol.for('rjac.lockdown.files')]` at `session_start` and removes it at `session_shutdown`. The service has `evaluateFiles`, `readScopes`, `generation` and `subscribe`. A typed accessor exported from `@rjac/pi-lockdown/policy` returns `service | undefined`, and Pi Speech calls it directly.

- Pro: typed direct function calls over live state. It satisfies "call a function there". There is no payload validation on every call.
- Con: it is a process-wide global, which can't be scoped per `cwd`/session the way the bus `cwd` filter is. It is just as spoofable as the bus, and worse: the last writer silently wins, so duplicate copies of Lockdown can no longer be detected. It also adds a runtime dependency edge, and a version mismatch between the installed Lockdown and the one Speech compiled against fails only at runtime. In practice it is the bus with weaker guarantees.

#### B4: Hybrid: shared typed contract, bus transport

Keep `pi.events` as the transport (B1). Move the channel names, payload types and the client/responder validation into one exported module, `@rjac/pi-lockdown/policy-contract`. It has no runtime state and no Pi imports. Pi Speech takes `@rjac/pi-lockdown` as a `workspace:*` dependency and imports the contract. It does not import Lockdown's extension entry point. Because the contract module is pure (constants, types, validators), loading a second module instance of it is harmless.

- Pro: one definition of the protocol, checked at compile time on both sides. Live state and duplicate detection are preserved, and the packages still load as separate extensions. This answers the "make Lockdown a dependency" request in the way that actually works under `moduleCache: false`.
- Con: there is still a dependency edge, and Lockdown must keep the contract subpath stable. It is the first `workspace:` runtime dependency between packages in this repo; today only `@repo/eslint-config` is shared. Spoofing when Lockdown is absent is unchanged from B1.

#### B5: Internal bus package, bundled into both extensions, bus transport

Keep `pi.events` as the transport (B1). Put the contract in a private workspace package, `packages/internal/lockdown-bus` (`@repo/lockdown-bus`, `"private": true`). It sits next to the existing `packages/internal/release-tools` on `develop`, which `pnpm-workspace.yaml` already includes via `packages/internal/*`. The package holds only the event names, payload types, request/reply validators and the `canReadFiles` / `canWriteFiles` helpers. It has no state, no Pi runtime imports and no build step: `exports` points at `./src/index.ts`.

Lockdown and Pi Speech each list it as a `devDependency` (`workspace:*`). Their `build` switches from `tsc` emit to an esbuild bundle of `src/index.ts` → `dist/index.js`, inlining the bus code. The bundle keeps `@earendil-works/*`, `typebox` and Lockdown's `zod` external. It must not mark all packages external, because the bus is resolved through `node_modules`. `tsc --noEmit` remains the type check. Published `.d.ts` files are dropped, because they would reference an unpublished package. Pi Speech keeps `copy-swift.mjs` after bundling.

- Pro: one definition of the protocol, type-checked on both sides. Neither extension depends on the other, and nothing extra is published to npm. Live state, per-cwd filtering, duplicate-responder detection and independent loading are all kept from B1. Each extension carries its own copy of the stateless bus code, which is harmless under `moduleCache: false`.
- Con: it adds a bundler to two packages' build scripts, and esbuild becomes a direct dev dependency. Published packages stop shipping type declarations. A Lockdown and a Pi Speech built from different repo revisions can embed different bus code. A reply that fails validation fails closed. Spoofing when Lockdown is absent is unchanged from B1.

### Part C: Bus verification

Lockdown and Pi Speech are released separately, so a user can install two builds that embed different bus revisions. The reply validators reject a wrong shape, but not a change in meaning, such as `policy` switching from exact match to a threshold. Separately, any extension in the process can answer the request.

One constraint applies to every option. All extensions run in one Node process with shared access to `pi.events`, the filesystem and each other's loaded code. Anything an extension embeds to prove its identity (a hash, a secret, a private key) ships in its published bundle and can be copied. Runtime messages can therefore be checked for **compatibility**, but not **authenticated**. Against impersonation, the defence stays the same: duplicate claims fail closed while Lockdown is loaded.

#### C1: Validators only (status quo)

No extra check. The consumer relies on payload validation.

- Pro: nothing to add.
- Con: a semantic change in the bus that keeps the same payload shape goes undetected.

#### C2: Hand-bumped protocol number

The bus exports `PROTOCOL = 1`, and both sides send and compare it. A developer bumps it when the contract's meaning changes.

- Pro: the packages stay independently releasable until a real break. Source builds and published builds interoperate.
- Con: it depends on someone remembering to bump it, and a missed bump fails open to a semantic mismatch.

#### C3: Build-time content hash of the bus source

At bundle time, esbuild computes the SHA-256 of `packages/internal/lockdown-bus/src/index.ts` and injects it with `define`. When running from source, the hash falls back to `'dev'`, which is valid because both extensions then load the same file. The request carries `busHash`. On a mismatch, the responder still claims the request but answers `incompatible`, so the consumer can tell "wrong version" apart from "Lockdown absent". The consumer fails closed and reports it, e.g. `vocabulary: incompatible lockdown`.

- Pro: automatic and exact. Any bus change is detected without a manual step.
- Con: any edit to the bus, even a comment, makes the two extensions incompatible until both are rebuilt, so they must be released together. A source build never matches a published build, which fails closed.

#### C4: Signed messages

A key pair is created. Lockdown signs each reply, and Pi Speech verifies the signature with an embedded public key.

- Pro: on paper, it proves the reply came from Lockdown.
- Con: signing happens at runtime inside Lockdown, so the private key must ship in Lockdown's published bundle, and anyone can extract it. That gives no more assurance than C3. It also needs a CI secret and separate dev and prod keys or builds. Rejected.

#### C5: Shared secret challenge-response

The consumer sends a nonce, and the responder returns an HMAC of it under a secret embedded in both bundles.

- Pro: none beyond C3.
- Con: the secret ships in both bundles, so it fails the same way as C4. Rejected.

#### Out of scope: package provenance

Verifying that the _installed_ Lockdown came from this repository is an install-time concern, not a runtime one. npm provenance via GitHub Actions OIDC addresses it without a long-lived signing key. `publish.yml` already grants `id-token: write`, but its publish command does not pass `--provenance`.

## Proposed Solution

**Request shape: A4** (single async `evaluateFiles({ action, paths, policy = 'allow' })` returning the matching paths, with `readScopes()` separate). **Transport: B5** (internal bus package bundled into both extensions, over `pi.events`).

A4 is chosen because it answers read and write through one endpoint. It reuses Lockdown's existing `evaluateFilePath` outcomes (`allow | prompt | block`) instead of inventing a parallel boolean API. The `policy` filter removes A2's post-processing, and defaulting it to `'allow'` makes the safe answer the one consumers get without asking. `canReadFiles` / `canWriteFiles` stay as one-line helpers, so the ergonomics of A1 are kept without fixing "prompt means no" into Lockdown. The trade-off is that a consumer needing all three outcomes makes several calls, which no current consumer does.

B5 is chosen because "call Lockdown directly" can only see live policy if the call reaches the instance Pi loaded, and `moduleCache: false` means an import never does. B2 therefore fails the live-policy requirement. B3 meets it only through a global that loses duplicate detection and cwd scoping. B4 and B5 both deliver the real benefit of a dependency, a single type-checked contract, and keep the properties of the bus that the security design relies on: live state, per-cwd filtering, fail-closed on zero or multiple responders, and independent loading. B5 is preferred over B4 because Pi Speech does not depend on Lockdown, and the contract never becomes a published package, which would have no use on its own. The trade-offs accepted are a bundled build with no shipped `.d.ts` files, and continued spoofability when Lockdown is not loaded. The latter is already documented and only ever degrades to "no Lockdown policy", which is the user's explicit configuration.

**Bus verification: C3** (build-time content hash). C3 is chosen over C2 because it needs no manual step and cannot drift silently. A missed C2 bump would fail open to a semantic mismatch, while a C3 mismatch always fails closed. The trade-off is that Lockdown and Pi Speech must be released together whenever the bus changes, which is acceptable while both are maintained in this repo. Authentication (C4, C5) is rejected because in-process secrets cannot be kept. Impersonation remains covered only by duplicate-claim detection while Lockdown is loaded.

Verification: `pnpm pack` each package and confirm `dist/index.js` contains the bus code and no `@repo/lockdown-bus` import. Then load both with `pi -e … -e …` and run one vocabulary scan.

Prerequisite: this branch (`feat/pi-speech`) predates `packages/internal/`. Merge or rebase onto `develop` before adding the bus package.

Open questions:

- Should Pi Speech refuse to build vocabulary at all when no Lockdown responder exists? It does today because `snapshot()` returns `undefined` and yields an empty vocabulary. Confirm that this stays the intended behaviour.
- Does `write` need legacy `edit`/`other` distinctions, or is `read | write` enough for now?
- Can esbuild bundle these packages cleanly under the TypeScript 7 setup, and does jiti load a single bundled `dist/index.js` without issue? Check both before converting the builds.
