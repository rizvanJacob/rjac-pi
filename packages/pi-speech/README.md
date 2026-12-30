# @rjac/pi-speech

Native, on-device dictation for Pi on macOS 26+, with policy-filtered repository vocabulary and optional strict LLM transcript cleanup. Based on [pi-speech by Jarno Keskikangas](https://github.com/jkeskikangas/pi-mobile/tree/938d53dd386b611e6a5920ac65c8ef30d8a9c447/packages/pi-speech), MIT licensed.

## Requirements and setup

- macOS 26 or newer, Apple SpeechAnalyzer/SpeechTranscriber support for your locale, and Pi 1.0.4 (supported peer range ^1.0.4).
- Xcode command-line tools (`xcode-select --install`) and ffmpeg (`brew install ffmpeg`).
- For vocabulary, Git at `/usr/bin/git` and a compatible version of `@rjac/pi-lockdown`. Without Lockdown or Git, dictation works without that vocabulary.
- First use compiles the Swift helper under the Pi agent directory and may download Apple's local speech assets. Grant microphone access to your terminal if prompted.

From the feature branch, build both packages and load them explicitly (do not load two copies of Lockdown):

```sh
pnpm install --frozen-lockfile
pnpm --filter @rjac/pi-lockdown build
pnpm --filter @rjac/pi-speech build
pi -e ./packages/pi-lockdown/dist/index.js -e ./packages/pi-speech/dist/index.js
```

No npm release is needed for the above.

## Dictation

- `Alt+M` or `/dictate`: start recording in an idle interactive session.
- The recording modal's top line shows `●` and the state: Starting (yellow), Listening (red) or Finishing (yellow). Any text already in the editor is shown dimmed (last 3 lines) above the live transcript. Pi's footer shows no dictation status.
- `?` in the modal: show or hide help (locale, vocabulary, cleanup availability and key hints). Help starts hidden for each recording.
- Enter or Alt+M in the focused recording modal: finish. Review the inserted text before pressing Enter again to submit normally.
- Escape: cancel and restore the earlier editor content.
- `/dictate raw`: replace the editor with the pre-recording text plus the most recent raw utterance.
- `/dictate undo`: restore the pre-recording editor text.
- `/dictate status`: show locale, cleanup availability and vocabulary mode.

No dictation in headless, RPC or Lockdown subagent sessions. Normal Pi keyboard controls and Lockdown dialogs are unchanged. No voice approval, automatic submission, conversational voice mode, TTS, remote session control or agent tools.

## Trusted configuration

Create `~/.pi/agent/pi-speech/config.json` (relative to Pi's actual agent directory):

```json
{
  "locale": "en-US",
  "model": null,
  "ffmpeg": "/opt/homebrew/bin/ffmpeg",
  "microphone": "default"
}
```

All fields are optional. Omit locale to use the system locale, ffmpeg to try standard macOS locations, and microphone to use the default AVFoundation input; a numeric string selects a specific audio input. Omit or set model to null for entirely local raw dictation. To enable cleanup, set model to the exact registered provider/model ID, e.g. `platform-ai/bedrock.gpt-6-luna` (illustrative, not a default). It must be available and within the session's model scope. No project-local override, model discovery/fallback or use of the active model. Pi virtual routing models are not eligible.

With cleanup enabled, a single bounded text-only request sends raw dictation, existing editor text (if present) and up to 30 relevant authorized file/symbol matches. It does not send session history, whole source files or tools. Failure or unavailable model inserts raw text instead; cancellation restores the old editor. Selected provider infrastructure must be trusted separately.

## Vocabulary and Lockdown

After interactive session initialization, vocabulary warms asynchronously from live Lockdown policy. Git discovers tracked and non-ignored untracked files under the current directory and explicitly permitted directory scopes. For example, adding `../shared-library` to Lockdown's `fileAccess.allowRead` lets the scanner include that Git directory. A file allowance, wildcard, broad external grant or write-only rule does not discover another repository. Subdirectory scopes stay scoped; non-Git directories are skipped.

Every candidate must receive an explicit allow from the effective Lockdown read evaluator before its name is retained or contents searched. A denial, prompt, symlink, special file, binary or excluded dependency/build path is skipped. Git uses exact literal file operands for the text/declaration searches, without unrestricted grep. Branch hints stay local to recognition. No background permission prompts or new agent-callable tools.

The in-memory cache expires 60 seconds after scanning. A recording never waits for a scan: it uses the current cache, and an expired cache starts a background rescan whose result is used from the next recording on. A recording started before the first warm-up finishes uses an empty vocabulary. Scope changes invalidate the cache and rescan in the background; the current recording retains its initial snapshot. No periodic scan, transcript files, audio dumps or learned dictionary.

Lockdown is a trusted extension policy, not an OS sandbox. Apple model assets and the cached native helper are retained; audio stays in local processes. If cleanup is enabled, only its selected model receives the text payload. Ordinary Pi retention of explicitly submitted messages is unchanged.

Accepted limits:

- **Lockdown impersonation.** The vocabulary policy events are plain strings on Pi's shared event bus. With Lockdown loaded, a second responder makes the reply ambiguous and the scan fails closed. Without Lockdown, any loaded extension could answer and allow every path. This is accepted because loaded extensions are trusted code.
- **Recognizer hints in `ps`.** While a recording runs, up to 100 hint names (scope folder names, branch words, top symbols and file names, all from Lockdown-allowed files) are passed to the native helper as a command-line argument. Other accounts on the same Mac can see them with `ps -axww`. No paths, file contents, audio or transcript are exposed.
