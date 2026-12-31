# Lockdown file-policy bus

## Context

The RFC `rfc/2026-12-30-rfc-lockdown_file_policy_interface.md` replaces the vocabulary-only Lockdown ↔ Pi Speech channel with a generic file-policy query, A4 + B5:

- `evaluateFiles({ action: 'read' | 'write', paths, policy = 'allow' })` returns only the paths whose outcome **exactly** matches `policy`, as `{ path, target }[]`. In legacy mode, `prompt` matches the matrix value `warn`.
- `readScopes()` is a separate query that returns the directories a consumer may scan.
- The query is async. Over `pi.events`, the responder claims the request synchronously during `emit`, so zero or multiple claims fail closed immediately with no timeout.
- Channels are `rjac:lockdown:files:request` and `rjac:lockdown:files:changed`, with no `:v1` suffix.
- The contract lives in the private internal package `packages/internal/lockdown-bus` (`@repo/lockdown-bus`), which is bundled into both extensions at build time.

Current state on `feat/pi-speech`:

- Lockdown responder: `packages/pi-lockdown/src/vocabulary-policy.ts`, wired in `index.ts:91,112,114,185,246,264,298`.
- Pi Speech client: `packages/pi-speech/src/speech-policy.ts`, a synchronous `snapshot` / `check` / `subscribe`. It is used by `vocab.ts` (`scanVocabulary`, `VocabularyCache`) and `dictation.ts:181`.
- The branch is rebased onto `develop`, so `packages/internal/release-tools` and the `packages/internal/*` workspace entry are present.
- During development, `.pi/settings.json` loads both extensions from `src/index.ts` through jiti. In that setup the bus is imported as TypeScript through the workspace link, and nothing is bundled.

## Approach

### Bus package (`@repo/lockdown-bus`)

- `private: true`, with no build step. `exports` points at `./src/index.ts`, and tsconfig and eslint follow `packages/internal/release-tools`.
- It depends only on a structural `Bus = { on(channel, handler): () => void; emit(channel, data): void }` type, so it needs no Pi runtime import.
- It contains:
  - The channel constants.
  - The types `FileAction`, `FilePolicy`, `FileMatch = { path; target }` and `ReadScopes = { generation; scopes }`.
  - The request/reply validators.
  - `respond(bus, handlers)` for Lockdown, which claims the request during `emit`, filters by `cwd` and returns an unsubscribe function.
  - `createClient(bus, cwd)` for consumers, which provides `readScopes()`, `evaluateFiles()`, `canReadFiles()`, `canWriteFiles()` and `subscribe()`.
- Generation (not in the RFC; see Q2):
  - `readScopes()` returns `{ generation, scopes }`.
  - `evaluateFiles` takes an optional `generation`, and a mismatch makes it fail closed.
  - `changed` carries `{ cwd, generation }`, and the client caches the latest generation so `VocabularyCache.status()` can stay synchronous.
- Bus hash (RFC C3):
  - The bus declares `declare const __LOCKDOWN_BUS_HASH__: string | undefined` and exports `BUS_HASH = typeof __LOCKDOWN_BUS_HASH__ === 'string' ? __LOCKDOWN_BUS_HASH__ : 'dev'`.
  - **Bundled:** esbuild's `define` replaces the identifier with the hash string literal, so the bundle embeds the real hash.
  - **Dev (`.ts` loaded via jiti), vitest, `tsc`:** nothing defines the identifier. `typeof` on an undeclared global is `'undefined'` and does not throw, so `BUS_HASH` is `'dev'`. Both extensions import the same `lockdown-bus/src/index.ts` from the workspace, so both send `'dev'` and match, and no build step is needed. A source extension paired with a bundled one sees `'dev'` against a real hash, so the client reports incompatible.
  - Every request carries `busHash`.
  - On a mismatch, the responder claims the request and replies `{ incompatible: true }`. The client turns that into an `'incompatible'` result, distinct from `undefined` (absent or ambiguous). Both fail closed.

### Lockdown

- `vocabulary-policy.ts` becomes `file-policy.ts`.
- `vocabularyReadAllowed` becomes `fileOutcome(settings, cwd, input, action)`, which returns `allow | prompt | block`:
  - New mode: `evaluateFilePath(..., action).outcome`.
  - Legacy mode: `fileAccess[...][action]`, mapping `warn → prompt`. Both the requested path and its target are checked, and the most restrictive outcome wins.
- `vocabularyScopes` becomes `readScopes`, with unchanged logic.
- The `start` / `update` / `changed` / `shutdown` lifecycle stays as it is, so the `index.ts` wiring only changes names.

### Pi Speech

- `speech-policy.ts` is deleted. `vocab.ts` and `dictation.ts` use `createClient` from the bus.
- In `scanVocabulary`, both `policy.check` calls become `await client.canReadFiles(paths, generation)`. Absent paths are denied, and `target` comes from the match.
- `VocabularyCache.warm()` awaits `readScopes()`, and the generation checks use the client's cached generation.
- `VocabularyStatus` gains `'incompatible'`, shown as `vocabulary: incompatible lockdown`.

