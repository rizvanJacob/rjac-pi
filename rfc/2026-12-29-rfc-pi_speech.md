# Lockdown-compatible on-device dictation for Pi

_Status: Draft — 2026-12-29_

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
- Retain automatic repository vocabulary collection, but only from paths the active Lockdown read policy allows without a new prompt.
- Preserve the normal Pi editor, keyboard workflows, and permission dialogs. Do not change active tools or add agent-callable capabilities.
- Defer conversational voice mode, realtime speech, TTS and remote session control to a separate design.

## Requirements

### Functional requirements

- **FR1 — Local STT.** Reuse the upstream Swift helper and Apple SpeechTranscriber. Stream audio and volatile/final transcript updates locally. Unsupported OS, locale or unavailable assets produce actionable errors; never switch to cloud STT. First-use native compilation and Apple model asset downloads are permitted and documented.
- **FR2 — User-controlled input.** Start/finish dictation using `Alt+M` or `/dictate`; Enter while recording ends recording, and Escape cancels and restores the pre-recording editor state. The final transcript is inserted into the editor for review. A separate ordinary Enter submits it. No auto-send, auto-steer or execution from recognized speech. Preserve any existing editor text; an idle session is required to start a recording.
- **FR3 — Strict optional cleanup.** If configured, call exactly the selected registered provider/model once for the completed utterance. The cleanup call is text-only, with no tools, subagents or additional credentials. Missing configuration disables cleanup. Unknown, unavailable, out-of-scope or unauthorized model, timeout, provider failure, empty/invalid output, or cancellation must never trigger another model, including the main session model. On a non-cancellation failure, use the raw transcript with the original editor text and an unobtrusive status; on cancellation, restore the original editor state. A user may recover the raw transcript in memory via `/dictate raw` or undo the insertion. No heuristic rewriting masquerading as raw fallback.
- **FR4 — Automatic policy-aware vocabulary.** Vocabulary collection is enabled by default; only repository-relative file names and declaration identifiers derived from already-allowed regular text files may be collected. Directory enumeration and individual file reads must be allowed; a directory allowance does not supersede a more-specific deny on a child. Ask the live Lockdown instance for decisions; do not read or independently interpret its configuration as a substitute for current session state.
- **FR5 — Skip unauthorized or unavailable vocabulary.** Treat `prompt`/legacy `warn`, `block`, missing/stale policy responders, resolution failures, denied directories and non-regular files as skipped without a confirmation dialog. No repeated prompts during dictation. If the user wants more vocabulary, they may use the existing keyboard-driven Lockdown permissions UI before their next recording. Permit dictation with an empty vocabulary when Lockdown is absent or incompatible. No fallback to an unrestricted scan.
- **FR6 — UI interoperability.** Normal Pi and extension UI, including Lockdown's `select`, `confirm`, `input` and custom permissions editor, remains keyboard-operable. Speech UI must be cancellable via keyboard and not intercept unrelated dialog keystrokes. Do not patch or resolve Lockdown dialogs from transcripts or models. Future voice-dialog support must retain the original keyboard route, scope the active prompt, and be designed separately.
- **FR7 — No new agent tools.** No new `registerTool`, no `setActiveTools`, no Bash enablement or custom-tool permission changes. No secondary model with tool definitions; no Herdr or pi-mobile bridge in this release.
- **FR8 — Visible state.** Show idle/listening/finishing/cancelled or failed state, partial transcript, selected locale, cleanup availability, and whether vocabulary was restricted or skipped. Never display excluded filenames or content in status messages.

### Non-functional requirements

- **NFR1 — Fail closed.** The microphone, optional model call and permitted file scan are separate capabilities. A failure in one must not escalate another capability. No audio, repository material or transcript goes to another provider because of a fallback.
- **NFR2 — Trusted configuration.** Model identity and security-sensitive settings come from the user-controlled Pi agent directory only (not a project-local config, migration from pi-mobile, environment override, model suggestion, or agent-callable setter). Validate shape; on invalid config, disable the affected feature with a warning. A project may reduce the accessible vocabulary through Lockdown; it cannot override the chosen cleanup model.
- **NFR3 — Minimize data.** Do not persist raw audio, transcripts, drafts or learned vocabulary by default. Retain only transient editor/recording state and the most recent raw utterance in memory; clear on session teardown. Ordinary Pi session retention after the user submits is unchanged. Apple model assets and cached native helper are not transcript storage.
- **NFR4 — Bounded work.** Use a fixed time/file/byte budget for scanning, cap the number of names/identifiers sent to the transcriber and cleanup model, and support cancellation. Avoid reading symlinks, special files, binaries, dependency/build output and VCS metadata; use canonical paths and no-follow file opens where supported to avoid symlink substitution. Keep secret-bearing content out of logs and error/status displays.
- **NFR5 — Session lifecycle.** No microphone start or cleanup calls in headless/subagent/RPC sessions. Stop child processes, detach input handlers, discard in-flight model results and invalidate vocabulary on shutdown/reload/session or workspace change. Read-policy changes and reset take effect for subsequent scans; do not reuse a previously authorized vocabulary after policy revocation. Recheck the authorization before use if the scan spans a policy change.
- **NFR6 — Supply-chain and compatibility.** Preserve upstream MIT attribution. Follow the repo's init-pi-package/build/lint conventions, keep Swift source shipped alongside compiled JS at the expected runtime location, and pin the supported Pi API version or peer range after testing. Do not load upstream's realtime dependencies in the final build. No Pi core fork is required.
- **NFR7 — Explicit trust boundary.** The extension and Lockdown are trusted code running with the user's OS permissions. The new contract constrains this feature; it does not claim to sandbox arbitrary installed extensions or enforce network egress by other processes. The selected provider may itself route requests behind the configured model ID; its infrastructure must be trusted separately.

