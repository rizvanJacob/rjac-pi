# Permanent ("always on") dictation for Pi Speech

_Status: Draft — 2026-12-30. Placeholder. Open questions must be resolved before options are chosen._

## Problem Context

Today every turn needs `Alt+M` to start dictation, Enter to finish into the editor, then a second Enter to send. In a long voice-driven session, the user has to press `Alt+M` again every time the agent finishes.

Permanent mode starts dictation automatically whenever it becomes the user's turn. This changes the base RFC ([2026-12-29-rfc-pi_speech.md](2026-12-29-rfc-pi_speech.md)) in two ways:

- **FR2** says dictation starts only from `Alt+M` or `/dictate`. Permanent mode starts it without a key press.
- **Privacy.** The microphone opens without a fresh user action each turn, so the mic indicator and how to stop must be unambiguous.

## Goals

- Start dictation automatically when it is the user's turn, while permanent mode is on.
- Keep every existing guarantee: no auto-send, no auto-steer, no execution from recognised speech, and the transcript always goes to the editor for review.
- Never interfere with Lockdown or other dialogs, and never let speech answer one.

## Requirements

Draft. These are confirmed by the user so far:

### Functional requirements

- An on/off slash command; `/dictate status` shows the mode.
- When the mode is on and the agent is idle with nothing pending, dictation starts automatically.
- Finishing works as today: Enter puts the text in the editor for review, and a second Enter sends it.
- Existing editor text is kept, and the dictation is appended, as today.
- Dictation never starts while a permission dialog has focus, and speech never answers one.

### Non-functional requirements

- The base RFC's no-auto-send, no-auto-steer rule still applies.
- A visible indicator (the red dot from the modal UI work) whenever the mic is live.

## Open questions

1. **Command name:** `/dictate auto on|off`, `/dictate always`, `/dictate permanent`, or something else?
2. **Persistence:** session-only (safer default), or a `pi-speech` settings key (e.g. `"always": true`)? If it's a setting, can a workspace turn it on? Under the revised NFR2, workspace settings override global ones, so a repository could open your mic every turn.
3. **Pausing to type:** Esc cancels the recording, but the next turn would start it again. Should Esc (a) stop until the next turn, or (b) turn the mode off?
4. **Typing during an auto-started recording:** should a printable key cancel the recording and pass that key to the editor?
5. **Silence:** today a recording runs for at most 10 minutes. Should an auto-started recording that hears nothing stop sooner, e.g. after 2 minutes?
6. **Mic exposure:** is a mic left open the whole time the agent is idle acceptable? Should there be an idle limit after which the mode pauses itself?
7. **Trigger:** `agent_end` is not a final-idle signal (Pi may retry, compact or run queued messages). Use `agent_settled` instead? Also start when the mode is turned on, or at session start?
8. **Dialog detection:** Pi emits `ui_prompt_start` / `ui_prompt_end` around `select`, `confirm`, `input`, `editor` and `custom`. Is it enough to not start while a prompt span is open, and to start after it ends if the session is still idle? Should a dialog that opens during a recording cancel the recording?
9. **Failures:** if the mic or recogniser fails (no permission, assets missing), should the mode turn itself off, or retry on the next turn?
10. **Cleanup cost:** with a cleanup model configured, every turn makes a model call. Should permanent mode allow cleanup, or have its own on/off?
11. **Interaction with the existing shortcut:** while the mode is on, what does `Alt+M` do when no recording is active: start one, or toggle the mode?
12. **Headless and subagent sessions:** confirm the mode is never active outside interactive TUI sessions, same as today.

## Options

_To be written after the open questions are resolved._

## Proposed Solution

_To be written after the open questions are resolved._