### Build

Both extensions switch `build` to esbuild bundling `src/index.ts` → `dist/index.js`:

- `@earendil-works/*`, `typebox` and `zod` stay external.
- `.d.ts` output is dropped, along with the `types` and `exports.types` fields.
- Pi Speech still runs `copy-swift.mjs`. `stt.ts:11` resolves `./apple-stt.swift` via `import.meta.url`, which still points into `dist/`.
- A shared script, `packages/internal/lockdown-bus/scripts/bundle.mjs`, computes the SHA-256 of `lockdown-bus/src/index.ts` and passes it through esbuild's `define` as `__LOCKDOWN_BUS_HASH__`. Both packages call it, so the hash is computed the same way on both sides.

## Files to modify

- New: `packages/internal/lockdown-bus/{package.json,tsconfig.json,eslint.config.mjs,README.md,src/index.ts,src/__tests__/bus.test.ts,scripts/bundle.mjs}`
- `rfc/2026-12-30-rfc-lockdown_file_policy_interface.md` (note on `generation`)
- `packages/pi-lockdown/src/vocabulary-policy.ts` → `src/file-policy.ts`, plus `src/__tests__/vocabulary-policy.test.ts` → `file-policy.test.ts`
- `packages/pi-lockdown/src/index.ts`, `package.json`, `README.md` (§ "Pi Speech vocabulary integration"), `docs/permission-flow.md` (§ "Trusted vocabulary consumers")
- `packages/pi-speech/src/speech-policy.ts` (delete), `src/__tests__/speech-policy.test.ts` (delete), `src/vocab.ts`, `src/dictation.ts`, `src/__tests__/vocab.test.ts`, `package.json`, `README.md` (§ "Vocabulary and Lockdown")
- `pnpm-lock.yaml`

## Reuse

- `evaluateFilePath`, `normalizeToolPath`, `resolveTarget` and `expandHome` from `packages/pi-lockdown/src/path-policy.ts`.
- The validators in `vocabulary-policy.ts` (`isPolicyRequest`: `MAX_PATHS = 256`, `MAX_SCOPES = 16`) and `speech-policy.ts:49-74`, which move into the bus.
- The mock bus from `speech-policy.test.ts:10-23` and the mock policy from `vocab.test.ts:47-84`, adapted to the new client.
- The `packages/internal/release-tools` layout for package and tooling config.

## Steps

> After **EACH STEP**: run code quality checks (`code-quality-checker` subagent), stage the step's files plus this plan file (steps marked done), and propose a commit for approval.

- [x] 1. Add `@repo/lockdown-bus` with its contract, client, responder and tests: claim count 0, 1 and 2; validation failures; generation mismatch; `cwd` filtering; exact `policy` matching; change subscription; and a `busHash` mismatch producing `'incompatible'`.
  - Results:
    - Lint, format and type-check pass. The bus tests have not been run yet.
    - The first `pnpm install` recalculated the stale lockfile entry, so `typescript-eslint` was resolved against the root's TypeScript 7.0.2, which it does not support (peer range `<6.1.0`), and lint broke. The fix pins `typescript: ~6.0.3` in `packages/eslint-config` devDependencies.
    - `allowWrite` entries for directories that do not exist yet need a trailing `/`. Otherwise Lockdown compiles them as exact-file rules.
- [x] 2. Lockdown: switch to the bus by replacing `vocabulary-policy.ts` with `file-policy.ts`, adding write and legacy `warn → prompt`, and updating the tests and docs.
  - Results:
    - Lint, format and type-check pass. Tests have not been run.
    - Legacy levels map through a `Record<string, FilePolicy>`, because `LockdownLevel` widens to `string` (`lockdownLevelOptions` has no `as const`). Unknown levels fail closed to `block`.
    - The null-target case is untested, because `resolveTarget` walks up to `/`, so no input yields `null`.
    - Pending: reload the session to confirm jiti loads `@repo/lockdown-bus` from source. Until step 3, Pi Speech's vocabulary is `none`, because it still uses the old channels.
    - Reload result: Lockdown loaded from source with the bus import. After the reload, Lockdown still blocked a `subagent` call (`[LOCKDOWN] Not allowed to perform action`), and `describe_vocab` reported `status: none`, as expected before step 3.
- [x] 3. Pi Speech: switch to the bus by deleting `speech-policy.ts`, making `vocab.ts` async, and updating the tests and README.
  - Results:
    - Lint, format and type-check pass. `pi.events` fits the bus's structural `Bus` type. Tests have not been run.
    - Two `'scanning'` asserts now await a microtask, because `warm()` awaits `readScopes()` first. Single-flight is asserted on resolved values, because an async `warm()` returns a new promise per call.
    - Follow-up: in `lockdown-bus`, a reply that resolves after a change event sets `latest` back to the older generation. This is still fail-closed (later checks with the old generation are rejected, and the change starts a rescan), but `generation()` can briefly regress. Fix: only accept a reply generation when no change event arrived after the request was emitted.
    - Live check (source, `'dev'` hash): after a reload, `describe_vocab` reports `status: ready` with 406 files and 1539 symbols. `.env*` files are excluded: the `.env` filter matched 0 files.
