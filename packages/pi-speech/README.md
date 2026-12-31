# @rjac/pi-speech

A [Pi](https://pi.dev/) extension for on-device dictation on macOS. It uses Apple's speech recognizer, can tidy the transcript with an LLM you choose, and draws file and symbol names from your repository within [Lockdown](../pi-lockdown) read permissions.

## Installation

```bash
pi install npm:@rjac/pi-speech
pi install npm:@rjac/pi-lockdown # optional, required for repository vocabulary
```

Requirements:

- macOS 26+ with Apple speech support for your locale.
- Xcode command-line tools (`xcode-select --install`) and ffmpeg (`brew install ffmpeg`).
- For vocabulary: Git at `/usr/bin/git` and `@rjac/pi-lockdown` from the same release. A mismatched build shows `vocabulary: incompatible lockdown`.

On first use, the extension compiles a small Swift helper and may download Apple's speech assets. Grant your terminal microphone access if asked.

## Usage

| Command / key       | Description                                                       |
| ------------------- | ----------------------------------------------------------------- |
| `Alt+M`, `/dictate` | Start recording                                                   |
| `Enter`, `Alt+M`    | Finish and insert the text into the editor (it is not submitted)  |
| `Escape`            | Cancel and restore the editor                                     |
| `?`                 | Show or hide help in the recording window                         |
| `/dictate raw`      | Insert the last raw utterance, without cleanup                    |
| `/dictate undo`     | Restore the editor text from before recording                     |
| `/dictate status`   | Show locale, vocabulary, cleanup model, thinking level and prompt |

Dictation is off in headless, RPC and Lockdown subagent sessions. It adds no agent tools, voice approval or auto-submit.

## What It Does

1. **Records and transcribes on device.** ffmpeg captures the microphone, and a Swift helper transcribes the audio with Apple's SpeechAnalyzer API (macOS 26). Audio never leaves the machine.
2. **Cleans up the transcript (optional).** If `model` is set, one text-only request sends the raw dictation, the current editor text, and up to 30 matching file and symbol names. It sends no session history, file contents or tools. If the request fails, the raw text is inserted.
3. **Builds a vocabulary (with Lockdown).** In the background, Git lists the files in the project and in any directories in Lockdown's `fileAccess.allowRead`. Lockdown must explicitly allow each file before its name is kept.

## Configuration

Add a `speech` key to the global (`~/.pi/agent/settings.json`) or project (`.pi/settings.json`) settings. Project keys override global keys one by one, and are ignored unless Pi trusts the project. Run `/reload` after editing.

| Key             | Description                                                                                                    | Default             |
| --------------- | -------------------------------------------------------------------------------------------------------------- | ------------------- |
| `locale`        | Recognition locale                                                                                             | System locale       |
| `model`         | Exact registered `provider/id` for cleanup, or `null`                                                          | `null` (no cleanup) |
| `thinking`      | Cleanup reasoning: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`                                   | `off`               |
| `ffmpeg`        | Absolute path to ffmpeg                                                                                        | Standard locations  |
| `microphone`    | `default` or an AVFoundation input index                                                                       | `default`           |
| `cleanupPrompt` | Replaces the built-in cleanup instructions (up to 8,000 characters); the JSON output format is always appended | Built-in            |

```json
{
  "speech": {
    "locale": "en-US",
    "model": "platform-ai/bedrock.claude-haiku-5-5",
    "thinking": "off"
  }
}
```

An invalid value disables that feature (or resets it to the default) and shows one warning naming the key.

## Security

- **Cleanup model.** Only the configured `model` receives text. There is no fallback to the active model.
- **Trusted projects.** A trusted project's settings can pick the cleanup model and prompt, and the `ffmpeg` executable. Only trust projects you would let make those choices.

## Credits

Based on [pi-speech](https://github.com/jkeskikangas/pi-mobile/tree/938d53dd386b611e6a5920ac65c8ef30d8a9c447/packages/pi-speech) by [Jarno Keskikangas](https://github.com/jkeskikangas), from the [pi-mobile](https://github.com/jkeskikangas/pi-mobile) repository, used under the [MIT License](LICENSE).
