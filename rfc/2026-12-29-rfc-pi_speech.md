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
- Warm repository vocabulary on extension/session load, then lazily refresh the cache using the session's existing read-only tools and only their authorized outputs.
- Preserve the normal Pi editor, keyboard workflows, and permission dialogs. Do not change active tools or add agent-callable capabilities.
- Defer conversational voice mode, realtime speech, TTS and remote session control to a separate design.

## Requirements

### Functional requirements

- **FR1 — Local STT.** Reuse the upstream Swift helper and Apple SpeechTranscriber. Stream audio and volatile/final transcript updates locally. Unsupported OS, locale or unavailable assets produce actionable errors; never switch to cloud STT. First-use native compilation and Apple model asset downloads are permitted and documented.
- **FR2 — User-controlled input.** Start/finish dictation using `Alt+M` or `/dictate`; Enter while recording ends recording, and Escape cancels and restores the pre-recording editor state. The final transcript is inserted into the editor for review. A separate ordinary Enter submits it. No auto-send, auto-steer or execution from recognized speech. Preserve any existing editor text; an idle session is required to start a recording.
- **FR3 — Strict optional cleanup.** If configured, call exactly the selected registered provider/model once for the completed utterance. The cleanup call is text-only, with no tools, subagents or additional credentials. Missing configuration disables cleanup. Unknown, unavailable, out-of-scope or unauthorized model, timeout, provider failure, empty/invalid output, or cancellation must never trigger another model, including the main session model. On a non-cancellation failure, use the raw transcript with the original editor text and an unobtrusive status; on cancellation, restore the original editor state. A user may recover the raw transcript in memory via `/dictate raw` or undo the insertion. No heuristic rewriting masquerading as raw fallback.
- **FR4 — Tool-backed vocabulary and warm cache.** After the extension loads and the session's tools and Lockdown policy are initialized, begin a bounded asynchronous vocabulary warm-up. Populate an in-memory cache using the existing `ls`, `grep`, `read` and `git_inspect` tools, not raw filesystem reads or direct Git subprocesses. Cache file paths and declaration identifiers with their source-path provenance; use only tools already available and allowed in the session. Reuse the cache for 60 seconds from completion of the scan; after expiration, refresh lazily on the next dictation. Do not run a polling timer or file watcher. Concurrent requests for the same cache join one in-flight scan.
- **FR5 — Respect normal Lockdown decisions.** A background warm-up or refresh must take the same active-tool and path/custom-tool authorization decisions as an ordinary call, in noninteractive mode: skip `prompt`/legacy `warn`, `block`, unavailable tools, denied paths, and missing/stale authorization without asking the user to approve a scan. Enumerate only permitted directories, filter entries before caching names, and search/read individual permitted files rather than recursively grepping an allowed parent. If Lockdown or the authorized tool runner is absent, dictation continues with an empty vocabulary. The user can grant permissions using the ordinary Lockdown keyboard UI for future scans.
- **FR6 — UI interoperability.** Normal Pi and extension UI, including Lockdown's `select`, `confirm`, `input` and custom permissions editor, remains keyboard-operable. Speech UI must be cancellable via keyboard and not intercept unrelated dialog keystrokes. Do not patch or resolve Lockdown dialogs from transcripts or models. Future voice-dialog support must retain the original keyboard route, scope the active prompt, and be designed separately.
- **FR7 — No new agent tools.** No new `registerTool`, no `setActiveTools`, no Bash enablement or custom-tool permission changes. No secondary model with tool definitions; no Herdr or pi-mobile bridge in this release.
- **FR8 — Visible state.** Show idle/listening/finishing/cancelled or failed state, partial transcript, selected locale, cleanup availability, and whether vocabulary was restricted or skipped. Never display excluded filenames or content in status messages.

### Non-functional requirements

