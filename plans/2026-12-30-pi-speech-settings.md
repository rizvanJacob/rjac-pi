# Pi Speech: configuration in `settings.json`

## Context

The revised base RFC ([2026-12-29-rfc-pi_speech.md](../rfc/2026-12-29-rfc-pi_speech.md), NFR2, "Configuration and strict completion", and the 2026-12-30 revision log) moves pi-speech configuration from `~/.pi/agent/pi-speech/config.json` into a `speech` key in Pi's `settings.json`. It also adds two keys: `thinking` and `cleanupPrompt`.

Decided by the user:

- Global (`~/.pi/agent/settings.json`) and workspace (`.pi/settings.json`) settings. The workspace overrides global, as in Lockdown.
- Use the merged settings Pi's `SettingsManager` returns; no merging in pi-speech.
- Read workspace settings only for trusted projects.
- Read settings once per session; edits take effect after `/reload`.
- Drop `config.json` with no migration.
- `cleanupPrompt` replaces the instruction text of the built-in prompt. The output-format instruction stays the same.
- `thinking` uses Pi's levels; default `off`.
- Other extensions use the documented key only, with no runtime API. Export the `PiSpeechSettings` type.
- The settings key is `speech` (like Lockdown's `lockdown`), not `pi-speech`.

## Approach

Replace `loadConfig()` in `config.ts` with `loadSettings(cwd, projectTrusted)`:

```ts
SettingsManager.create(cwd, getAgentDir(), { projectTrusted }).getSettings()['speech']
```

`getSettings()` already deep-merges global and workspace settings (`deepMergeSettings` in Pi's `settings-manager.js`):

- A key set in the workspace replaces the global value, even if it's invalid.
- A key missing from the workspace keeps the global value.
- With `projectTrusted: false`, Pi doesn't load the workspace file at all.

pi-speech only validates the merged object with the existing `parseConfig` rules, extended for the two new keys. The `{ config, warnings }` interface stays, so the code that uses it barely changes.

**When settings are read:** load once in `session_start` and keep the result for the session. Recordings, the help panel and `/dictate status` use it. `/reload` runs `session_shutdown` then `session_start`, which reloads it.

| Key             | Validation (unchanged unless noted)                                                                   | Used by      |
| --------------- | ----------------------------------------------------------------------------------------------------- | ------------ |
| `locale`        | `[A-Za-z0-9-]{2,64}`                                                                                  | `stt.ts`     |
| `model`         | `provider/id` via `modelKey`, or null                                                                 | `model.ts`   |
| `thinking`      | **new:** one of Pi's `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`                        | `model.ts`   |
| `ffmpeg`        | absolute path, no NUL                                                                                 | `mic.ts`     |
| `microphone`    | `default` or `0`–`999`                                                                                | `mic.ts`     |
| `cleanupPrompt` | **new:** non-empty string, at most 8,000 characters, no control characters other than newline and tab | `distill.ts` |

**`thinking`:** `off` (the default) sends no `reasoning` option. The request currently hardcodes `reasoning: 'minimal'`, so with no setting, cleanup now runs without reasoning. Other levels are passed through as `reasoning`.

**`cleanupPrompt`:** split `CLEANUP_SYSTEM` in `distill.ts` into two constants:

- `CLEANUP_INSTRUCTIONS`: the editing rules (the first four lines today);
- `CLEANUP_OUTPUT_FORMAT`: the last line, "Output exactly one JSON object `{"text":"the edited prompt"}`…".

The system prompt is `(cleanupPrompt ?? CLEANUP_INSTRUCTIONS)`, then a newline, then `CLEANUP_OUTPUT_FORMAT`. The default prompt text is unchanged. The payload, parser, timeout, single call and raw fallback stay as they are.

**`speechDir()`** (`~/.pi/agent/pi-speech/`) stays: it holds the compiled helper (`bin/`). It's no longer read for config.

## Files to modify

- `packages/pi-speech/src/config.ts`: `loadSettings`, `PiSpeechSettings`, new key validation; remove `loadConfig`/`config.json` reading.
- `packages/pi-speech/src/index.ts`: `export type { PiSpeechSettings }`.
- `packages/pi-speech/src/dictation.ts`: load settings once in `session_start` (`RuntimeDeps.config` takes `cwd` and `projectTrusted`); recordings and `/dictate status` use the session copy; pass `thinking` and `cleanupPrompt` through.
- `packages/pi-speech/src/model.ts`: `strictComplete` takes `thinking`.
- `packages/pi-speech/src/distill.ts`: split `CLEANUP_SYSTEM`; `cleanTranscript` takes optional instructions.
- Tests: `src/__tests__/cleanup.test.ts` (validation, prompt), new `src/__tests__/settings.test.ts` (loading, trust), `src/__tests__/dictation.test.ts` (load once, warnings, status).
- `packages/pi-speech/README.md`: replace "Trusted configuration".
- `rfc/2026-12-29-rfc-pi_speech.md`: revision log decisions (already recorded).

## Reuse

- `SettingsManager.create(cwd, agentDir, { projectTrusted })` and `getSettings()` from `@earendil-works/pi-coding-agent`. Lockdown mocks `SettingsManager` the same way in its tests (`packages/pi-lockdown/src/__tests__/settings.test.ts`).
- `ctx.isProjectTrusted()` from `ExtensionContext`.
- `parseConfig` and `modelKey` in `config.ts` for per-key validation.
- Pi's thinking level list: `MODEL_THINKING_LEVELS` / `ModelThinkingLevel` in `@earendil-works/pi-ai`. If it isn't importable from the peer dependencies, use a local `as const` list with a comment pointing to it.
- The current `CLEANUP_SYSTEM` text, split without rewording.

## Steps

After **EACH STEP**, run code quality checks with the `code-quality-checker` subagent (lint:fix, format:fix, check-types) and the package tests, update this checklist, then stage the step's files (including this plan), review `git diff --cached`, propose a commit message and wait for approval before committing.

- [x] 1. **Load from `settings.json`, once per session.**
  - Add `loadSettings(cwd, projectTrusted)` in `config.ts`, using Pi's merged settings as above. Validate with `parseConfig`.
  - A non-object `speech` value: warning, defaults used.
  - Remove `loadConfig` and `config.json` reading.
  - In `dictation.ts`, load in `session_start` with `ctx.cwd` and `ctx.isProjectTrusted()`, keep the result and its warnings for the session, and clear them on `session_shutdown`. Recordings and `/dictate status` use the stored copy.
  - Export `PiSpeechSettings` (all keys optional) from `index.ts`.

  Tests (mocked `SettingsManager`):
  - global only; workspace only; both, with workspace winning;
  - a key missing from the workspace keeps the global value;
  - an invalid workspace value disables that feature (merge result) instead of using the global value;
  - `projectTrusted: false` is passed through;
  - an existing `config.json` is ignored;
  - settings are read once per session, not per recording.

- [x] 2. **`thinking` setting.** Validate against Pi's levels, default `off`. `strictComplete(ctx, model, thinking)` omits `reasoning` for `off` and passes other levels through. Tests: default sends no `reasoning`; `low` sends `reasoning: 'low'`; an invalid value warns and uses `off`.
- [x] 3. **`cleanupPrompt` setting.** Split `CLEANUP_SYSTEM` into `CLEANUP_INSTRUCTIONS` and `CLEANUP_OUTPUT_FORMAT` without changing the default text. `cleanTranscript` takes optional instructions and always appends the format. Tests:
  - the default system prompt is byte-identical to today's `CLEANUP_SYSTEM`;
  - a custom prompt replaces the instructions and is followed by the unchanged format line;
  - too long, or with control characters: warning plus the built-in instructions;
  - malformed output with a custom prompt still falls back to raw.
- [x] 4. **Status and warnings.**
  - `/dictate status` and the help panel keep their current fields, and add `thinking` and `prompt: default | custom`. Never print the prompt text.
  - Warnings name the key (e.g. "`speech.model` invalid; cleanup disabled") without echoing the value. Show them once, when settings load at session start, not on every recording.

  Tests: status text; warnings shown once per session; warnings don't contain the value.

- [x] 5. **README.** Replace "Trusted configuration" with a "Settings" section:
  - an example `settings.json` and the key table;
  - precedence (workspace over global, as merged by Pi);
  - workspace settings are ignored for untrusted projects;
  - changes apply after `/reload`;
  - `config.json` is no longer read, so move its values into `settings.json`;
  - the accepted risks: a workspace can choose the model, `ffmpeg` path and prompt, and a custom prompt replaces the built-in safety instructions;
  - the exported `PiSpeechSettings` type.
- [ ] 6. **Manual check (user).** Reload Pi on macOS:
  - global-only settings, then a workspace override of `model` and `locale`;
  - an invalid workspace `model`: cleanup disabled with a warning, not the global model;
  - an untrusted project ignores the workspace values;
  - `thinking: "low"` and a custom `cleanupPrompt` both work end to end;
  - an edit takes effect only after `/reload`;
  - an old `config.json` alone has no effect;
  - `/dictate status` shows the right values.

## Verification

- Unit tests:
  - loading through `SettingsManager`, including trust and no merging in pi-speech;
  - read once per session;
  - `config.json` ignored;
  - `thinking` mapping, including `off`;
  - the default prompt unchanged, and a custom prompt replacing the instructions with the format kept;
  - prompt limits;
  - status text, and warning text without values.
- Existing cleanup tests still pass: exact model, no fallback model, one call, raw fallback on failure or malformed output, cancellation restores the editor.
- Manual check from step 6.
