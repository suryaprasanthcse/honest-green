# WP3 picker decisions

Status: the SonarQube facts supplied for 19 Dec are treated as checked inputs to WP3. The saved responses in `test/fixtures/sonar/` are public evidence and are not to be edited.

## Intake and source evidence

- Online intake requires an explicit GitHub fork (`owner/repository`) and Sonar project key. Network access is limited to GET requests to `sonarcloud.io` and read-only GETs to `api.github.com`; this package makes no model calls and performs no writes to either service.
- Sonar issues are requested with `issueStatuses=OPEN,CONFIRMED`, `ps=500`, increasing page index, and `additionalFields=_all`. A total mismatch discards the sweep and retries up to three full sweeps. HTTP failures use waits of 5, 20, and 60 seconds. The configured Python profile must be `Sonar way comprehensive`.
- Sonar project analysis `revision` is the analysis commit; the main branch is `master`. Intake waits up to 15 minutes for the analysis revision to match the fork main commit. `_all` works without a token; a token is optional.
- Offline intake accepts only the written `01-intake` layout: consecutive `page-001.json`, `page-002.json`, …, `profile.json`, `analysis.json`, `branches.json`, and optional `github-main.json`. Tests copy the public fixture bytes under those names. Offline input does not establish the fork’s current main and does not populate `main_start_sha` at launch.
- The CLI passes the working-directory `.env` path to the secrets loader and measures fd 0 for launch evidence. A closed descriptor or `/dev/null` counts as closed; an open pipe, terminal, or regular file does not. Sonar and GitHub GETs share the same retry waits.
- Raw HTTP response bytes are immutable evidence. The store raw artifact writer rejects bytes containing any configured known secret; it never redacts or rewrites raw evidence. It uses the existing store atomic-write protocol.
- The expected real-data check is 167 issues, 54 eligible, 45 `python:S1192`, and 9 report-only: S117=3, S6397=2, and S125/S1481/S1871/S7492=1 each. The first task is S1192; places 1–18 alternate S1192/report-only. Fixture inspection confirms `issues-small-p1` has 100 issues and `issues-small-p2` has the remaining 67, with no duplicate keys; `issues-p1` is the one-page 167-issue answer.
- `runs/*/tasks/*/14-verdict.json` is used as earlier-judgment input when present. A prior MERGED verdict excludes the issue. A REFUSED verdict excludes only when both `fix-v1` and the current policy version match. Incomplete/unreadable verdicts do not count.

## Canonicalization and eligibility

- Records have fixed keys and explicit nulls for unavailable optional fields. Missing `textRange` produces an empty `uses` array; available flows are not promoted to uses without a primary range. Otherwise uses include the primary range and each location in each flow in the same component, with duplicates preserved. Locations in another component set `cross_file`.
- Sonar offsets are interpreted as Unicode code-point positions (not UTF-16 units and not UTF-8 bytes). Uses carry both `line` and `end_line`; offsets delimit the whole token, including a prefix, if any, and its quotes. File source for IR is decoded strictly as UTF-8. Tests include a non-BMP character to lock this choice.
- Effort is parsed from Sonar duration strings (`d`, `h`, `min`). Missing, malformed, or unreadable effort fails eligibility.
- Eligibility is first-failure-only and uses these codes in section 5 order: rule (`R18_RULE_NOT_ALLOWED`); language/path (`P3_LANGUAGE_OR_PATH`); cross-file (`P3_CROSS_FILE`); frozen path (`P3_FROZEN_PATH`); effort (`P3_EFFORT_LIMIT`); secondary locations (`P3_SECONDARY_LOCATION_LIMIT`); S1192 use-count (`P3_USE_COUNT_MISMATCH`); status (`P3_STATUS`); prior judgment (`P3_ALREADY_JUDGED`). The policy has no allowed non-Python rule, so a direct Python-language-only failure cannot be constructed without the earlier allowlist test winning; the combined language/path test is exercised via an allowed rule outside `arrow/`. The P3 codes are WP3 additions because the pipeline spec did not assign codes to these filters.
- The issue message is untrusted data. It is only used as data to parse the stated duplicate count at the end of the message or render an issue statement; never as a path, command, or instruction.

## Queue and pauses

