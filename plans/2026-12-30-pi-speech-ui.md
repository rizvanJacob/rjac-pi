# Pi Speech: dictation modal UI and review fixes

## Context

Manual testing of `@rjac/pi-speech` ([plans/2026-12-29-pi-speech.md](2026-12-29-pi-speech.md), review findings and requested change A) found the dictation modal too busy. The locale, vocabulary state and key hints are always visible, and "listening" appears twice: in the modal title and in the footer status. The user also wants the text already in the editor shown above the live transcript.

This plan covers the modal UI changes (steps 1–4) and the agreed review fixes (steps 5–13). Settings (C) are covered by the revised [base RFC](../rfc/2026-12-29-rfc-pi_speech.md) and get their own plan. Permanent mode (B) has its own [draft RFC](../rfc/2026-12-30-rfc-pi_speech_permanent_dictation.md).

## Approach

The modal is the only place the recording state is shown. It reads `Recording.state` directly; there is no separate indicator, recording flag or footer status.

**Default view:**

```
● Listening                                 ? help
<text already in the editor, dimmed, last 3 lines>
<live transcript, last 12 lines, or "Speak naturally.">
```

The top line is a `●` indicator, then the state word, then `? help` aligned right. The indicator's colour shows the state. The word and `? help` are always `muted`.

| `Recording.state` | Word      | Indicator colour |
| ----------------- | --------- | ---------------- |
| `preparing`       | Starting  | `warning`        |
| `listening`       | Listening | `error`          |
| `finishing`       | Finishing | `warning`        |

- **Footer status removed.** Drop every `ctx.ui.setStatus(STATUS, …)` call and the `STATUS` constant in `dictation.ts`.
- **Help panel.** `?` toggles a panel with the content that is always shown today: locale, vocabulary state, cleanup state (disabled / configured and available / unavailable) and the key hints. Mode is added once permanent mode exists. The panel starts hidden for every new recording; its toggle is local to that modal instance, not session state.
- **Editor text.** The text that was in the editor before recording (`before`) is shown dimmed above the live transcript, limited to its last 3 wrapped lines. It is cleaned of terminal sequences and control characters the same way as the transcript. Nothing is shown when the editor was empty.
- **Height.** The transcript keeps its last-12-lines limit.
- **Colours** come from the `theme` argument of the `ctx.ui.custom` factory (`theme.fg('warning' | 'error' | 'muted' | 'dim', …)`), never hardcoded ANSI.
- **Vocabulary wording** in the help panel stays as today ("restricted or unavailable" / "ready") until step 6 replaces it.

## Files to modify

- `packages/pi-speech/src/dictation.ts`: modal `render()` and `handleInput()` in `toggle`, `onUpdate`, the `toggle` preparing/finally status calls, `session_shutdown`.
- `packages/pi-speech/src/__tests__/dictation.test.ts`: modal render and key tests.
- `packages/pi-speech/README.md`: Dictation section (keys, `?` help); Vocabulary and Lockdown section (step 9).
- Review fixes: `packages/pi-speech/src/{vocab,dictation,stt}.ts`, `packages/pi-speech/package.json`, `pnpm-lock.yaml`, their tests.

## Reuse

- `Recording.state` (`dictation.ts`) as the only source of the state.
- `stripTerminalSequences`, `wrapTextWithAnsi`, `matchesKey` from `@earendil-works/pi-tui`, already imported.
- The existing control-character filter used for the transcript in `render()`.
- `Theme.fg` from the `ctx.ui.custom` factory's `theme` argument (currently ignored as `_theme`).
- `deps.complete(ctx, config.model)` for cleanup availability, as `/dictate status` already does.

## Steps

After **EACH STEP**, run code quality checks with the `code-quality-checker` subagent (lint:fix, format:fix, check-types) and the package tests, update this checklist, then stage the step's files (including this plan), review `git diff --cached`, propose a commit message and wait for approval before committing.

- [x] 1. **State line and footer.** Render the top line from `Recording.state`: `●` in the state's colour, the muted state word, and a muted `? help` aligned right (dropped first when the width is too narrow). Remove all footer `setStatus` calls and `STATUS`. Test: each state renders its word with the right indicator colour; word and `? help` are muted; no `setStatus` call during a recording.
- [x] 2. **Help panel.** Move locale, vocabulary, cleanup and key hints behind `?`. Hidden at the start of every recording; `?` toggles and re-renders. Compute cleanup availability once when the modal opens. Test: hidden by default, shown after `?`, hidden after a second `?`, hidden again in a new recording; Enter and Esc still work with the panel open.
- [x] 3. **Editor text above the transcript.** Show `before`, dimmed and cleaned, last 3 wrapped lines; nothing when empty. Test: multi-line `before` shows only its last 3 lines; control characters stripped; transcript still limited to 12 lines.
- [x] 4. **README.** Update the Dictation section for the new modal and the `?` help.
- [x] 5. **Vocabulary cache: warm at startup, refresh in the background.** Keep the warm-up at `session_start` and keep the 60-second TTL. A recording never waits for a scan: it always uses the current cache. If the cache has expired when a recording starts, a background rescan begins, and the new result is used from the next recording on. Remove the 500 ms wait and the empty-vocabulary fallback from `VocabularyCache.get()`. If the startup warm-up hasn't finished when the first recording starts, that recording uses an empty vocabulary without waiting. Lockdown policy changes still invalidate the cache and rescan in the background, and a scan that overlaps a policy change is still discarded. Test: no wait and no empty snapshot at recording start after warm-up; an expired cache returns the old entry and starts one rescan; a policy change triggers one rescan; the recording during a rescan keeps its snapshot.
- [x] 6. **Vocabulary status: `scanning`, `ready`, `none`.** Replaces the `restricted` flag. The rule, in order:
  1. A scan is in progress: `scanning`.
  2. The cache holds at least one file or symbol: `ready`.
  3. Otherwise: `none`. This covers a skipped scan (no Lockdown or Git), a failed scan, and a scan where the Lockdown policy left nothing.

  Shown in the help panel and `/dictate status`, both reading the live cache state (so the panel can go from `scanning` to `ready` while open). The recording's own vocabulary snapshot is unchanged. Test: each state, including Lockdown absent and a policy that allows no files.