- **NFR1 — Fail closed.** The microphone, optional model call and permitted file scan are separate capabilities. A failure in one must not escalate another capability. No audio, repository material or transcript goes to another provider because of a fallback.
- **NFR2 — Trusted configuration.** Model identity and security-sensitive settings come from the user-controlled Pi agent directory only (not a project-local config, migration from pi-mobile, environment override, model suggestion, or agent-callable setter). Validate shape; on invalid config, disable the affected feature with a warning. A project may reduce the accessible vocabulary through Lockdown; it cannot override the chosen cleanup model.
- **NFR3 — Minimize data.** Do not persist raw audio, transcripts, drafts or learned vocabulary by default. Retain only transient editor/recording state and the most recent raw utterance in memory; clear on session teardown. Ordinary Pi session retention after the user submits is unchanged. Apple model assets and cached native helper are not transcript storage.
- **NFR4 — Bounded work.** Give warm-up/refresh a fixed time, file, tool-call and output-byte budget and cap hints/candidate names. Exclude VCS metadata, symlinks, special files, binaries and dependency/build output. Use bounded output of existing tools, not alternate filesystem access paths; cancellation stops the scan. Never log raw tool output or rejected paths. Start microphone without waiting indefinitely for a warm-up or refresh.
- **NFR5 — Session lifecycle and cache consistency.** Do not start the microphone or make cleanup calls in headless/subagent/RPC sessions. Warm only after the interactive session is initialized and authorized tools are ready. Stop child processes, detach handlers, cancel scan/model work and invalidate cache on shutdown/reload/session or workspace change. Invalidate the cache for future recordings when active tools or Lockdown permissions change. Each recording uses its vocabulary snapshot taken at start; do not revalidate individual vocabulary candidates before the cleanup request. This is an intentional snapshot consistency model: permission changes during a recording take effect for subsequent recordings, not retroactively.
- **NFR6 — Supply-chain and compatibility.** Preserve upstream MIT attribution. Follow the repo's init-pi-package/build/lint conventions, keep Swift source shipped alongside compiled JS at the expected runtime location, and pin the supported Pi API version or peer range after testing. Do not load upstream's realtime dependencies in the final build. No Pi core fork is required.
- **NFR7 — Explicit trust boundary.** The extension and Lockdown are trusted code running with the user's OS permissions. The new contract constrains this feature; it does not claim to sandbox arbitrary installed extensions or enforce network egress by other processes. The selected provider may itself route requests behind the configured model ID; its infrastructure must be trusted separately.

## Options

### Option 1: Retain the entire pi-speech package, configure its existing flags

Set Apple STT, review mode and disable realtime mode using upstream config. This is the least effort and useful for experimentation. It leaves other-provider fallback, unrestricted Git scanning, background draft processing and retention paths in the code, and the configuration does not establish a live Lockdown policy contract. Feature flags alone do not meet the requirements.

### Option 2: Adapt pi-speech around a tool-backed vocabulary cache

Keep Apple STT, streaming, editor integration and pure fuzzy name matching. Populate the cache using the session's existing read-only tools: `ls` for directory enumeration, `grep` and/or `read` for declarations in specifically authorized files, and optional `git_inspect` for bounded repository metadata. No second model or agent chooses tool calls. Warm on extension/session load; retain upstream's lazy 60-second refresh. This reuses the current tool implementations and permission policy rather than maintaining a second Git/file scanner.

There is a small integration gap: Pi's documented `ctx.executeTool()` executes nested tools through the real tool-call pipeline, but it is available in an `ExtensionToolContext` during a tool's execution, not in the ordinary `session_start`/command context. The speech scanner is not an agent tool. Verify the supported Pi API before implementation; if no general policy-checked dispatcher is available at startup, add a narrow, trusted, non-agent-callable bridge that uses Lockdown's existing tool authorization and the existing tool implementations. A raw `createReadTool(...).execute(...)` or `pi.exec` call alone is not a policy-checked tool call.

Lockdown currently evaluates the root path supplied to `grep`/`ls`, not every descendant, and treats `git_inspect` as a custom tool. The scanner must constrain calls to individual authorized targets and filter directory entries before caching. This does not require duplicating the user's path policy. If a tool or compatible dispatcher is unavailable, omit that source rather than bypassing Lockdown.

### Option 3: Implement a standalone dictation extension from scratch or port SpeechAnalyzer into picrophone

A smaller fresh extension is possible, but it duplicates working Swift helpers, audio capture/streaming and vocabulary matching already in pi-speech, or requires porting the transcription backend into a different native framework. It still needs strict optional cleanup and the same Lockdown policy integration. Greater implementation risk for no functional benefit in this MVP.

## Proposed Solution

Choose **Option 2 with a warm, tool-backed vocabulary cache**. It reuses the existing bounded tools and authorization decisions while avoiding startup latency on the first dictation where the warm-up has completed. Tradeoffs are a bounded startup scan and a small tool-dispatch integration if the supported Pi runtime lacks a command/event-context executor. We do not make a second policy engine, expose a scanner tool to the model, or claim the imported code is already hardened.

### Configuration and strict completion

Proposed trusted configuration, in the Pi agent directory under `pi-speech/config.json` (default: `~/.pi/agent/pi-speech/config.json`):

```json
{
  "locale": "en-US",
  "model": "platform-ai/bedrock.gpt-6-luna"
}
```

The model is **illustrative**, not a default. An omitted or null `model` means raw dictation. The existing upstream `model` key now means a strict exact model rather than a preference. Match the complete `provider/id`, splitting at the first slash and preserving the rest of the ID; require it to be available and within the session's permitted/scoped models when a scope exists. Do not select a similar ID, provider, fast model or session model; never invoke a model fallback. Call it with a bounded request and AbortSignal. Do not download or enroll a model to enable cleanup.