- Merge and report-only lists use ascending effort, code-unit file order, descending line, then code-unit issue key. Merge/report items alternate starting with merge; when one side is exhausted, the other is appended. Intake checks for a finished P3 while holding the run lock, before any remote request or reading replacement inputs. The finished envelope pins the deal for that run ID. Intake reuses it, restores a missing queue projection, refuses to overwrite a conflicting one, and does not emit `queue.ready` twice.
- Queue and rejected artifacts contain neither time nor run ID. JSON bytes use canonical sorted-key compact JSON; new rejected lines each contain the issue key, rule, file, line and exactly one rejection reason.
- Non-S1192 pauses count consecutive refusals by rule; an allowed or WOULD_MERGE result for that rule resets the rule count. Three refusals pause the rule for the night.
- S1192 pauses are per file and reason code. A refusal increments only its own reason-code counter and resets the other counters for that file to zero. An allowed result resets all file counters, clears every pause of that file, and emits one `file.unpaused` if any were removed. Three consecutive same-code refusals pause that file. E outcomes and deferred tasks do not update counters.
- Paused rule tasks are skipped for the remainder of the night. Paused S1192 file tasks are held in queue order and probed once per 30 minutes only when no other task can run. A passing probe unpauses; refused or E-coded probes remain paused. Pause state is persisted in `pauses.json` and reused after restart.

## P4 task IR

- P4 re-reads the issue by key. There must be exactly one open issue with the same key, rule, and file as the queued record; otherwise it fails as `E08_ISSUE_GONE` or a validation error. The base SHA must be a 40-hex commit equal to the analysis revision.
- Source is read only from the supplied local clone using absolute `/usr/bin/git show <base_sha>:<file>`, never from the working tree. UTF-8 decoding is fatal on invalid byte sequences.
- P4 scans the whole source and requires each literal token to match both Sonar endpoints exactly. Escapes are decoded once, from left to right, preserving unknown escapes and reading up to three octal digits. P4 rejects f-strings, bytes, named Unicode escapes, and implicit concatenation on either side (including across bracketed or explicitly continued lines). Differing values across uses fail closed.
- S1192 windows are 8 lines either side of every use; other rules get 20 lines either side of the issue line. Windows are clipped to the file, touching/overlapping ranges merge, and more than 200 total lines errors. Window text is unnumbered source, with original line separators between the selected lines. The class label is the innermost class at the use/issue location, or null. A dedented code line closes a class; blank lines, comments and lines inside a multiline string do not.
- Limits and fixed P4 values are policy data: 60 changed lines for S1192, 40 otherwise; max 12 hunks and 1 file; deleted-net limit 0 generally, 1 for S1481, and the issue range's line count for S125. The policy also hashes the dot-file freeze switch, `master` branch, prompt/provider/model identifiers, windows, retry/wait values, tests, rules and budgets. Checks, budget, frozen paths, test lookup, rule names, allowlist, retry/wait values and other fixed policy tables live in `src/config/policy.ts` and contribute to its SHA-256.
- Unknown targeted-test mappings produce an empty targeted-test list; the full test suite remains enabled. Provider/model defaults follow section 6. Runtime version strings not supplied by the caller are `unknown`.

## Store and deterministic behavior

- The existing `src/store` is the only run store. Intake uses its `runStep`, `writeArtifact`, `append`, typed `queue.ready`, and atomic write path. Raw bytes use the additive store raw writer but share the same lock, path validation, atomic rename, file fsync, and directory fsync.
- P1 metadata may contain page hashes and run envelope timestamps; `03-queue.json` and `03-rejected.jsonl` do not. Repeated `nightshift intake --from` runs against the same saved source produce byte-identical queue and rejection artifacts. For the two-page public fixture the pre-fix and post-fix queue SHA-256 is `174a5e725cbd72864b03d90a7bfcca9bfc43ba1318b71cd8c40b61e0baf84baa`. A refusal counts only when its policy version is the current WP3 policy version or exact current policy digest; older digests do not count.
- Known-secret detection is an exact byte substring test using configured secret values. A match is a hard write error; evidence is never modified to hide a match.

## Known boundaries

- This WP3 package implements pause transitions and exposes `savePauseState`/`loadPauseState`; the later queue runner must call the save helper after each transition and consume `selectNextTask` selections.
- Sonar-reported character offsets are handled as code points, a deliberate interpretation of the spec's “characters”; the stored public fixture verifies the documented quote-inclusive positions.
- The issue-key lookup failure distinguishes absent/multiple issue and closed issue as E08; malformed response shape or mismatched rule/file is a hard IR error, not a guessed task.