- [x] 7. **Prepare the speech helper once per session.** Save the helper path after the first successful `prepareApple` (compile + `check`), keyed by locale, and reuse it for later recordings with the same locale. Clear it on `session_shutdown`; don't save a failed check. Test: the second recording does not call `prepare`.
- [x] 8. **Enter while starting is ignored; Esc always cancels.** `finish()` does nothing while `preparing`, and listening starts normally. Esc cancels in `preparing`, `listening` and `finishing`. Test: Enter in `preparing` keeps the recording, which then reaches `listening`; Esc cancels in each state.
- [x] 9. **README: accepted limits.** Two notes in the Vocabulary and Lockdown section:
  - **Lockdown impersonation.** The vocabulary policy events are plain strings on Pi's shared event bus. With Lockdown loaded, a second responder makes the reply ambiguous and the scan fails closed. Without Lockdown, any loaded extension could answer and allow every path. This is accepted, because loaded extensions are trusted code (RFC NFR7).
  - **Recognizer hints in `ps`.** While a recording runs, up to 100 hint names (scope folder names, branch words, top symbols and file names, all from Lockdown-allowed files) are passed to the native helper as a command-line argument. Other accounts on the same Mac can see them with `ps -axww`. No paths, file contents, audio or transcript are exposed.
- [x] 10. **Package hygiene.** In `packages/pi-speech/package.json`: remove the unused `typebox` peer dependency, and bump `vitest` from `^3.2.4` to `^5.0.5` to match `pi-platform-ai-provider`. Update the lockfile, then run the package tests (vitest 5 may need test or config changes).
- [x] 11. **Missing tests.** `/dictate raw`, `undo` and `status`; `session_shutdown` and `agent_start` during a recording (mic and child process released); Esc during cleanup restores the old editor text; ~~Lockdown legacy `warn` mode with the speech scanner, end to end~~ (deferred: Lockdown-side tests, to be done with later Lockdown changes).
- [x] 12. **Pi version (todo, user).** The user updates Pi and reruns the automated and manual checks, then decides the peer range (`^1.0.4` or raised). Record the result here. Result: Pi updated to 1.12.0; peer range stays `^1.0.4`. See [manual test results](2026-12-30-pi-speech-ui-manual-tests.md).
- [ ] 13. **Manual check.** Results: [plans/2026-12-30-pi-speech-ui-manual-tests.md](2026-12-30-pi-speech-ui-manual-tests.md). Hand over to the user to reload Pi on macOS and check:
  - the modal (steps 1–4);
  - vocabulary status, and that recordings start without waiting (steps 5–7);
  - Enter and Esc while starting (step 8);
  - **identifier recognition retest** (manual check 11), now with a warm cache. If names still fail, improving `recognizerHints` in `matching.ts` becomes a follow-up;
  - the remaining manual checks: repeated start/stop/reload, first-use permissions, sibling-repo scope, read-deny, bad or unavailable model, Lockdown dialog safety.

**Not doing now:** double-load guard (false positive, minor); "scratch that" prompt example; repeated settings warnings; better recognizer hints (until the step 13 retest); moving recognizer hints from the command line to stdin (documented instead, step 9); vitest bump for `pi-lockdown` (also on `^3.2.4`; separate package).

## Decisions

1. `? help` is shown muted on the right of the top line.
2. The help panel shows the vocabulary status from step 6 (`scanning` / `ready` / `none`). Until step 6 lands, it keeps today's wording.
3. Only the `●` indicator carries the state colour; the state word is muted.
4. The cache keeps its TTL, but expiry triggers a background refresh; recordings never wait for a scan.
5. Lockdown impersonation without Lockdown loaded is accepted and documented.
6. Hint names visible in `ps` are documented, not fixed.
7. pi-speech moves to vitest `^5.0.5`.

## Verification

- Unit tests (fake recorder, fake theme that tags colours): indicator colour and muted word per state, muted `? help`, no footer status, help toggle and reset per recording, `before` last 3 lines, transcript last 12 lines, Enter/Esc/Alt+M unchanged.
- Manual (macOS, user): the `●` is yellow while starting, red while listening and yellow while finishing, with the word and `? help` muted; footer shows no dictation status; `?` toggles help and it's hidden on the next recording; existing editor text appears dimmed above the transcript.
