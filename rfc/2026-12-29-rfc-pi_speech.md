# Lockdown-compatible on-device dictation for Pi

_Status: Draft — 2026-12-29. Revised 2026-12-30: configuration moves to Pi `settings.json` (see [Configuration and strict completion](#configuration-and-strict-completion) and [Revision log](#revision-log))._

## Problem Context

A local voice input layer would make Pi useful for longer, conversational coding prompts without granting the agent additional tools or giving a second model authority over the session. We want Apple's macOS 26+ SpeechAnalyzer/SpeechTranscriber rather than maintaining a local inference server or uploading microphone audio.

The upstream `pi-speech` package has a good foundation: a native Swift transcription helper, incremental recognition, vocabulary hints, and prompt-editor integration. Its existing behavior, however, also assumes trust in the extension itself:

- `src/model.ts` automatically chooses a fast available model, tries other providers when calls fail, and uses the current session model for the final check of long drafts. Changing the preferred model does not constrain those fallbacks.
- `src/vocab.ts` runs Git commands covering the repository, including untracked files, outside Pi's agent-tool pipeline. `src/distill.ts` forwards selected file names, symbols, prior conversation, editor text and dictation to the cleanup model.
- `src/dictation.ts` supports automatic submission, background draft rewriting, and transcript files retained after some cancellation and draft paths.
- `src/voice-mode.ts`, `src/realtime.ts` and `src/voice-session.ts` implement a separate realtime model with its own functions, including UI-dialog answering and session control; `src/herdr-targets.ts` can send prompts and keystrokes to other sessions.

Lockdown is a tool-level policy, not an OS sandbox. Its `tool_call` listener in `packages/pi-lockdown/src/index.ts` cannot police an extension's direct filesystem reads, Git subprocesses, or model API calls. The current path-list policy also intentionally distinguishes a read that is already allowed from one that requires user confirmation; a soft read denial is not permission for background scanning.

Why now: voice input should be usable in the existing locked-down Pi workflow without changing the threat model. We want the convenience of LLM cleanup and code vocabulary, but without implicit provider selection, unauthorized reads or a new approval channel.

### Import baseline

The first commit on `feat/pi-speech` imports only `packages/pi-speech/` from [jkeskikangas/pi-mobile](https://github.com/jkeskikangas/pi-mobile/tree/938d53dd386b611e6a5920ac65c8ef30d8a9c447/packages/pi-speech), upstream commit `938d53dd386b611e6a5920ac65c8ef30d8a9c447` (package version 0.1.0). All 45 file blobs and their modes match upstream, including the tests and MIT license. The rest of pi-mobile was intentionally not imported.

The import is a starting snapshot, not a release or a security-hardened package. It still has the upstream name, source entry point and dependencies; it is not added to the project's loaded extensions, and the workspace lockfile has not been regenerated. The base is `develop` at `21a80779b62e211a3ebe3cef1c96ab0567851f67`. Implement the changes below in subsequent commits, preserving the upstream attribution.

## Goals

- Publish a focused `@rjac/pi-speech` extension for local, interactive dictation on macOS 26+.
- Retain optional LLM transcript cleanup, with an explicitly configured, exact provider/model and no fallback model.
- Warm repository vocabulary on extension/session load, then lazily refresh using Git's existing repository discovery and declaration search. Let Lockdown's effective read configuration extend the scan to explicitly permitted additional repositories and exclude denied files.
- Preserve the normal Pi editor, keyboard workflows, and permission dialogs. Do not change active tools or add agent-callable capabilities.
- Defer conversational voice mode, realtime speech, TTS and remote session control to a separate design.

## Requirements

### Functional requirements

- **FR1 — Local STT.** Reuse the upstream Swift helper and Apple SpeechTranscriber. Stream audio and volatile/final transcript updates locally. Unsupported OS, locale or unavailable assets produce actionable errors; never switch to cloud STT. First-use native compilation and Apple model asset downloads are permitted and documented.
- **FR2 — User-controlled input.** Start/finish dictation using `Alt+M` or `/dictate`; Enter while recording ends recording, and Escape cancels and restores the pre-recording editor state. The final transcript is inserted into the editor for review. A separate ordinary Enter submits it. No auto-send, auto-steer or execution from recognized speech. Preserve any existing editor text; an idle session is required to start a recording.
- **FR3 — Strict optional cleanup.** If configured, call exactly the selected registered provider/model once for the completed utterance. The cleanup call is text-only, with no tools, subagents or additional credentials. Missing configuration disables cleanup. Unknown, unavailable, out-of-scope or unauthorized model, timeout, provider failure, empty/invalid output, or cancellation must never trigger another model, including the main session model. On a non-cancellation failure, use the raw transcript with the original editor text and an unobtrusive status; on cancellation, restore the original editor state. A user may recover the raw transcript in memory via `/dictate raw` or undo the insertion. No heuristic rewriting masquerading as raw fallback.
- **FR4 — Git-backed, multi-repository vocabulary and warm cache.** Once Lockdown is initialized in an interactive session, start a bounded asynchronous warm-up. Scan the current repository's working directory and explicitly permitted additional directory scopes from the effective Lockdown read configuration using existing internal Git commands. Git supplies tracked/non-ignored untracked file candidates; use Lockdown to filter candidates before caching paths or opening source files. Preserve declaration provenance without storing source contents. Keep the upstream 60-second TTL from scan completion, lazy refresh on the next dictation after expiration and single-flight scans. No polling or file watcher.
- **FR5 — Lockdown determines eligible scope and denies.** Share the effective read policy from the live Lockdown instance, not a second interpretation or stale configuration. Explicit read-denial and other non-allow outcomes are hard exclusions for unattended vocabulary collection (even when the ordinary interactive read would prompt). Check requested and canonical paths before extraction. No background approval prompts. Named allowed directory scopes can extend collection to another Git repository, but an exact file allowance must never expand to its parent repository. Wildcard/all or `:external` grants do not trigger unbounded repository discovery. If Lockdown is absent/incompatible or Git is unavailable, skip the affected vocabulary scan; dictation still works.
- **FR6 — UI interoperability.** Normal Pi and extension UI, including Lockdown's `select`, `confirm`, `input` and custom permissions editor, remains keyboard-operable. Speech UI must be cancellable via keyboard and not intercept unrelated dialog keystrokes. Do not patch or resolve Lockdown dialogs from transcripts or models. Future voice-dialog support must retain the original keyboard route, scope the active prompt, and be designed separately.
- **FR7 — No new agent tools.** No new `registerTool`, no `setActiveTools`, no Bash enablement or custom-tool permission changes. No secondary model with tool definitions; no Herdr or pi-mobile bridge in this release.
- **FR8 — Visible state.** Show idle/listening/finishing/cancelled or failed state, partial transcript, selected locale, cleanup availability, and whether vocabulary was restricted or skipped. Never display excluded filenames or content in status messages.

### Non-functional requirements

- **NFR1 — Fail closed.** The microphone, optional model call and permitted file scan are separate capabilities. A failure in one must not escalate another capability. No audio, repository material or transcript goes to another provider because of a fallback.
- **NFR2 — Settings-file configuration.** All settings come from the `speech` key in Pi's `settings.json`: global (`~/.pi/agent/settings.json`) and workspace (`.pi/settings.json`). The workspace value of each key overrides the global one, as Lockdown does: the workspace is the source of truth. No other source: no `pi-speech/config.json`, migration, environment override, model suggestion or agent-callable setter. Validate shape; on an invalid value, disable the affected feature with a warning. Accepted consequence: a workspace can choose the cleanup model, prompt, thinking level and ffmpeg path.
- **NFR3 — Minimize data.** Do not persist raw audio, transcripts, drafts or learned vocabulary by default. Retain only transient editor/recording state and the most recent raw utterance in memory; clear on session teardown. Ordinary Pi session retention after the user submits is unchanged. Apple model assets and cached native helper are not transcript storage.
- **NFR4 — Bounded work.** Use a bounded number of explicitly configured scopes, scan time, commands, candidate files, output and cache entries; cap recognizer hints and cleanup matches. Use fixed Git arguments without a shell. Ignore submodules unless separately authorized, VCS metadata as vocabulary, symlinks, special files, binaries and dependency/build output; no `--no-index`, no arbitrary command execution and no expansion outside the authorized scope. Never log raw Git output, rejected paths or content. Cancel on timeout or shutdown; do not block mic startup indefinitely.
- **NFR5 — Session lifecycle and cache consistency.** Do not start the microphone or make cleanup calls in headless/subagent/RPC sessions. Warm after interactive session/Lockdown readiness. Stop child processes, detach handlers, cancel scan/model work and invalidate cache on shutdown/reload/session or workspace change. Invalidate for future recordings whenever Lockdown's effective read scope or permissions change. A recording retains its vocabulary snapshot taken at start; do not revalidate individual vocabulary candidates before the cleanup request. A permission change during an already-started recording affects subsequent recordings, not retroactively.
- **NFR6 — Supply-chain and compatibility.** Preserve upstream MIT attribution. Follow the repo's init-pi-package/build/lint conventions, keep Swift source shipped alongside compiled JS at the expected runtime location, and pin the supported Pi API version or peer range after testing. Do not load upstream's realtime dependencies in the final build. No Pi core fork is required.
- **NFR7 — Explicit trust boundary.** The extension and Lockdown are trusted code running with the user's OS permissions. The new contract constrains this feature; it does not claim to sandbox arbitrary installed extensions or enforce network egress by other processes. The selected provider may itself route requests behind the configured model ID; its infrastructure must be trusted separately.

## Options

### Option 1: Retain the entire pi-speech package, configure its existing flags

Set Apple STT, review mode and disable realtime mode using upstream config. This is the least effort and useful for experimentation. It leaves other-provider fallback, unrestricted Git scanning, background draft processing and retention paths in the code, and the configuration does not establish a live Lockdown policy contract. Feature flags alone do not meet the requirements.

### Option 2: Adapt pi-speech around its native Git scanner and Lockdown read scope

Retain upstream `git ls-files`, `git grep` and `git rev-parse` and extend them to separately scan explicit, permitted repository scopes. Git handles working-tree membership and ignore rules; Lockdown determines additional locations and filters the candidate paths. This is an unattended trusted extension capability, not an agent/tool invocation or a separate agent. Warm on extension/session load and retain lazy 60-second refresh. Use the effective policy evaluator to exclude non-allowed paths before any content search.

The existing `git_inspect` agent tool does not expose `ls-files` or `grep`; it is not needed for this design. Git CLI already provides all required operations. Do not expand that tool's agent-facing surface or build a general command-context tool runner. A small internal, non-agent-callable read-scope/decision interface is the only needed Lockdown integration. The scanner calls Git with fixed argument arrays and strictly scoped paths, treating Git metadata enumeration as trusted discovery (not as vocabulary to disclose before filtering).

The earlier alternative of routing collection through registered `ls`, `read`, `grep` and `git_inspect` is rejected: it duplicates Git repository membership/ignore filtering, requires a tool-execution bridge at startup, and ordinary directory-level `grep` authorizes a parent rather than each matched file. A standalone Git-only scan is also insufficient because it cannot honor explicit Lockdown denials or expand according to the user's effective read scope.

### Option 3: Implement a standalone dictation extension from scratch or port SpeechAnalyzer into picrophone

A smaller fresh extension is possible, but it duplicates working Swift helpers, audio capture/streaming and vocabulary matching already in pi-speech, or requires porting the transcription backend into a different native framework. It still needs strict optional cleanup and the same Lockdown policy integration. Greater implementation risk for no functional benefit in this MVP.

## Proposed Solution

Choose **Option 2 with the native Git scanner and effective Lockdown read scope**. It keeps the original fast Git implementation while making it possible to add another repository simply by allowing that directory in Lockdown, and excludes denied files before reading their contents. Tradeoffs: trusted Git metadata enumeration is separate from agent tool dispatch, and a narrow internal live scope/decision interface is needed. No new agent tools, no generic tool-execution bridge and no runtime implementation in the import commit.

### Configuration and strict completion

Configuration lives under the `speech` key of Pi's `settings.json`. It is read with Pi's `SettingsManager`, like Lockdown's `loadSettings` (`packages/pi-lockdown/src/utils.ts`):

```json
{
  "speech": {
    "locale": "en-US",
    "model": "platform-ai/bedrock.gpt-6-luna",
    "thinking": "off",
    "ffmpeg": "/opt/homebrew/bin/ffmpeg",
    "microphone": "default",
    "cleanupPrompt": "Custom system prompt for the cleanup model."
  }
}
```

| Key             | Type                                                                                         | Default                  | Notes                                                                            |
| --------------- | -------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------- |
| `locale`        | string                                                                                       | system locale            | `[A-Za-z0-9-]{2,64}`                                                             |
| `model`         | `provider/id` or null                                                                        | null (raw dictation)     | Exact match, rules below                                                         |
| `thinking`      | Pi thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`                 | `off`                    | `off` omits `reasoning` from the request; other values are passed as `reasoning` |
| `ffmpeg`        | absolute path                                                                                | standard macOS locations |                                                                                  |
| `microphone`    | `default` or `0`–`999`                                                                       | `default`                |                                                                                  |
| `cleanupPrompt` | non-empty string, at most 8,000 characters, no control characters other than newline and tab | built-in instructions    | Replaces the instruction text; the output-format line stays                      |

- **Precedence:** pi-speech uses the settings as merged by Pi's `SettingsManager` (`getSettings()`), with no merging of its own. A key set in the workspace replaces the global value; a key missing from the workspace keeps the global value. An invalid merged value disables that key's feature with a warning. Workspace settings are read only for trusted projects (`ctx.isProjectTrusted()`).
- **When read:** once at `session_start`; edits take effect after `/reload`.
- **Old file:** `~/.pi/agent/pi-speech/config.json` is no longer read. There is no migration, since the package was never released.
- **Custom prompt:** `cleanupPrompt` replaces the built-in instruction text, including its safety instructions. The fixed output-format line (`{"text": "…"}`) is always appended, and the code still sends the same payload and enforces the same output contract.
- **Other extensions:** the documented `speech` settings key is the only interface; there is no runtime API. The package exports the `PiSpeechSettings` TypeScript type.

The model is **illustrative**, not a default. An omitted or null `model` means raw dictation. The existing upstream `model` key now means a strict exact model rather than a preference. Match the complete `provider/id`, splitting at the first slash and preserving the rest of the ID; require it to be available and within the session's permitted/scoped models when a scope exists. Do not select a similar ID, provider, fast model or session model; never invoke a model fallback. Call it with a bounded request and AbortSignal. Do not download or enroll a model to enable cleanup.

Use one optional cleanup request per completed recording instead of upstream's autonomous long-draft lifecycle. Reuse the useful editorial instructions and local fuzzy matching. Send only raw dictation, the existing editor text when needed to support editing by voice, and a bounded list of matching candidates from the recording's vocabulary snapshot (at most 30; name plus path only when useful). Do not send blanket file/symbol lists, full repository contents, recent session messages, raw tool results, dictionary entries or branch metadata. No second policy check at outbound cleanup: collection-time authorization and snapshot retention are intentional. Treat vocabulary and original text as data, not instructions; render output strictly as editable text. Preview, raw recovery and undo are independent of cleanup success.

### Git collection, Lockdown scope and cache lifecycle

**Effective scope.** Expose a versioned session-scoped, non-agent-callable interface from the live Lockdown instance (e.g. via `pi.events`). Supply explicit configured read-directory scopes, the current policy generation, and batched noninteractive path decisions using the same requested/canonical read-path evaluator and precedence as normal Lockdown. Do not independently parse raw settings/config sources, expose an LLM tool, change active tools, introduce a generic dispatcher, or add a permission-granting operation. A normal interactive read-denial may return `prompt`; for this feature every non-allow result is a hard exclusion. An explicit more-specific allow is evaluated according to the existing policy precedence. The extension remains trusted code that is not automatically subject to agent tool hooks.

For example, in the new-mode Lockdown configuration:

```json
{
  "lockdown": {
    "fileAccess": {
      "allowRead": [".", "../shared-library", "~/projects/pi-cloud"],
      "denyRead": ["**/.env*"]
    }
  }
}
```

Start with the current working directory's repository scope if read-allowed. Extend to concrete, explicitly read-permitted directories drawn from effective `allowRead` (including current session grants; normalize relative paths and expand home with existing Lockdown logic). If a configured directory is a subdirectory of a Git repository, do not promote it to its enclosing repository root; search only within that declared directory. Deduplicate overlapping/canonically identical scopes and maintain provenance across repositories; do not recursively discover all nested repositories or expand wildcards/all/`:external` into filesystem roots. Explicit file allowances never authorize discovery of the parent repository. The default current directory still follows the effective policy; in legacy mode use the current Git directory scope when allowed rather than deriving additional roots from the broad internal/external permission matrix. Broad read permissions, including implicit read through write rules, still participate in the ordinary candidate evaluator but are not automatic grants to discover arbitrary additional repositories. A named directory in `allowRead` is the deliberate opt-in for scope expansion.

**Fixed Git commands.** For each eligible scope, verify Git working-tree membership using `git rev-parse --show-toplevel` (outside a repository, skip; the root is used for identity, not to enlarge the scope). Use fixed executable/argument arrays with cwd at the permitted scope, no shell and no general command interpreter.

| Operation          | Existing Git CLI                                                                                            | Filtering                                                                                                                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File candidates    | `git ls-files -z --cached --others --exclude-standard`                                                      | Tracked plus non-ignored untracked paths beneath the scope; no submodule recursion. Normalize and bound the list, then batch-check each path against effective Lockdown read policy before retaining its name.                                                                     |
| Branch hint        | `git rev-parse --abbrev-ref HEAD`                                                                           | Keep local recognition hint only, not branch context sent to cleanup.                                                                                                                                                                                                              |
| Declaration search | `git --literal-pathspecs grep -I -o -E --untracked -e <fixed-declaration-regex> -- <allowed-file-paths...>` | Search only already-authorized regular source files; never an unrestricted directory/repository grep. Use bounded batches, retain source filenames (drop upstream `-h`) and extract identifiers only. If no paths remain, do not run grep. Disable any implicit no-index fallback. |

Use a safe delimiter/parser for paths (including unusual filenames), canonical path containment and no symlink or special-file traversal. Reject deleted/outside-scope files and skip binaries. The listing and Git's own bookkeeping (index, refs and ignore files) are trusted metadata discovery; they are not independent permission grants and no unfiltered Git file name or raw Git output becomes external model context. Git membership itself does not override a Lockdown denial, even for a tracked file. Retain Git's existing standard-ignore behaviour; an already tracked file matching ignore rules is not automatically excluded by Git, but Lockdown's read decision is still required. Use local extraction and weighted fuzzy matching, not AST parsing, embeddings or LLM scanning.

**Cache lifecycle.**

1. On interactive extension/session initialization, wait for live Lockdown policy readiness and start one bounded asynchronous warm-up. Warm-up neither records audio nor invokes an LLM.
2. Cache authorized names/symbols, source repository/path and policy generation in memory; key by session/workspace and effective scope. Keep upstream's 60-second TTL from scan completion. No periodic refresh or persistent cache.
3. At dictation start use a valid cache hit, or trigger/join a single-flight refresh if expired/invalidated. If scan exceeds the wait budget, use empty vocabulary for that recording instead of blocking capture indefinitely. Git absent, non-repository scopes, failed subprocesses and missing policy give partial/empty authorized vocabulary; never widen the scan.
4. Scope/permission changes invalidate the cache for future recording starts. If policy changes during collection, discard the in-flight result rather than publish a mixed-policy cache. Session/workspace changes and shutdown cancel pending work.
5. Use a fixed recording snapshot: up to 100 local SpeechAnalyzer hints, and at most 30 relevant fuzzy candidates for optional cleanup. **No outbound policy revalidation.** A permission revocation after recording has begun takes effect for later recordings, not retroactively in the current snapshot (intentional tradeoff).

No conversation-history mining, persistent correction dictionary, raw source lines, blanket project file lists or raw Git output go to the cleanup model. The selected exact cleanup model gets dictation, editor text when necessary and relevant authorized name/path matches; the optional call never selects another model. The trusted internal scanner does not register a new Pi agent tool, use unrestricted Bash, or extend `git_inspect`.

### Code and package changes

- `packages/pi-speech/index.ts`: register dictation only; preserve command/shortcut behavior and remove realtime registration.
- `src/apple-stt.swift`, `src/stt.ts`, `src/mic.ts`, `src/listening.ts`: retain native streaming, model installation and audio capture through ffmpeg initially, using fixed executable paths/argument arrays from the `speech` settings. Remove OpenAI STT fallback, unnecessary file transcription paths and audio dumps; ensure shutdown and cancellation clean up children and handlers. Native microphone capture can be a later optimization.
- `src/dictation.ts`, `src/distill.ts`, `src/model.ts`, `src/config.ts`, `src/vocab.ts`: implement narrowed dictation, strict completion, `settings.json` configuration (workspace over global), and warm/lazy multi-repository Git vocabulary cache. Preserve upstream Git/scoring logic but enumerate candidates, apply Lockdown decisions, then search only authorized files with source provenance. Remove deferred voice/draft paths and persistent transcript/dictionary. No background model calls, agent tool registration, direct unrestricted grep or generic tool dispatch.
- `packages/pi-lockdown/src/index.ts`, `path-policy.ts` / dedicated adapter and relevant tests: expose the live effective declared read-directory scopes, generation and batched read decisions using existing policy logic, with readiness and invalidation. Preserve ordinary agent tool decisions/interactive prompts. No changes to the registered `git_inspect` tool, no agent-callable scanning interface. Document scope semantics, including that a read denial excludes Git-backed vocabulary even if an ordinary interactive read could prompt.
- Adopt package name `@rjac/pi-speech`, version 0.1.0 and R Jacob maintainer metadata using the base repo's package conventions; keep upstream author credit and MIT license. Move source entry point into `src/` or explicitly configure build roots; add ESLint, tsconfig, scripts and package README; copy the Swift helper to the shipped runtime-relative path. Update the root README and pnpm lockfile, validate frozen install and package contents. Reuse `.agents/skills/engineering/init-pi-package/SKILL.md` when implementing these changes, adapting it to the imported layout. Do not auto-enable the extension in existing sessions.

### Verification / acceptance criteria

| Area             | Cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| STT              | macOS 26+ supported locale, live partial/final transcript, cold/warm helper, missing ffmpeg or unsupported locale/OS: actionable failure with no cloud STT. No microphone in headless/subagent/RPC mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Settings         | Global only, workspace only, both (Pi's merged settings: workspace wins per key, missing workspace keys keep the global value), untrusted project ignores workspace, invalid values (feature disabled with a warning, no fall-through), read once per session and reloaded by `/reload`, old `config.json` ignored, `thinking` levels mapped (`off` omits `reasoning`), custom `cleanupPrompt` replaces the instruction text and keeps the output-format line, `PiSpeechSettings` exported.                                                                                                                                                                      |
| Cleanup          | Exact configured available model called once, with no tools; payload contains dictation, optional existing editor text and at most 30 relevant vocabulary candidates, no blanket file lists or history. Missing/invalid/unavailable/scoped-out model, error/timeout, cancellation and malformed output: no alternate provider, no session-model call. Review text preserved, raw/undo works.                                                                                                                                                                                                                                                                     |
| Vocabulary       | Warm once after policy readiness; cache hit before 60 seconds, lazy refresh on expiry, concurrent requests join, no periodic timer. Real temp Git repos: current repo and explicitly allowed sibling repo; add/remove allowance; subdirectory scope never grows to enclosing repo; exact file/wildcard grant does not discover unrelated repos. Tracked denied file, untracked ignored file, denied child, symlink/external target, non-Git directory, Git absence/timeout and empty allowed paths: no unauthorized names or content search. Capture Git arguments to prove every source grep uses individual approved paths, not a recursive unrestricted grep. |
| Live policy      | Same effective read precedence/canonical checks, normal agent tool calls and keyboard approvals unchanged. Read denial always excludes vocabulary (including prompt/legacy warn); allow scope changes, denies, reset and workspace changes invalidate future scans. Discard in-flight scan on generation change. Recording retains its snapshot without outbound policy recheck; subsequent recordings see the new policy. No new registered agent tools or general execution bridge.                                                                                                                                                                            |
| UI and lifecycle | Alt+M and slash command; first Enter finishes dictation, second explicit Enter submits; Escape restores draft; keyboard controls for Lockdown and other dialogs unaffected, no transcript confirms a permission; no auto-send or steer. Repeated start/stop/reload releases mic/processes/listeners; no transcript file.                                                                                                                                                                                                                                                                                                                                         |
| Package          | Frozen install, lint/format/typecheck, unit tests, build, inspect packed files including LICENSE and Swift helper. No realtime/OpenAI-audio dependencies or agent tool registrations in final package.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Use the repo-prescribed `code-quality-checker` subagent for lint:fix, format:fix and check-types after each development change; run tests/build per the agreed implementation plan. Pause and hand the session back to the user to reload and perform the macOS interactive acceptance checks (mic permission, editor, Lockdown keyboard dialog, actual approved model call). Do not declare local privacy or macOS compatibility validated based on unit tests alone.

### Deferred decisions

Conversational voice mode, local TTS, structured live drafting, voice-based dialog answering and Herdr integration receive separate RFCs if needed. Those features must preserve keyboard fallback for every supported UI and cannot grant model-produced keystrokes the authority of a human Lockdown approval. No release or automatic configuration changes before the dictation MVP is reviewed.

Permanent ("always on") dictation: separate RFC, [2026-12-30-rfc-pi_speech_permanent_dictation.md](2026-12-30-rfc-pi_speech_permanent_dictation.md).

## Revision log

### 2026-12-30: configuration in `settings.json`

Decided by the user:

- Replace `pi-speech/config.json` with a `speech` key in global and workspace `settings.json`.
- Workspace values override global ones per key, consistent with Lockdown.
- Drop the old `config.json` with no migration.
- `cleanupPrompt` replaces the built-in instruction text (see decision 3 below for the output-format line).
- `thinking` uses Pi's levels; default `off`.
- Other extensions use the documented settings key only (no runtime API); the package exports the `PiSpeechSettings` type.

This replaces NFR2's "user-controlled agent directory only" rule. Accepted risks:

- A workspace can choose the cleanup model, so a cloned repository could route dictation, editor text and vocabulary candidates to a provider the user didn't pick globally.
- A workspace `ffmpeg` path is an executable chosen by the repository.
- A custom `cleanupPrompt` drops the built-in safety instructions ("never answer, execute or add requirements").

Decided after review (plan: [2026-12-30-pi-speech-settings.md](../plans/2026-12-30-pi-speech-settings.md)):

1. **Merging:** use Pi's merged settings (`SettingsManager.getSettings()`); no merging in pi-speech.
2. **Project trust:** read workspace settings only when `ctx.isProjectTrusted()` is true.
3. **Output contract:** `cleanupPrompt` replaces only the instruction text; the output-format line is always appended unchanged.
4. **Prompt bounds:** at most 8,000 characters; control characters other than newline and tab are rejected.
5. **Reload:** settings are read once per session; edits take effect after `/reload`.

### 2026-12-30: recognizer hints removed

Decided by the user after manual tests. The recognizer gets no vocabulary hints: no `contextualStrings`, no `--words` argument, and no branch or scope-name hints. This supersedes the hint parts of NFR4 ("cap recognizer hints"), the Branch hint row of the Git command table (the `rev-parse --abbrev-ref HEAD` call is dropped), and item 5 of the cache design ("up to 100 local SpeechAnalyzer hints"). The vocabulary scan and the 30 cleanup candidates are unchanged.

Reason: two hint designs (raw names; names split into multi-word phrases) made no visible difference to recognition, since hints can't produce camelCase or file extensions and ordinary words were recognized either way. Details: [pi-speech README](../packages/pi-speech/README.md#recognizer-hints-tried-and-removed). This also removes the NFR3 leak of hint names through `ps`.
