# Pi Speech: vocabulary scan performance

## Context

Deferred from the review of `@rjac/pi-speech` (gaps 4–5 in [2026-12-29-pi-speech.md](2026-12-29-pi-speech.md)). Independent of the UI plan. A vocabulary scan makes many Git and Lockdown calls:

- Files go to Lockdown in batches of 128, so a 5,000-file budget means up to 40 batches. The check stays per file, not per directory: Lockdown rules are globs that can deny single files anywhere inside an allowed folder (e.g. `**/.env*`), and every symlink's real target must be checked too (RFC FR5). Only the number of requests can drop (step 4), not the per-file decisions.
- Each batch runs two `git grep` calls: a binary check (`grep -l -e ^`), then the declaration search.
- Lockdown recomputes every folder scope (`vocabularyScopes()`, with `lstat`/`realpath` per `allowRead` entry) on every request, including path-only batches. This blocks the main thread. **Not changed here:** the Lockdown package stays as it is. Larger batches (step 4) halve the number of requests, and so the number of recomputations.
- An allowed subfolder inside the working directory is scanned again and uses the file budget twice.

Scans run in the background at session start, so the main cost is CPU and process count. Nobody has measured a real scan yet, so this plan measures first.

No RFC: nothing here changes the Lockdown contract, and only `packages/pi-speech` changes. Lockdown still approves every file before Git reads it (RFC FR5). Rejected: passing a whole folder to `git grep` (it would search denied files, such as `**/.env*`), and turning Lockdown deny rules into Git exclude patterns (a second reading of the policy, which FR5 forbids).

## Approach

Measure a warm-up scan on this repo, then apply only the changes the numbers justify. All of them are in pi-speech and keep per-file Lockdown approval and exact file operands for Git.

## Files to modify

- `packages/pi-speech/src/vocab.ts`: per-file budget dedupe, binary check, batch size, per-scan `lstat` cache.
- `packages/pi-speech/src/__tests__/vocab.test.ts`.

## Reuse

- `inside()` in `vocab.ts` for scope containment.
- Lockdown's `MAX_PATHS = 256` (`packages/pi-lockdown/src/vocabulary-policy.ts`) as the batch ceiling. Read only; not changed.
- The `GitRun` injection in `scanVocabulary` to count Git calls in tests.

## Steps

After **EACH STEP**, run code quality checks with the `code-quality-checker` subagent (lint:fix, format:fix, check-types) and the package tests, update this checklist, then stage the step's files (including this plan), review `git diff --cached`, propose a commit message and wait for approval before committing.