Use one optional cleanup request per completed recording instead of upstream's autonomous long-draft lifecycle. Reuse the useful editorial instructions and local fuzzy matching. Send only raw dictation, the existing editor text when needed to support editing by voice, and a bounded list of matching candidates from the recording's vocabulary snapshot (at most 30; name plus path only when useful). Do not send blanket file/symbol lists, full repository contents, recent session messages, raw tool results, dictionary entries or branch metadata. No second policy check at outbound cleanup: collection-time authorization and snapshot retention are intentional. Treat vocabulary and original text as data, not instructions; render output strictly as editable text. Preview, raw recovery and undo are independent of cleanup success.

### Vocabulary tool execution and cache lifecycle

**Tool execution.** Prefer a supported Pi executor that runs ordinary tool validation and Lockdown's `tool_call` authorization. The scanner selects calls deterministically and never gives an LLM a tool list. Verify the installed Pi version: [Calling Other Tools](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#calling-other-tools) documents `ctx.executeTool` for nested calls in a tool's execution context; it is not documented on the session-start context. Do not register a model-callable "scan" tool, submit an agent turn, or create a secondary agent just to access it.

If event/command-context execution is not supported, extract the existing Lockdown tool authorization into a common function shared by its normal `tool_call` handler and a private extension-to-extension tool-runner contract. The runner checks active-tool membership, validates parameters, uses the same live path/custom-tool decisions and invokes the existing bounded tool implementation (built-in factory or shared registered implementation, not independently written file/Git commands). Its background mode never shows approval dialogs; all non-allow outcomes become skips. If normal dispatch can be used, use it rather than this bridge. Preserve normal interactive authorization behavior and test equivalence; do not claim a direct factory invocation automatically fires Pi's events. The bridge is restricted to the named read-only scan operations, scoped to the current session/workspace, and never exposed to a model. No fallback to direct filesystem access, Bash, or arbitrary `pi.exec`.

**Collection mechanics.**

| Tool | Use | Permission boundary |
| --- | --- | --- |
| `ls` | Enumerate an allowed directory one level at a time | Check directory before listing; filter every returned path against the live read policy before caching or descending. Exclude denied paths even if a parent listing includes their names. |
| `grep` | Search a single allowed regular source file for declaration patterns | Never grep an entire directory under a coarse parent allowance; extract identifiers only and discard matched source lines. |
| `read` | Bounded text reads for allowed files where needed to identify declarations | Check the individual path and canonical target; skip binary, symlink, external and otherwise disallowed targets. Never cache raw contents. |
| `git_inspect` | Optional repository/branch metadata using an already-allowed read-only inspection | It is a custom-tool permission, not a per-file read check. Use the bounded `branch` command only if allowed; retain only the current branch name for local recognition hints. Do not use unrestricted diff/show/log/status output as context or a file inventory. The current tool has no `ls-files` command; no direct Git fallback. |

Separate name-only data from declaration identifiers; keep each entry's source path so denied descendants cannot enter the cached vocabulary at collection. If a needed tool is not active/allowed or has an error, omit its data and continue within the budget. Skip a directory if listing is unavailable; skip symbols when read/grep is unavailable. Retain the local upstream recognizer hint generation (at most 100 strings) and pure fuzzy matching. No conversation-history mining, persistent correction dictionary, raw source lines, or raw tool output is sent to the cleanup model.

**Cache lifecycle.**

1. On extension/session initialization, after Lockdown has loaded its settings and finalized active tools, start a single bounded asynchronous warm-up using the above calls. Arrange readiness explicitly (e.g. after session-start handlers run); do not rely on extension load order. Warm-up neither records audio nor invokes an LLM.
2. Cache the authorized vocabulary in memory keyed by session/workspace and policy generation, with a timestamp on scan completion. Keep the upstream 60-second TTL. Do not persist cache contents or refresh periodically.
3. On each dictation start, take a fresh cache hit or trigger/join one in-flight refresh if expired or invalidated. If the scan exceeds the wait budget, use empty vocabulary for that recording instead of blocking dictation indefinitely. Warm-up and refresh use identical authorization and data extraction.
4. Lockdown/tool permission changes invalidate the cache for future starts. If the policy changes during a scan, discard its result rather than publish a mixed-policy cache. Session/workspace changes and shutdown cancel or discard pending work.
5. The recording uses a fixed snapshot of the cache: pass at most 100 hints to the local recognizer, then derive only the relevant fuzzy matches for optional transcript cleanup. **No second policy validation before model dispatch.** Revocation during an already-started recording does not retroactively alter that recording's snapshot; new recordings use the invalidated/refreshed cache. The user has explicitly chosen this consistency tradeoff.