## Options

### Option 1: Retain the entire pi-speech package, configure its existing flags

Set Apple STT, review mode and disable realtime mode using upstream config. This is the least effort and useful for experimentation. It leaves other-provider fallback, unrestricted Git scanning, background draft processing and retention paths in the code, and the configuration does not establish a live Lockdown policy contract. Feature flags alone do not meet the requirements.

### Option 2: Adapt the imported package into a focused dictation extension, with a live Lockdown read-policy adapter

Keep the proven Apple STT, streaming and editor integration; narrow the entry point to dictation, replace model selection and repository enumeration, and remove or defer unrelated voice and draft surfaces. Introduce a small versioned, non-agent-callable policy interface through Pi's cross-extension event bus. Lockdown alone evaluates whether a path can be read without human intervention, using its current in-memory policy. Speech consumes only those decisions and has no mechanism to modify policy. This requires a small change in both packages, but preserves the behavior of existing Lockdown tool permissions.

Within this option there are two possible ways to obtain vocabulary:

- **Git-based enumeration and grep:** preserves upstream tracked/untracked selection, but Git reads metadata (often denied) and a repo-wide grep opens files before individual policy checks. It would need explicit metadata authorization and strictly per-file constrained commands. Do not use this path in v1.
- **Bounded policy-first filesystem walk:** check the current working directory and each directory before listing it, then each candidate file before opening or surfacing its path. Use existing name extraction/matching functions and a bounded declaration extractor over authorized source files; skip symlinks, VCS metadata, ignored/generated/dependency directories with a conservative baseline exclusion list. This loses perfect Git eligibility/branch hints, but implements the user's read-policy requirement without interpreting Git internals. The exact ignored-file behavior can be refined later; do not promise Git-ignore parity.

### Option 3: Implement a standalone dictation extension from scratch or port SpeechAnalyzer into picrophone

A smaller fresh extension is possible, but it duplicates working Swift helpers, audio capture/streaming and vocabulary matching already in pi-speech, or requires porting the transcription backend into a different native framework. It still needs strict optional cleanup and the same Lockdown policy integration. Greater implementation risk for no functional benefit in this MVP.

## Proposed Solution

Choose **Option 2 with policy-first filesystem traversal**. It preserves the most valuable upstream code while satisfying the model and permission constraints. We accept a narrow cross-package API and reduced workspace metadata in exchange for deterministic authorization and provider selection. We explicitly do not treat the imported code as safe until the adaptation is implemented and verified.

### Configuration and strict completion

Proposed trusted configuration, in the Pi agent directory under `pi-speech/config.json` (default: `~/.pi/agent/pi-speech/config.json`):

```json
{
  "locale": "en-US",
  "model": "platform-ai/bedrock.gpt-6-luna"
}
```

The model is **illustrative**, not a default. An omitted or null `model` means raw dictation. The existing upstream `model` key now means a strict exact model rather than a preference. Match the complete `provider/id`, splitting at the first slash and preserving the rest of the ID; require it to be available and within the session's permitted/scoped models when a scope exists. Do not select a similar ID, provider, fast model or session model; never invoke a model fallback. Call it with a bounded request and AbortSignal. Do not download or enroll a model to enable cleanup.

Use one optional cleanup request per completed recording instead of upstream's autonomous long-draft lifecycle. Reuse the useful editorial instructions and local fuzzy matching, but send only raw dictation, the existing editor text when needed to support editing by voice, and bounded, policy-filtered names/symbols. No full repository contents, recent session messages, raw tool results or inferred branch. Treat vocabulary and original text as data, not instructions; render output strictly as editable text. Preview, raw recovery and undo are independent of cleanup success.

### Live Lockdown read contract