- [x] 4. Build: add `bundle.mjs` with the hash `define`, bundle both extensions, drop the `.d.ts` files, and check `pnpm pack` output, including that the embedded hash is identical in both bundles.
  - Results:
    - Lint, format and type-check pass. `pnpm build` succeeds, and both bundles print `bus 55dc197495dc`.
    - Each `dist/` holds only `index.js`, plus `apple-stt.swift` for Pi Speech.
    - Neither bundle contains a `@repo/lockdown-bus` or `.ts` import, and `__LOCKDOWN_BUS_HASH__` is replaced by the full hash. The only bare imports are `@earendil-works/*` (both) and `zod` (Lockdown).
    - Pi Speech's `SWIFT_SOURCE` still resolves `./apple-stt.swift` via `import.meta.url`.
    - `@repo/lockdown-bus` gains a no-op `build`, so turbo's `^build` invalidates both bundles when the bus changes.
    - `bundle.mjs` imports `process` and `URL` from Node and declares `console` as a global, because the shared eslint config only applies Node globals to `*.ts`.
    - Not done: `pnpm pack` (`pack` is not an allowed script). The bundles' contents were checked directly.
    - `tsconfig.build.json` in both extensions is now unused by `build`, and has been left in place.
- [x] 5. Hand over for a session reload and manual verification.
  - Results (settings `packages` entries swapped by the agent, one reload per case):
    - **Both bundled** (`dist/index.js`, real hash `55dc197495dc`): `describe_vocab` reports `ready` with 407 files and 1544 symbols, and Lockdown still blocks `subagent`.
    - **Rescan on a permission change:** after adding `bundle.mjs` to session `denyRead` via `/lockdown:session-permissions`, it dropped out (filter matches 0; totals 407→406 files, 1544→1539 symbols) and the status stayed `ready`.
    - **Duplicate Lockdown** (`src` + `dist`): `none` with 0 files (ambiguous claims fail closed), and Lockdown still blocks.
    - **Source Lockdown with bundled Pi Speech** (`'dev'` against the real hash): `describe_vocab` reports `incompatible` with 0 files.
    - **No Lockdown:** skipped at the user's request, so the session never ran without Lockdown. The `undefined` path is covered by the bus unit tests and the source-mode check in step 2.
    - `.pi/settings.json` `packages` is restored to the `src` entries.
  - Tests: `pnpm test` passes in every package: lockdown-bus 14, pi-lockdown 104, pi-speech 41, plus the unchanged packages.

Between steps 2 and 3, the two packages speak different protocols. That is acceptable because neither change has been released.

## Verification

- Unit tests: `pnpm test` covers the bus, Lockdown and Pi Speech.
- `pnpm pack` for both packages: `dist/index.js` contains the bus code and no `@repo/lockdown-bus` import, and Pi Speech's tarball contains `dist/apple-stt.swift`.
- Dev (source): with the committed `.pi/settings.json` loading both extensions from `src/index.ts`, reload. The vocabulary reaches `ready`, which confirms that jiti loads the workspace bus and that both sides use `'dev'`.
- Manual (bundled): load the built extensions by **temporarily editing the root `.pi/settings.json` `packages` list**, so the bundles never load alongside the `src` copies. Change `../packages/pi-lockdown/src/index.ts` → `../packages/pi-lockdown/dist/index.js` and `../packages/pi-speech/src/index.ts` → `../packages/pi-speech/dist/index.js`, then reload and check:
  - The vocabulary status reaches `ready` after `session_start`.
  - Adding a `denyRead` entry via `/lockdown:session-permissions` triggers a rescan that drops the denied file. Confirm with `describe_vocab`.
  - With both the Lockdown `src` and `dist` entries listed, the vocabulary is `none` (duplicate claims, fail closed).
  - With Lockdown `src` and Pi Speech `dist` listed, the vocabulary is `incompatible lockdown` (`'dev'` against the real hash).
  - Without any Lockdown entry, the vocabulary is `none`. The user runs this case, because the session then has no Lockdown protection.
  - Afterwards, restore `.pi/settings.json` with `git restore .pi/settings.json` and do not commit the temporary edits.

## Decisions (defaults; annotate to change)

1. `generation` is part of the contract: `readScopes()` returns it, `evaluateFiles` takes it optionally, and `changed` carries it. Pi Speech needs it for scan consistency. Step 1 adds a note about this to the RFC.
2. Legacy `write` takes the strictest of `fileAccess.write` and `fileAccess.edit`, matching the fail-closed stance.
3. esbuild bundling stays in this plan (step 4). Without it, a published build would import the unpublished `@repo/lockdown-bus`.
4. The dev setup (step 1 must verify this) loads extensions from `src` via jiti, so jiti must load `@repo/lockdown-bus/src/index.ts` from the workspace link. If it doesn't, fall back to a relative-path `tsconfig` alias.
5. Bus verification uses the build-time hash (RFC C3). Lockdown and Pi Speech are released together whenever the bus changes.