- [x] 1. **Measure.** Time a warm-up scan and count Git and Lockdown calls on this repo (`rjac-pi-packages`, the only baseline). Use a temporary local script; don't commit it. The script drives `scanVocabulary` with a counting `GitRun` and the real Lockdown responder (`registerVocabularyPolicy` on a local event bus with loaded settings), so Lockdown's cost is included. Also record:
  - whether the 8 s scan timeout (`SCAN_TIMEOUT`) or the 4 s Git call timeout is hit: either one ends the scan with no vocabulary;
  - the longest synchronous block per batch: time spent in `policy.check()` (Lockdown's reply) plus pi-speech's approval loop (`regularSource`).

  Record the results here. If the warm-up takes under 2 s and no timeout is hit, skip steps 3–4; otherwise decide which of them to do. If the longest block is over 16 ms (one screen frame), do step 5.

  **Results** (3 runs, this repo, real Lockdown responder with project settings; one scope: the repo root):

  | Metric                                          | Value                                                                  |
  | ----------------------------------------------- | ---------------------------------------------------------------------- |
  | Warm-up scan                                    | 201–212 ms (Git 174–181 ms of it)                                      |
  | Files / symbols                                 | 361 / 998                                                              |
  | Git calls                                       | 8: 3 `rev-parse`/`ls-files`, 3 binary-check greps, 2 declaration greps |
  | Lockdown requests                               | 4: 1 scope check + 3 batches (128, 128, 105 paths)                     |
  | Lockdown time                                   | 13–18 ms total, 4.9–7.2 ms longest reply                               |
  | Longest sync block (Lockdown + `regularSource`) | 8.6–11.5 ms                                                            |
  | 8 s scan / 4 s Git timeout hit                  | No / no                                                                |

  **Decision:** under 2 s with no timeout, so steps 3–4 are skipped. Longest block under 16 ms, so step 5 is skipped.

- [x] 2. **Count the file budget once per file.** Keep scanning every scope. In `scanVocabulary`, drop files already listed by an earlier scope (by absolute path) before taking them from the budget. The duplicate `git ls-files` call stays, but no Lockdown check, grep or budget is spent twice. Test: `allowRead` with a subfolder of `cwd` checks and counts each file once; a non-Git outer folder still scans its inner repo; a nested repo inside another repo is still scanned. (Correctness fix, done regardless of step 1.)
- [x] 3. _Skipped (step 1: under 2 s, no timeout)._ **Drop the binary-check grep.** Rely on `-I` in the declaration grep and the `TEXT_NAME` extension filter. Keep text-only files (e.g. `.md`, `.json`) as file-name vocabulary without a content check. Test: binary files with code extensions yield no symbols; Git call count halves. Update the existing `binary.ts` assertion in `vocab.test.ts`, which currently expects binary files to be left out of the file list.
- [x] 4. _Skipped (step 1: under 2 s, no timeout)._ **Larger batches.** Raise `BATCH` from 128 to Lockdown's 256-path limit. This halves Lockdown requests, grep calls and Lockdown's per-request scope recomputation. Test: batch count for a known file list.
- [x] 5. _Skipped (step 1: longest block under 16 ms)._ **Cache directory checks per scan (only if step 1 shows a block over 16 ms).** `regularSource` runs `lstatSync` on every part of each path, then `realpathSync`. Cache the `lstat` result for each directory within one scan, so shared parent folders are checked once. Test: the same file list as before; a counting `fs` mock shows each parent directory checked once per scan. If Lockdown's reply is still over 16 ms on its own, record it as a Lockdown follow-up; don't change Lockdown here.
- [x] 6. **Re-measure.** Repeat step 1 and record the results.

  **Results** (after step 2): 222 ms warm-up, 362 files / 1,008 symbols (+1 file: the temporary measurement script), 8 Git calls, 4 Lockdown requests, 6 ms longest Lockdown reply, 11.1 ms longest sync block, no timeout. No change on this repo: it has a single scope, so step 2's dedupe doesn't apply here.

## Decisions

1. Dropping the binary check is acceptable: a binary file with a text extension may become a file-name hint, but its contents are never read.
2. This repo is the only measurement baseline.
3. Stop rule: under 2 s warm-up on this repo, with no timeout hit, means steps 3–4 are skipped.
4. Nested scopes: keep scanning every scope, and count each file once (step 2).
5. Lockdown checks stay per file. Directory-level decisions would be wrong for glob denies such as `**/.env*`, and for symlinks.
6. Lockdown checks stay on the main thread. Step 5 removes repeated pi-speech work if step 1 shows a block over 16 ms. A worker thread is rejected.
7. The Lockdown package is not changed by this plan. Its per-request scope recomputation and repeated path resolution stay; any fix there is a separate Lockdown follow-up.

## Verification

- Unit tests: nested scope counted once; binary files never yield symbols; batch count at 256; parent directories checked once per scan (if step 5 is done).
- Before/after numbers from steps 1 and 6, including the longest synchronous block per batch.
- Existing vocabulary tests still pass, except the `binary.ts` file-list assertion updated in step 3: denied, ignored and symlinked files are still excluded, binary files still yield no symbols, and grep operands are still exact approved paths.
- Lockdown tests are untouched and still pass.