- Extract a reusable, non-mutating read-decision function from `packages/pi-lockdown/src/index.ts` using the current `lockdownSettings` and the existing `evaluateFilePath` in `src/path-policy.ts`. Preserve legacy location/protection behavior, ordinary tool-call exceptions and manual prompt semantics. For background scanning, require canonical requested and target paths to remain within the workspace and pass authorization; apply the more restrictive result and default to skip. This may be stricter than legacy behavior by design.
- Expose the evaluation to other trusted extensions via a versioned, session-scoped `pi.events` request/reply contract (proposed names `rjac:lockdown:read-check:v1` and a correlated reply). Include request identity and requested path(s), return an allow/prompt/block decision and policy generation, never raw settings or contents. This is not a tool, and no event grants permission or answers dialogs. See the [Pi extension event bus example](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/event-bus.ts). Specify exact wire types and lifecycle during implementation; test actual delivery against the supported Pi version.
- Make readiness explicit; bind responses to the current session/workspace and unsubscribe on teardown/reload. Increment the generation when session grants change, permissions are edited, reset or a new session begins. Reject stale, absent, duplicate or ambiguous responders. Do not fall back to re-parsing settings on disk; a tool allowlist is not the live file policy. No authorized read results may outlive the policy generation. Ordinary Lockdown approvals continue through its existing UI.
- In speech, authorize a directory before listing it; authorize each child before examining contents or including the relative path in vocabulary; avoid following symlinks and verify the opened regular file's identity. No broad `git grep`, no raw Git metadata, no scan outside the workspace. Discard the batch or rebuild if policy changes before contextual hints are passed to STT or cleanup. If no compatible policy is available, return empty vocabulary promptly.
- The existing new-mode read-deny is a soft deny: evaluating a protected file may return `prompt` rather than `block`. For vocabulary, **both mean skip**. A manual `Allow for this session` for a matching path can make it eligible if the effective policy resolves to allow; `Allow once` for an unrelated tool call does not confer a vocabulary grant.

### Code and package changes

- `packages/pi-speech/index.ts`: register dictation only; preserve command/shortcut behavior and remove realtime registration.
- `src/apple-stt.swift`, `src/stt.ts`, `src/mic.ts`, `src/listening.ts`: retain native streaming, model installation and audio capture through ffmpeg initially, using fixed executable paths/argument arrays from trusted configuration. Remove OpenAI STT fallback, unnecessary file transcription paths and audio dumps; ensure shutdown and cancellation clean up children and handlers. Native microphone capture can be a later optimization.
- `src/dictation.ts`, `src/distill.ts`, `src/model.ts`, `src/config.ts`, `src/vocab.ts`: implement the narrowed state machine, strict completion, validated global config and new policy-first scan. Retain useful pure matching functions. Remove unused long-draft/voice code and tests that only target deferred features after replacing coverage of shared parts; no realtime model, background model calls or persistent transcript/dictionary.
- `packages/pi-lockdown/src/index.ts`, `path-policy.ts` / a dedicated adapter, and relevant tests: expose the live policy without changing existing tool decisions or UI flows. Test both modes, session grants and reset. Update its README and permission-flow docs.
- Adopt package name `@rjac/pi-speech`, version 0.1.0 and R Jacob maintainer metadata using the base repo's package conventions; keep upstream author credit and MIT license. Move source entry point into `src/` or explicitly configure build roots; add ESLint, tsconfig, scripts and package README; copy the Swift helper to the shipped runtime-relative path. Update the root README and pnpm lockfile, validate frozen install and package contents. Reuse `.agents/skills/engineering/init-pi-package/SKILL.md` when implementing these changes, adapting it to the imported layout. Do not auto-enable the extension in existing sessions.

### Verification / acceptance criteria

| Area | Cases |
| --- | --- |
| STT | macOS 26+ supported locale, live partial/final transcript, cold/warm helper, missing ffmpeg or unsupported locale/OS: actionable failure with no cloud STT. No microphone in headless/subagent/RPC mode. |
| Cleanup | Exact configured available model called once, with no tools. Missing/invalid/unavailable/scoped-out model, error/timeout, cancellation and malformed output: no alternate provider, no session-model call. Review text preserved, raw/undo works. |
| Vocabulary | Real temp repo with allowed source, denied file, unreadable directory, binary, symlink to protected/external source; explicit allowed exception; no names or symbols from skipped paths; no unrestricted Git read. Legacy warn/block skipped; absent policy responded to with empty vocabulary. |
| Live policy | Session allow, deny/reset and workspace reload take effect; stale responses/vocab rejected, including changes during scan/cleanup. Normal Lockdown tool-call behavior and prompt choices unchanged. |
| UI and lifecycle | Alt+M and slash command; first Enter finishes dictation, second explicit Enter submits; Escape restores draft; keyboard controls for Lockdown and other dialogs unaffected, no transcript confirms a permission; no auto-send or steer. Repeated start/stop/reload releases mic/processes/listeners; no transcript file. |
| Package | Frozen install, lint/format/typecheck, unit tests, build, inspect packed files including LICENSE and Swift helper. No realtime/OpenAI-audio dependencies or agent tool registrations in final package. |

Use the repo-prescribed `code-quality-checker` subagent for lint:fix, format:fix and check-types after each development change; run tests/build per the agreed implementation plan. Pause and hand the session back to the user to reload and perform the macOS interactive acceptance checks (mic permission, editor, Lockdown keyboard dialog, actual approved model call). Do not declare local privacy or macOS compatibility validated based on unit tests alone.

### Deferred decisions

Conversational voice mode, local TTS, structured live drafting, voice-based dialog answering and Herdr integration receive separate RFCs if needed. Those features must preserve keyboard fallback for every supported UI and cannot grant model-produced keystrokes the authority of a human Lockdown approval. No release or automatic configuration changes before the dictation MVP is reviewed.