Upstream's new-mode read-deny may return `prompt`, not `block`; both are skipped for automatic collection. Ordinary tool calls and Lockdown approvals continue to use existing keyboard UI. The user can grant a session allowance before the next recording; a prior one-time approval for a different call is not a background scan grant.

### Code and package changes

- `packages/pi-speech/index.ts`: register dictation only; preserve command/shortcut behavior and remove realtime registration.
- `src/apple-stt.swift`, `src/stt.ts`, `src/mic.ts`, `src/listening.ts`: retain native streaming, model installation and audio capture through ffmpeg initially, using fixed executable paths/argument arrays from trusted configuration. Remove OpenAI STT fallback, unnecessary file transcription paths and audio dumps; ensure shutdown and cancellation clean up children and handlers. Native microphone capture can be a later optimization.
- `src/dictation.ts`, `src/distill.ts`, `src/model.ts`, `src/config.ts`, `src/vocab.ts`: implement the narrowed state machine, strict completion, validated global config and the warm/lazy tool-backed vocabulary cache. Retain useful pure matching functions. Remove unused long-draft/voice code and tests that only target deferred features after replacing coverage of shared parts; no realtime model, background model calls or persistent transcript/dictionary.
- `packages/pi-lockdown/src/index.ts`, `path-policy.ts` / a dedicated adapter, and relevant tests: only the minimal integration required to make existing tool authorization available for noninteractive scanning; if ordinary Pi dispatch is supported at startup, prefer it. Otherwise share the existing authorization implementation and reuse tool executors, preserving existing decisions and UI flows. Test both modes, active-tool membership, session grants and reset. Update README and permission-flow docs as necessary.
- Adopt package name `@rjac/pi-speech`, version 0.1.0 and R Jacob maintainer metadata using the base repo's package conventions; keep upstream author credit and MIT license. Move source entry point into `src/` or explicitly configure build roots; add ESLint, tsconfig, scripts and package README; copy the Swift helper to the shipped runtime-relative path. Update the root README and pnpm lockfile, validate frozen install and package contents. Reuse `.agents/skills/engineering/init-pi-package/SKILL.md` when implementing these changes, adapting it to the imported layout. Do not auto-enable the extension in existing sessions.

### Verification / acceptance criteria

| Area | Cases |
| --- | --- |
| STT | macOS 26+ supported locale, live partial/final transcript, cold/warm helper, missing ffmpeg or unsupported locale/OS: actionable failure with no cloud STT. No microphone in headless/subagent/RPC mode. |
| Cleanup | Exact configured available model called once, with no tools; payload contains dictation, optional existing editor text and at most 30 relevant vocabulary candidates, no blanket file lists or history. Missing/invalid/unavailable/scoped-out model, error/timeout, cancellation and malformed output: no alternate provider, no session-model call. Review text preserved, raw/undo works. |
| Vocabulary | Warm once after session readiness without a model call; cache hit before 60 seconds, lazy refresh after expiry, joined concurrent warm/refresh, bounded wait and no periodic timer. Real temp repo with allowed source, denied child, unreadable directory, binary/symlink to protected/external data; allowed exception; no names or symbols from skipped paths; file-scoped grep, no unrestricted Git read. Missing/inactive/error tools and legacy warn/block skipped; absent policy/dispatcher gives empty vocabulary. |
| Live policy | Normal tool dispatch or shared authorization uses active session tool and read decisions; manual approvals unchanged. Session allow, deny/reset, tool and workspace changes invalidate future cache starts. Discard in-flight scan on generation change. Recording retains its snapshot without an outbound per-candidate policy recheck; verify that subsequent recordings see the new policy. |
| UI and lifecycle | Alt+M and slash command; first Enter finishes dictation, second explicit Enter submits; Escape restores draft; keyboard controls for Lockdown and other dialogs unaffected, no transcript confirms a permission; no auto-send or steer. Repeated start/stop/reload releases mic/processes/listeners; no transcript file. |
| Package | Frozen install, lint/format/typecheck, unit tests, build, inspect packed files including LICENSE and Swift helper. No realtime/OpenAI-audio dependencies or agent tool registrations in final package. |

Use the repo-prescribed `code-quality-checker` subagent for lint:fix, format:fix and check-types after each development change; run tests/build per the agreed implementation plan. Pause and hand the session back to the user to reload and perform the macOS interactive acceptance checks (mic permission, editor, Lockdown keyboard dialog, actual approved model call). Do not declare local privacy or macOS compatibility validated based on unit tests alone.

### Deferred decisions

Conversational voice mode, local TTS, structured live drafting, voice-based dialog answering and Herdr integration receive separate RFCs if needed. Those features must preserve keyboard fallback for every supported UI and cannot grant model-produced keystrokes the authority of a human Lockdown approval. No release or automatic configuration changes before the dictation MVP is reviewed.
