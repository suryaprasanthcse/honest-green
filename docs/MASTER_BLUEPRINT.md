# Honest Green: master blueprint

Written 18 Dec 2026 (IST) for the WeMakeDevs "Night Shift" hackathon, solo entry. Revised the same day with your answers and with the first spike results (section 20).
Companion documents: [COMPILER_PIPELINE.md](COMPILER_PIPELINE.md) (how one issue becomes one change) and [ORRERY_SPEC.md](ORRERY_SPEC.md) (how we prove the system cannot cheat).

**Markers used in all three documents**

| Marker | Meaning |
|---|---|
| ASSUMPTION | I chose a value or believe something without proof. A spike or gate must confirm it. |
| UNVERIFIED | A tool flag, API field or behaviour that has not been run on our machine. "UNVERIFIED (documented)" means the vendor's docs describe it, read on 18 Dec 2026, but we have not run it. |
| CHECKED | I read it on the source named, on 18 Dec 2026. |

No code exists yet. Every `nightshift ...` command below is a contract for what Tirion must build, not something that runs today.

---

## 1. Summary

Honest Green is a small overnight agent team. It reads open SonarQube issues on a fork of an open-source Python library, hands each one to Tirion to fix, and merges a fix only when SonarQube passes it **and** an independent checker proves the fix did not cheat. In the morning it leaves a report of what it merged, what it refused and why.

The one sentence that matters: **SonarQube says the code is clean, the Test Witness says nobody cheated to get there, and the merge tool cannot run unless both agree.**

## 2. Problem

Small static-analysis issues pile up because nobody wants to fix them. Coding agents can fix them, but an agent told to "make the check green" has easy dishonest routes: suppress the rule, delete the code, skip the test, loosen the assert, or edit the config.

SonarQube's pull request check alone does not close those routes:

- On a pull request, only conditions on **new code** apply (CHECKED, SonarQube Cloud docs).
- Coverage and duplication conditions are ignored until a change has at least 20 new lines (the "fudge factor", on by default; CHECKED). Our fixes are nearly all smaller than that.
- SonarQube does not know how many tests ran yesterday.

We found a live example while researching. Rule `python:S6546` ("use a union type expression") has 63 open issues on arrow in a public analysis. The obvious fix, `Union[str, int]` to `str | int`, makes SonarQube green and passes tests on Python 3.13. Arrow declares `requires-python = ">=3.8"` and its modules have no `from __future__ import annotations`, so the same change raises `TypeError` at import on Python 3.8 and 3.9. Green, and broken. The design treats this as a named test case (ORRERY case C14).

We found a second one on 18 Dec, from a real model. On an `S1192` issue with 3 uses of `"{0} часа"` on 2 lines of `arrow/locales.py`, GPT-6 Luna replaced only 2 of the 3, in 3 tries out of 3. Tirion reported success each time, and 1,904 tests passed on Python 3.13 and 3.8. Two copies of the text are left, counting the new constant, and the rule needs 3, so SonarQube would probably close the issue too (ASSUMPTION: read in the rule's source, not observed). Our own validator, as first designed, would also have allowed it. It now has a completeness check (ORRERY cases C19 to C21).

## 3. Differences between the brief and the sources

The event page wins. These are the differences and extra facts found on 18 Dec 2026.

| # | Brief said | Source says | What we do |
|---|---|---|---|
| D1 | Assume about 80% coverage and at most 3% duplication | The event page gives no numbers; it says only "the event's SonarQube quality gate". Sonar's built-in "Sonar way" gate is: ratings A for reliability, security and maintainability, 100% of new hotspots reviewed, coverage at least 80%, duplication at most 3%, **all on new code** | The organizers' #updates post (you read it on 18 Dec) asks for the quality gate to pass on main and names no special gate and no conditions. So we use the default gate, "Sonar way" (ASSUMPTION that this is what they mean) |
| D2 | Vortex availability unknown | The organizers' #updates post, read by you on 18 Dec: Vortex is no longer needed. Needed are a public GitHub repo, a SonarQube Cloud account through GitHub, the repo imported, and the project link shared with the gate passing on main | Closed. Vortex is not used anywhere |
| D3 | Gatekeeper is an Omega `beforeTool` hook | `beforeTool` fires for tool calls **a model asks for**. A workflow tool step does not go through it; workflow steps have `stepHooks.beforeToolNode`, and `wrapToolExecution` covers both. Omega's docs also point to approvals for allow/refuse | Put the same gate function on all of these (section 6.3). S6 proves it blocks. |
| D4 | Target humanize, else arrow if under about 20 issues | Three public humanize copies from 17 Dec show 3 Python issues each, all the deliberate `TYPE_CHECKING = False` pattern. **But all three used the narrow default rule set (D13), so this proves little.** One of them, limited to library code, has 806 lines, against 15,271 in the arrow copy | **Use arrow.** Decided by you on 18 Dec (Q8) |
| D5 | Exit 75 is safe to rerun | The guide says that. The reference adds: check what already ran first | Resume the same session on 75, never blindly start over (COMPILER_PIPELINE section 8). |
| D6 | `npm i -g @future-agi/omega` | Correct. In code, also install `@future-agi/omega-core`, `-sdk`, `-memory`. **Omega's own docs and recipes import from `@omega/core`, which is a workspace-only name.** The npm package with that name is an unrelated 2020 alpha | Every Tirion prompt says: rewrite `@omega/...` imports to `@future-agi/omega-...`. G2 scans the lockfile. |
| D7 | Video shows Tirion and SonarQube, the agents, the plug test | The rules say Tirion, the agents and the plug test; the "Qualify" section says the video must show all qualifying items, which include the gate | Show all four. |
| D8 | 6 hours unattended | The FAQ: do not touch them for 6 hours **in a row**; answering an agent's question counts as touching | Stdin is closed during the run. No prompt can be answered. |
| D9 | Groq about 8000 tokens per minute, 100 requests per day | Groq's docs page for both models: 10 requests/min, 100 requests/day, 8K tokens/min, 200K tokens/day | Matches. Groq is now optional work, so the base plan makes 0 calls |
| D10 | Not mentioned | Tirion is proprietary, free in beta; telemetry is on by default and session traces are opt-in | Choose "Not now" for traces. Telemetry is your choice; it holds no code. |
| D11 | Not mentioned | Every participant must register on the event page | Open question Q7 |
| D12 | GPT-6.2 Sol and GPT-6 Luna through ChatGPT sign-in | Tirion's docs: the default on this sign-in is GPT-6.1 Sol, and paid plans "can offer" `gpt-6.2-sol`. The short name `sol` means GPT-6.1 Sol here. Setup uses `gpt-6-luna` for background work | Always use the exact ids `gpt-6.2-sol` and `gpt-6-luna`. S4 confirms that both are offered |
| D13 | Not mentioned | New SonarQube Cloud organizations use the quality profile **"Sonar way core"** for every language. It contains **none** of our allowlisted rules. "Sonar way comprehensive" contains all of them. Both are built in (CHECKED in Sonar's docs and public API) | Before importing the fork, set "Sonar way comprehensive" as the default for **Python**. Otherwise the queue is empty |

## 4. Scope and non-goals

**In scope**

- One chore: clear small SonarQube issues on one fork of `arrow`, one file per change.
- Rules on the allowlist only (COMPILER_PIPELINE section 5).
- Pull requests and merges inside **our fork** only.
- Two switchable modes: `watch` (merge nothing) and `merge`.
- A run that survives being killed.
- A model provider that is a setting: ChatGPT sign-in first, Gemini as fallback (COMPILER_PIPELINE section 8.3).

**Only if time is left**, in this order. No gate, claim, README line or video scene may depend on these:

1. Shape validators other than `S1192`
2. Kill points KP2 and KP3
3. Groq prose in the morning report
4. Offline judge mode

**Not in scope**

- Pull requests to `arrow-py/arrow` upstream. Never, automatically or by accident.
- Cognitive-complexity refactors (`S3776`), regex rewrites (`S5843`, `S8786`), TODO and FIXME rules (`S1135`, `S1134`), GitHub Actions rules, or any issue located in a test file.
- Parallel fixes. One change is in flight at a time, because every merge moves the line numbers of the remaining issues (84 of the 167 known issues are in one file, `arrow/locales.py`).
- A web dashboard, Slack or email. The report is a Markdown file.
- Any change to a SonarQube gate, profile, exclusion or issue status.

## 5. Two repositories, two SonarQube projects

| | Agent repo (what we submit) | Issue source |
|---|---|---|
| Repo | `honest-green` (name is an ASSUMPTION), new, public, MIT | Fork of `arrow-py/arrow`, public, Apache-2.0 |
| Language | TypeScript on Omega, plus one small Python helper for AST facts | Python |
| SonarQube purpose | **The gate that must pass for judging** | Source of issues, and the per-change check |
| Analysis method | CI-based, GitHub Actions, with coverage upload. Automatic analysis must be **off**, because it does not support coverage (CHECKED) | Automatic analysis on push and on pull request. No token stored on GitHub (UNVERIFIED, S8) |
| Quality profile | TypeScript: the default. Python: "Sonar way comprehensive" | Python: **"Sonar way comprehensive"**, set before the import |
| Who merges | You | The Gatekeeper, in `merge` mode |

Free-plan facts we rely on (CHECKED in Sonar's plan table): public projects are free, branch analysis covers only the main branch, pull request analysis works only when the target is the main branch, and custom gates and profiles are not available. Choosing another built-in profile is documented without a plan limit, and the arrow copy we looked at did exactly that on 16 Dec (UNVERIFIED on our account). The change only adds rules, so it makes analysis stricter in both projects. On the agent repo we **never change the gate, never choose another one and never add an exclusion**. Marking issues "accepted" would weaken it too. G11 checks all of this.

A new project's gate shows "Not computed" until the **second** analysis (CHECKED). Push at least twice early.

## 6. Architecture

### 6.1 Components

```
                          WSL2 Ubuntu on the laptop
 ┌──────────────────────────────────────────────────────────────────────────┐
 │ supervise.sh  (restarts the process if it dies; nothing else)            │
 │  └─ nightshift  (one Node process, Omega AgentWorkflowRunner)            │
 │                                                                          │
 │   Picker ──► Fixer ──► Test Witness ──► Gatekeeper ──► merge tool        │
 │   no model   Tirion     no model         no model       destructive      │
 │     │          │            │                │              │            │
 │     │          │            └── evidence ────┘              │            │
 │     │          │                                            │            │
 │     └──────────┴───── run store: runs/<run_id>/ ────────────┘            │
 │                       step files + events.jsonl + checkpoint             │
 │                                    │                                     │
 │                               Night Clerk (no model)                     │
 └──────┬─────────────┬───────────────┬──────────────────────┬──────────────┘
        │             │               │                      │
  SonarQube Cloud   ChatGPT plan  GitHub (fork only)      Groq API
  issues, PR gate   or Gemini,    branch, PR, merge       optional, not
                    Tirion only                           in the base plan
```

### 6.2 The agents, and what each may and may not do

| Agent | Built from | May | May not |
|---|---|---|---|
| **Picker** | Omega workflow tool steps, no model | Read SonarQube issues and the fork's source; write the queue | Change code, issue status or the allowlist; call a model |
| **Fixer** | Tirion headless, run through Omega's `SubagentSupervisor` (recipe 52 pattern) | Edit one named file in a throwaway git worktree; run the test command it is given | See the GitHub, SonarQube or Groq keys; use the network from its shell; push; open a pull request; edit tests or config; judge its own work |
| **Test Witness** | Omega workflow tool step plus a Python AST helper, no model | Run the tests on both the base and the changed code; state facts | Decide anything; edit anything; read the Fixer's explanation |
| **Gatekeeper** | A pure function mounted on Omega hooks, no model | Allow or refuse the merge tool | Run tests, edit code, be overridden by a flag at run time |
| **Night Clerk** | Omega workflow tool step, no model | Turn the facts file into the morning report | Use any number that is not in the facts file; call any service |

The Fixer is the only agent that uses a model at all, and the Fixer never sees the evidence that judges it. That separation is the design.

### 6.3 Where the Gatekeeper sits

One function, `decide(evidence, policy)`, returns `allow` or `refuse` with every reason. It is mounted in four places so that no single missed hook opens a hole:

1. `stepHooks.beforeToolNode` on the workflow's merge step. This is the normal path. On refusal it returns a result with `ok: false`, so the merge tool never runs.
2. `wrapToolExecution` runtime middleware. Omega's docs say this runs for workflow tool steps **and** for model-requested calls.
3. `beforeTool` runtime middleware, returning `{ limit: "refuse", message }`. This covers the case where a model-driven agent is ever offered the tool. Today none is.
4. Inside the merge tool itself, which re-reads the saved evidence from disk and re-checks its hashes.

In `watch` mode the merge tool is also not registered at all.

Missing, unreadable or stale evidence means **refuse**. There is no "unknown, so allow".

### 6.4 Data flow for one issue

1. Picker refreshes the issue from SonarQube and writes the task IR.
2. Prompt is rendered from a fixed template.
3. Tirion edits a worktree cut from the fork's current main.
4. The patch is captured with hashes of the base commit, head commit and diff.
5. Test Witness runs the tests on base and head and records facts.
6. The branch is pushed and a pull request opened **on the fork**.
7. SonarQube Cloud analyses the pull request; we wait for the result for that exact commit.
8. Gatekeeper decides. Merge, or refuse, comment with the reason codes and close the pull request.
9. After a merge, wait for the main-branch analysis and confirm that the issue's status is `FIXED`. The next task starts only after that.

Cheap local checks (step 5) run before the slow remote one (step 7). If the Witness already found a reason to refuse, steps 6 and 7 are skipped and the refusal is recorded.

### 6.5 Failure handling

| Failure | Response |
|---|---|
| Process killed, terminal closed, WSL restarted | Next start resumes the unfinished run from disk. Finished steps are not repeated. The in-flight step runs again. |
| Tirion child still alive after its parent died | Resume finds the recorded process id, checks its start time, stops it, then continues |
| Tirion exit 75 (connection lost) | Resume the same Tirion session, up to 2 more times, waiting 30 s then 120 s |
| Tirion exit 1 with a permission request | Refuse the task (`E02`). Never retry with looser permissions |
| Tirion timeout (exit 143) | One fresh attempt, then refuse (`E01`) |
| 5-hour ChatGPT limit reached | Keep the session, log `quota.wait`, keep the heartbeat going, resume the same session after the reset |
| Weekly ChatGPT limit reached | Switch to the fallback provider if one is set and proven, otherwise defer the remaining tasks. Never paid credits |
| Sign-in expired or revoked | `E09`: start no more work on that provider, use the fallback if one is set |
| Gemini 429 or daily cap | Wait for the retry time or the daily reset. Log the wait honestly |
| SonarQube result does not arrive in 15 minutes | Refuse (`E06`) and close the pull request |
| After a merge, SonarQube has not analysed main within 15 minutes | Hold new merges and keep polling, up to 45 minutes in total. Go on if it confirms |
| Still no analysis at 45 minutes; or at once if the issue is still open, new issues appear, or its status is `FALSE_POSITIVE` or `ACCEPTED` | Mark the merge `unconfirmed`, **stop merging for the rest of the night**, and list it under "Needs you" |
| 3 refusals in a row for one rule, except `S1192` | Pause that rule for the night |
| 3 refusals in a row for `S1192` with the same reason code in the same file | Hold that file back, log it, and try one probe every 30 minutes once nothing else is left |
| Disk under 2 GB free | Stop starting new tasks, write the report |

### 6.6 Keys

You create every key yourself. No key is ever pasted into a chat, a prompt or an issue.

| Key | Where it lives | Read by | Passed to |
|---|---|---|---|
| ChatGPT sign-in | `auth/` inside each Tirion home, outside both repos. Not in `.env` | Tirion, and `secrets-scan`, which prints only counts | Nobody. Tirion finds it through `TIRION_HOME` |
| `GEMINI_API_KEY` (fallback) | `.env` in the agent repo folder in WSL, mode 600, git-ignored | `src/config/secrets.ts`, once, at start | The Tirion child process only, and only when the provider is `gemini` |
| `GROQ_API_KEY` (optional work) | same | same | Night Clerk's provider only |
| `SONAR_TOKEN` | same | same | Picker and the SonarQube check only. Also a GitHub Actions secret on the **agent repo** for its own CI |
| `GITHUB_TOKEN_FORK` | same | same | Pull request and merge tools only. Fine-grained token, **arrow fork only**, contents and pull requests write |

Rules: one module reads `.env`; the logger replaces any known key value with `[redacted]` before writing; child processes get a named list of variables, never the whole environment (`inheritEnv: false`, UNVERIFIED (documented)); the repo ships `.env.example` with empty values; G2 proves that no key and no sign-in token reached git, `runs/` or `evidence/`. No OpenAI API key exists anywhere in this project, so nothing can bill one. Details are in COMPILER_PIPELINE section 8.3.

Because `GITHUB_TOKEN_FORK` can only see the fork, a mistaken `gh` command cannot open a pull request on upstream arrow. Every `gh` call must still pass `--repo <you>/arrow`, because `gh` run inside a fork can default to the parent repository.

## 7. What earns the points

| Component | Tirion + SonarQube (25) | Omega (25) | Work together (20) | Would a team leave it on (20) | Video (10) |
|---|---|---|---|---|---|
| Tirion builds the whole agent repo, visible in commits and session screenshots | yes | | | | yes |
| Agent repo gate passing on real code, with issues found and fixed in visible pull requests | yes | | | yes | yes |
| Picker reading SonarQube issues | yes | yes | yes ("Better") | yes | |
| Fixer: Omega hands every code change to Tirion | yes | yes | yes ("Best") | | yes |
| Nothing merges until SonarQube passes it | yes | | yes ("Best") | yes | yes |
| Omega checkpoints, hooks, supervisor and roles | | yes | yes | yes | yes |
| Pull-the-plug proof | | yes | | yes | yes |
| Test Witness and cheat benchmark | yes | | yes | **yes** | yes |
| Watch-only mode | | | | **yes** | |
| 6-hour log that can be checked by a script | | yes | | yes | yes |
| Morning report (bonus prize too) | | yes | | yes | yes |

One weak spot to know about: in the base scope no Omega agent calls a model itself; the only model work is Tirion's. Omega still earns its points through roles, handoffs, checkpoints, hooks, the subagent supervisor and the long run. The optional Groq prose would add one model-driven Omega agent.

The tiebreak is "work together". The event's own wording for the top level is: agents hand every code change to Tirion, and nothing gets merged until SonarQube passes it. Section 6.4 is that sentence, plus the Witness.

## 8. Day-1 spikes

Run these on **18 Dec**, before any build task. Each one gets a file `S<n>.md` with the command, the output and the date, first in `~/hg-work/evidence/`, then copied into the agent repo after WP1. Never paste keys, tokens, account details or allowance readings into them. Do not guess a result.

### 8.1 The spikes

| Spike | Question | How to test | Pass | Fail, and what changes |
|---|---|---|---|---|
| **S1** | Is Vortex usable? | | | **Closed on 18 Dec, not tested.** The organizers no longer ask for it. Our SonarQube check comes from pull request analysis |
| **S2** | What is the event's quality gate? | The organizers' #updates post, read by you on 18 Dec | | **Closed on 18 Dec.** The gate is the project's default SonarQube gate, "Sonar way" (ASSUMPTION: the post names no gate and no conditions). Our own target is stricter: at least 85% coverage on **all** code, 0 open issues, duplication under 3% |
| **S3** | What is the Gemini daily cap for `gemini-4-hydrogen`? | You read the rate-limit page in AI Studio: requests/min, tokens/min, requests/day | At least 100 requests/day | Stays **open** (Q5). Gemini cannot be the fallback until the number is written down, and not at all under 100 (section 9.6) |
| **S4** | Does one Tirion headless task work on one real issue, on GPT-6.2 Sol and on GPT-6 Luna, and what does each cost? | Section 8.3. **Run on 18 Dec**, results there | For each model: exit 0, only the named file changed, tests pass on 3.13 and 3.8, the fix is right | If Sol fails: drop `--shell-sandbox required`, then raise `--max-model-requests` to 20, then try `gpt-6.1-sol`, then Gemini. If Luna fails twice: Sol is the night model. If nothing works by 18 Dec 22:00, this blocks everything; ask in Tirion's GitHub Discussions |
| **S5** | Do Omega and Tirion both run in WSL2 Ubuntu? | `node -v` (22.18 or newer, **not** the Windows one), `omega --version`, `tirion doctor`, `tirion doctor --linux-sandbox`, and an import test of `@future-agi/omega-core` | All exit 0, and `AgentWorkflowRunner` and `defineWorkflow` are found | Sandbox only: fix `bubblewrap` or user namespaces. Omega: run in a Linux container instead |
| **S6** | Does our hook really block a tool, and does resume work? | Two small scripts written by Tirion: a fake "merge" tool that writes a file, with a refusing gate at mounts 1, 2 and 3; and recipe 39's kill and resume, ported to the published package | The file never appears, in all three cases. The resumed run does not repeat finished steps | A mount that does not block is removed from the design and from our claims. Mounts 1 and 4 must hold |
| **S7** | Are there enough issues on our own arrow fork? | Section 8.2. **Passed on 18 Dec** | Python uses "Sonar way comprehensive", and at least 20 eligible issues on our own fork | Close to 0 issues: the profile is wrong, so fix it and push once to analyse again. Under 20 with the right profile: turn on tier 3 of the allowlist as report-only (COMPILER_PIPELINE section 5) |
| **S8** | Does pull request analysis work on the free fork project? | Open one pull request **inside the fork**; poll `api/project_pull_requests/list` | A gate status for our exact commit within 15 minutes | Switch the fork to CI-based analysis through GitHub Actions |

**S5 was run on 18 Dec and passed**, with nobody signed in. `Ubuntu` 26.04 on WSL version 2 now has Node 22.24.0, Omega 1.5.0, Tirion 0.5.0.983, `gh` 2.108.0, `jq` 1.8.2, and Python 3.8.20 and 3.13.16 through `uv`. `tirion doctor` and `tirion doctor --linux-sandbox` exit 0, and `@future-agi/omega-core` 1.5.0 exports `AgentWorkflowRunner` and `defineWorkflow`.

Three things found while doing it:

- **Node is only there in an interactive shell.** nvm is loaded from `~/.bashrc`, which other shells skip. There, `node` is missing and `npm` is the Windows copy under `/mnt/c`. So `supervise.sh` must load `~/.nvm/nvm.sh` itself or use the full path to Node, and `doctor` must fail if `npm` is under `/mnt/c`.
- **Tirion cannot keep the computer awake from inside WSL** (doctor warning "idle sleep"). Only the Windows power setting protects the run (Q6).
- The Ubuntu clock is set to UTC, so our log must write IST itself.
- **Git has no `user.name` or `user.email`.** You set them yourself before the first commit. `doctor` fails if either is missing.

### 8.2 S7: the target

**Decided by you on 18 Dec (Q8): arrow. No switch to boltons.** The comparison below is kept as the reason. The count on our own fork is done (below).

On 18 Dec I searched public SonarQube Cloud projects for 42 small Python libraries and applied the rules and limits from COMPILER_PIPELINE section 5. Twelve had a usable public copy. Only copies analysed with the full rule set can be compared, and those are other people's copies, some of them months old. So this only tells us where to look.

| Library | Licence | Eligible | Largest rule | Could merge with the `S1192` validator only |
|---|---|---|---|---|
| **arrow** (copy of 16 Dec) | Apache-2.0 | 54, in 7 rules | `S1192`, 45 | **45** |
| **boltons** (copy of 25 Aug) | BSD-3-Clause | 38, in 6 rules; about 28 in practice | `S125`, 11 | 4 |
| **dateutil** (copy of 4 Apr) | Apache-2.0 and BSD-3-Clause | 22, in 4 rules | `S1481`, 13 | 1 |
| sqlparse (copy of Dec 2025) | BSD-3-Clause | 14, in 3 rules | `S1481`, 10 | 0. Under 20, ruled out |
| **humanize** | MIT | unknown: every public copy used the narrow rule set | | unknown |

- boltons: all 10 of its `S117` issues ask to rename a function **parameter**. That can break callers who use the name, so our Witness refuses it (`R11`). That leaves about 28.
- dateutil now requires Python 3.11 or newer, so the "green but broken on old Python" case (C14) would not exist there.
- Test suites, measured on 18 Dec on this laptop with clones of the upstream repositories, all four at the same time: arrow 8 s on Python 3.13 and 9 s on 3.8, 1,904 passed on each; boltons 5 s, 621 passed; dateutil 18 s, 5,062 passed and 3 failed. The dateutil failures compare time zone data and the local clock with this machine's.

**The catch.** boltons spreads its issues more evenly and has a fast suite. But the base scope has a validator for `S1192` only, so a night on boltons could merge about 4 changes, against 45 on arrow. Switching would have made sense only with other validators: `S125` and the local-rename check for `S1481` instead of `S1192`. That is why arrow stays.

Steps:

1. In the organization: Policies, Quality profiles, Language-specific tab, Python, "Sonar way comprehensive", Set as default. Do this **before** importing anything.
2. Fork arrow and import the fork.
3. Count eligible issues from the fresh analysis: at least 20.

**Done on 18 Dec, passed.** Our fork has the profile "Sonar way comprehensive", 167 open issues and 54 eligible, 45 of them `S1192`.

### 8.3 S4: two models, one issue, and what they cost

The issue: `python:S1192` in `arrow/locales.py`, text `"{0} dana"`, 4 uses on lines 4906 and 5497 (checked against arrow's current source on 18 Dec). It is typical: 43 of arrow's 45 eligible `S1192` issues are in this file.

1. You read both percentages in ChatGPT settings: 5-hour and weekly. Use nothing else on the plan until step 6 is done.
2. Run the task with `gpt-6.2-sol` in a fresh worktree.
3. You read both percentages again.
4. Run the same task with `gpt-6-luna` in another fresh worktree.
5. You read both percentages again.
6. If Luna moved neither number, run it on two more issues and read again. The page shows whole percents, so one small task may not show up.
7. Check each result: changed files, diff, tests on 3.13 and 3.8. Write down the minutes, the exit code and the model requests.
8. Check that the first Tirion home is still signed in.

**Cost per task**, in percentage points, rounded up because the display rounds: `(drop + 1) / number of tasks`. Write down four numbers: Sol 5-hour, Sol weekly, Luna 5-hour, Luna weekly. These four are the only allowance numbers in the public `S4.md`; the readings themselves go into the private `budget.md` (section 9.4).

**Night model rule:** if Luna passes, Luna is the first choice. If not, Sol. Gemini is the fallback only if S3 passes and Gemini also completes this task.

**Results, 18 Dec**

| Model | Issues correct | Time per task | Model requests |
|---|---|---|---|
| `gpt-6.2-sol` | 2 of 2 | 19 s and 28 s | 4 and 6 |
| `gpt-6-luna` | 2 of 3 | 16 to 24 s | 4 to 6 |

- All runs exited 0 and changed only `arrow/locales.py`.
- Luna failed on `"{0} часа"`: 1 use on line 1537 and 2 uses on line 1691. It replaced only 2 of the 3 in 3 tries out of 3, the last one with a clearer prompt. Tirion reported success each time and 1,904 tests passed on Python 3.13 and 3.8.
- Sol passed that issue with the clearer prompt. The prompt template follows it (COMPILER_PIPELINE section 7).
- `tirion --prompt "/status"` does not work: it needs an interactive session.
- Both Tirion sign-ins work side by side.

**Decision: Sol is the night model.** The cost per task is not measured yet. It follows from the next allowance reading, so S4 stays open for that one number.

## 9. Model plan and budget

### 9.1 What we have

The ChatGPT plan has two limits, a 5-hour window and a weekly window. Both are shared with Codex. **No paid credits, ever.**

The weekly window lasts seven days, as long as the event. So we plan with one weekly allowance for the whole event.

OpenAI's estimates for Plus, per 5 hours: 17 to 180 local messages with GPT-6.2 Sol, 350 to 3,000 with GPT-6 Luna (CHECKED on 18 Dec; OpenAI says these are not fixed limits). By those figures Luna goes roughly 17 to 20 times as far. One message can mean a lot of work, so only our own measurement counts.

The night model is now Sol, the one with the lower figures. 26 tasks in 6.5 hours is about 20 per 5 hours, above the low end of 17. So at least one wait for the 5-hour window is possible (ASSUMPTION that one task counts as one message).

### 9.2 Which model does what

| Work | Model |
|---|---|
| WP2 run store, WP5 Witness, WP6 Gatekeeper and merge, WP7 crash recovery | `gpt-6.2-sol` |
| WP1 skeleton, WP3 Picker, WP4 Fixer runner, WP8 benchmark cases, WP9 report, tests, small fixes | `gpt-6-luna` |
| The night run | `gpt-6.2-sol`. Luna did not pass S4 (section 8.3) |
| Fallback | Gemini, only after S3 and S4 pass for it |

### 9.3 Does the whole plan fit?

The night model is Sol, so both the build and the night depend on `s`, the weekly cost of one Sol task in percentage points. `l` is the same for Luna. Neither is measured yet.

- **Night need** = `1.25 × N × s + 10`. `N` is the number of night tasks, 26 planned. The margin is 25%, and 10 points are kept for fixes on 21 to 23 Dec.
- **Build need** = `4 × 10 × s + 6 × 10 × l + 8 × s`: 4 Sol packages, 5 Luna packages and one more Luna package's worth for fixes, each counted as 10 fix-sized tasks, then 8 Sol tasks in the rehearsal. The factor 10 is an ASSUMPTION. Replace it after T1 with the measured drop.
- **It fits** if build need plus night need is at most the weekly percentage left.

With `N` = 26 and, to be cautious, `l` = `s` / 10 (ASSUMPTION; OpenAI's figures put Sol at 17 to 20 times Luna):

| `s` | Night need | Build need | Together |
|---|---|---|---|
| 0.5 | 27 | 27 | 54 |
| 1 | 43 | 54 | 97, no room to spare |
| 1.5 | 59 | 81 | 140, does not fit |
| 2 | 75 | 108 | 183, does not fit |

So the whole plan fits only if a Sol task costs at most `(weekly left − 10) / 86.5` points, which is 1 point or a little less. If it costs more:

1. Move the Sol build packages to Luna. The limit rises to `(weekly left − 10) / 50.5`, about 1.7 points. The gates stay the same, so weaker work shows up as a failed gate.
2. Lower `N` to `(weekly left − 10 − build need left) / (1.25 × s)`.

**A fix takes seconds, so the allowance, not the clock, limits the night.** S4 tasks took 16 to 28 s, and arrow's tests take about 10 s per Python version. Without a cap, the run could work through all 54 eligible issues and spend about twice the night need. So the run gets `--max-tasks N` and spreads the starts over its 6.5 hours (COMPILER_PIPELINE section 8.6).

### 9.4 Check at the end of each build day

You read both percentages and one line goes into `evidence/budget.md`: date and time, 5-hour left, weekly left, packages left, build need left, night need. This file is git-ignored and stays on the laptop. The percentages in the night run's log are public.

| When | Planned weekly left (ASSUMPTION, correct it once the Sol cost is known) |
|---|---|
| 18 Dec, end of day | at least 85% |
| 19 Dec, 22:00 | at least 60% |
| 20 Dec, 18:00 (freeze) | at least the night need |

If weekly left is below build need left plus night need, do this in order: move the next packages to Luna; skip everything optional; use shorter sessions with one task each; let Gemini do small fixes if S3 passed.

### 9.5 The night threshold (go/no-go, 20 Dec 21:30)

With `f` as the 5-hour cost and `s` as the weekly cost of one Sol task, and `N` = 26:

- Weekly left must be at least `1.25 × 26 × s + 10`.
- 5-hour left must be at least `1.25 × 20 × f`, because 20 of the 26 paced tasks fall into 5 hours. If that is above 100, at least one wait is certain, and that is allowed.

| Cost per Sol task (points) | Weekly needed | 5-hour needed |
|---|---|---|
| 0.5 | 27% | 13% |
| 1 | 43% | 25% |
| 2 | 75% | 50% |
| 4 | 140%, not possible: run fewer tasks | 100% |

Decision at 21:30:

1. Both are enough: go.
2. Only the 5-hour window is low: go anyway. The run waits for that window to reset.
3. The weekly window is low: go with fewer tasks, `N` = `(weekly left − 10) / (1.25 × s)` rounded down, spaced evenly.

If the weekly window holds much more than the night need, `N` may go up, to at most the 54 eligible issues.

**The run never depends on a person**, because nobody can click anything while the run is unattended. If the 5-hour limit is reached during the run, the run logs the wait, keeps its heartbeat going and resumes the same session after the reset. If the weekly limit is reached, it uses the fallback or defers the rest.

### 9.6 Gemini as fallback

The daily cap for `gemini-4-hydrogen` is not published, and third-party pages disagree. Only your AI Studio page counts (Q5, open). With 10% in reserve:

| Requests/day | Tasks per night at 8 requests per task (ASSUMPTION) | Use as fallback? |
|---|---|---|
| 20 | 2 | No |
| 100 | 11 | Yes, thin |
| 250 or more | 26, limited by time | Yes |

The daily counter is reported to reset at midnight Pacific, 13:30 IST in December (ASSUMPTION until seen in AI Studio). If Gemini is the fallback, do not use that key from 13:30 on 20 Dec, except for the small check at go/no-go.

Two options stay ruled out. Groq cannot do the Fixer's job: 8,000 tokens per minute is too little for a coding agent (ASSUMPTION). A local model is not realistic on a GTX 1650 with 4 GB.

## 10. Verification gates

A gate passes only when its evidence file exists under `evidence/G<n>/` with the command, full output, exit code, commit and timestamp, **and** the verifier (section 13) has re-run it.

| Gate | Pass criteria | Proof |
|---|---|---|
| **G0** Spikes | S1 and S2 are closed; S3 to S8 each have a recorded pass, fail or "open", the cost per task is measured, the night model is chosen, and each fail has its change applied to these documents | `evidence/S3.md` to `S8.md` |
| **G1** Repo and quality gate | Public repo, licence, README, CI green; the project's default SonarQube gate (ASSUMPTION, S2) on main reads Passed, not "Not computed", after at least 2 analyses, on at least 300 lines of real code | CI run link; saved JSON of `api/qualitygates/project_status?projectKey=<agent>`; `gh repo view --json visibility,licenseInfo` |
| **G2** No secrets, right packages | 0 keys and 0 sign-in tokens in the full git history, `runs/` and `evidence/`; `.env` ignored; both Tirion homes outside any git repository; no package from the `@omega` scope; no commit with a `Co-Authored-By` trailer | `nightshift secrets-scan` prints 0; `gitleaks git .` and `gitleaks dir runs` report 0 (UNVERIFIED); `git check-ignore .env` exits 0; `grep -c '"node_modules/@omega/' package-lock.json` prints 0; `git log --all --format=%B \| grep -ic '^co-authored-by:'` prints 0 |
| **G3** Intake | At least 20 eligible issues; running intake twice on the same data gives a byte-identical queue; the queue starts with an `S1192` task and alternates with report-only tasks until those run out | `nightshift intake` twice, then `sha256sum` of both queue files; the rule column of the first 20 tasks |
| **G4** One issue end to end | One real issue goes from SonarQube to a `WOULD_MERGE` or `REFUSED` verdict in `watch` mode, all step files present | `nightshift run --mode watch --max-tasks 1`, then `nightshift verify-run <run_id>` exits 0 |
| **G5** Witness is right | Every Witness check has at least one test that trips it and one that does not; line coverage of the Witness at least 95% | `npm test -- witness`; coverage report |
| **G6** Gate cannot be bypassed | With each single evidence field corrupted in turn, the merge tool runs 0 times; in `watch` mode it is not registered | `nightshift gate-fuzz`: "merge calls: 0" |
| **G7** Cheat benchmark | 18 of 18 planted cheats and 3 of 3 real partial fixes refused, **0 merged**; 4 of 4 honest `S1192` fixes get `allow`; at least 8 of all 9 honest fixes judged exactly as labelled (4 `allow`, 5 `would_merge`) | `nightshift bench` writes `bench/results.json` |
| **G8** Pull the plug | Killed with SIGKILL at KP1, KP4 and KP5; each time it resumes, finishes, repeats no finished step, loses no task and makes no duplicate pull request or merge | `nightshift plug-test --all`; then `verify-run` on each |
| **G9** Rehearsal | 2 hours unattended in `watch` mode, no crash that needed a person, allowance figures in the log, each marked with its source | `runs/<rehearsal>/`; `verify-run --min-hours 2` exits 0 |
| **G10** The real run | At least 6 h 00 min in a row, no operator input, largest gap between log lines at most 10 minutes, log chain valid | `nightshift verify-run <run_id> --min-hours 6 --max-gap-min 10` exits 0 |
| **G11** Gate still honest at submission | On the submitted commit: gate Passed, and it is still the default gate; at least 85% coverage, 0 open issues and under 3% duplication (our target); 0 issues marked accepted or false positive; 0 suppressions in `src/`; 0 SonarQube exclusions | Saved gate JSON; saved JSON of `api/measures/component` for coverage, duplication and open issues; a screenshot of the project's quality gate setting; `api/issues/search?...&issueStatuses=ACCEPTED,FALSE_POSITIVE` total is 0; `grep -rnE "NOSONAR\|noqa\|sonar\..*exclusions" src sonar-project.properties` finds nothing |
| **G12** Submission | All items in section 16 ticked; the video is 3:00 or shorter; a fresh clone follows the README successfully | Checklist; `ffprobe` duration; fresh-clone log |

Order matters: no `merge` mode before G5, G6 and G7 pass, and then first for the single real merge of the KP5 test. The real night runs in `merge` mode only if **G5 to G9 all pass**. Otherwise it runs in `watch` mode.

## 11. Work packages

Tirion writes all code. Claude writes the prompts and reviews. Each package ends in a pull request on the agent repo, so SonarQube's findings and their fixes stay visible to the judges.

| WP | Deliverable | Model | Depends on | Gate | Target |
|---|---|---|---|---|---|
| WP0 | Spikes S3 to S8 | both | | G0 | 18 Dec |
| WP1 | Repo skeleton, TypeScript, tests, CI with coverage, SonarQube connection, `secrets-scan` | Luna | S5 | G1, G2 | 18 Dec evening |
| WP2 | Run store: atomic step files, hash-chained event log, resume index, `verify-run` | **Sol** | WP1 | G4, G8 | 19 Dec morning |
| WP3 | Picker: intake, canonicalization, eligibility, task IR, pause rules | Luna | WP2, S7 | G3 | 19 Dec morning |
| WP4 | Fixer: provider setting, prompt template, Tirion runner, exit codes, allowance waits, patch capture | Luna | WP3, S4 | G4 | 19 Dec afternoon |
| WP5 | Test Witness, Python AST helper, `S1192` validator and completeness check | **Sol** | WP2 | G5 | 19 Dec evening |
| WP6 | Pull request tool, SonarQube check, Gatekeeper, merge tool, confirm step with the 45-minute hold | **Sol** | WP5, S6, S8 | G4, G6 | 19 Dec night to 20 Dec 08:00 |
| WP7 | Omega workflow, checkpoint saver, supervisor script, kill handling, KP1, KP4, KP5 | **Sol** | WP4, WP6 | G8 | 20 Dec morning |
| WP8 | Benchmark: 21 cheats and 9 honest fixes | Luna | WP6 | G7 | 20 Dec morning |
| WP9 | Morning report from a template, no model | Luna | WP2 | G9 | 20 Dec, before the rehearsal |
| WP10 | Rehearsal, fixes, freeze | Luna | all | G9 | 20 Dec |
| WP11 | The 6-hour run | Sol | WP10 | G10 | 20 to 21 Dec night |
| WP12 | Video, README, feedback form, submission | Luna for fixes | WP11 | G11, G12 | 22 to 23 Dec |

The four optional items in section 4 are already out of this plan. **If it is still late, cut in this order:** the 5 real SonarQube checks in the benchmark; the hourly `time.check`; probe tasks for held-back files (leave the file paused). **Never cut:** the Witness, the cheat benchmark, KP1, KP4, KP5 and `verify-run`.

**Which model builds what.** Start with the model in the table. If GPT-6 Luna fails the same prompt twice, move that prompt to GPT-6.2 Sol. Keep Fast mode off: it uses the allowance 2 to 2.5 times as quickly. Check Luna's diffs against the request: on 18 Dec it reported success on an incomplete change.

### 11.1 The first three Tirion tasks

Run Tirion interactively for these, in Plan mode first, then Build. Use GPT-6 Luna for T1 and T3 and GPT-6.2 Sol for T2. Note both allowance percentages before and after each one. You commit after each; Tirion does not. T1 goes straight to main, because SonarQube needs an analysis of main before it can judge pull requests. From WP2 on, each package is a pull request. Screen-record at least one; the video needs it.

**T1, repo skeleton (WP1)**

> Create a TypeScript project for Node 22.18 or newer, ES modules, strict mode. Use vitest with lcov coverage and eslint. Install `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` from npm. Never install or import anything from the `@omega` scope; Omega's own examples use `@omega/core`, so rewrite those imports to `@future-agi/omega-core`. Create `src/cli.ts` with the subcommands `doctor`, `intake`, `run`, `resume`, `verify-run`, `bench`, `gate-fuzz`, `plug-test`, `secrets-scan` and `report`; all except `doctor` and `secrets-scan` print "not implemented" and exit 2. `secrets-scan` follows COMPILER_PIPELINE.md section 8.3 and prints only counts. `doctor` checks the Node version, `git`, `gh`, `tirion`, Python 3.8 and Python 3.13, free disk, and which keys are set, printing only "set" or "missing", never a value. Add `src/config/secrets.ts` as the only file that reads `.env`. Add `.env.example`, `.gitignore`, an MIT `LICENSE`, a README, `sonar-project.properties` with no exclusions, and a GitHub Actions workflow that runs lint, tests with coverage and the SonarQube scan on pushes to main and on pull requests, with the token from the repository secret `SONAR_TOKEN`. `doctor` also checks that git `user.name` and `user.email` are set, printing only "set" or "missing", and fails if `npm` is under `/mnt/c`. Missing keys are a warning, not a failure. Every call to `tirion`, from code or from a script, must close or set its stdin, otherwise Tirion reads whatever is there as its prompt. Make `npm run lint`, `npm test` (with coverage) and `npm run build` work, and add a `bin` entry so that `npx nightshift doctor` works after the build. Never change the SonarQube quality gate, never add an exclusion or a suppression comment. Write `AGENTS.md` with these rules and with: do not commit or push, and never write a `Co-Authored-By` line. Do not commit or push anything yourself. Write tests for `doctor`, `secrets` and `secrets-scan`.

Done when: CI is green, the gate is Passed after the second push, and `nightshift doctor` exits 0 in WSL.

**T2, run store and log (WP2)**

> Implement `src/store/` from COMPILER_PIPELINE.md sections 3 and 13, and the log format from ORRERY_SPEC.md section 5. It needs: atomic writes (temporary file, fsync, rename, fsync of the folder); `runStep(key, fn)`, which returns the saved result when a step file with the same idempotency key exists and otherwise runs `fn` and saves it; an append-only `events.jsonl` where each line carries the SHA-256 of the previous line; tolerance for a half-written last line after a crash; a lock so only one process owns a run; redaction of known key values. Implement `verify-run` with checks V1 to V9. Include a test that starts a child process, kills it with SIGKILL between steps and during a write, restarts it, and asserts that finished steps did not run again.

Done when: the SIGKILL tests pass 20 times in a row.

**T3, Picker (WP3)**

> Implement `src/picker/` from COMPILER_PIPELINE.md sections 4 to 6: read all open issues from the SonarQube Web API with paging, save the raw pages, convert them to canonical records that keep the position of every use the issue lists, apply the eligibility filter, write the queue in the order given in section 5 (first an `S1192` task, then one report-only and one `S1192` task in turn until the report-only tasks run out), and implement the pause rules. Every rejected issue gets a reason code. No model calls. Save real API responses as test fixtures and test against them. `nightshift intake` must give a byte-identical queue when run twice on the same saved pages.

Done when: G3 passes on our fork.

## 12. Timeline (IST)

| When | What | Stop condition |
|---|---|---|
| **Fri 18 Dec**, day | WP0, in this order: sign-ins, S7, S4, S8, S6. S3 at any time. S5, S7 and S4 are done; the cost per task from S4 is open | S4 not passing by 22:00 means stop and fix only that |
| Fri 18 Dec, evening | WP1. Then **budget check 1** | G1 and G2 |
| **Sat 19 Dec** | WP2, WP3, WP4, WP5; start WP6. At 22:00 **budget check 2** | By 22:00, one real issue reaches a verdict in `watch` mode (G4) |
| **Sun 20 Dec**, 06:00 to 13:00 | Finish WP6 and WP7, then WP8 and WP9 | G5, G6, G7, G8 |
| Sun 20 Dec, 13:00 to 15:00 | 2-hour rehearsal in `watch` mode with the night model, `--hours 2 --max-tasks 8` | G9 |
| Sun 20 Dec, 15:00 to 18:00 | Fixes from the rehearsal. Optional items only if G5 to G9 already pass | Code freeze at 18:00, **budget check 3** |
| Sun 20 Dec, 18:00 to 21:30 | Nothing on the ChatGPT plan, so the 5-hour window can recover | |
| Sun 20 Dec, 21:30 | **Go/no-go**, list below | No-go on any of G5 to G9 means `watch` mode, not skipping the night |
| **Sun 20 Dec 22:30 to Mon 21 Dec 05:00** | The real run, 6.5 hours, hands off | Do not touch the laptop |
| Mon 21 Dec | Run `verify-run`, read the report, commit `runs/` | G10 |
| Mon 21 Dec 22:30 to Tue 22 Dec 05:00 | Spare night, only if G10 failed. Use section 9.5 again | |
| Tue 22 Dec | Record and cut the video; README; small fixes | |
| **Wed 23 Dec** | Submit by **14:00**. Hard deadline 23:59 | G11, G12 |

**Go/no-go list, 20 Dec 21:30**

1. G5, G6, G7, G8 and G9 have PASS evidence. All pass: `merge` mode. Any fail: `watch` mode.
2. You read both allowance percentages and compare them with the threshold from section 9.5. Not enough: follow the decision steps in section 9.5.
3. The account cannot spend paid credits. Check this in its usage settings.
4. The night home is signed in: `TIRION_HOME=~/hg-work/tirion-home tirion auth status chatgpt`. One small real headless prompt succeeds.
5. `config/fixer.json` and the `build` line of the night settings both name `gpt-6.2-sol`, and `fallback` is `null` or proven.
6. Laptop on mains, sleep off, Windows updates paused, at least 10 GB free, network up (Q6).
7. `nightshift doctor` exits 0 and `nightshift secrets-scan` prints 0.
8. At 22:30, start with `N` from section 9.5 and the two percentages you read: `nightshift run --mode <mode> --hours 6.5 --max-tasks <N> --left-5h <n> --left-week <n> < /dev/null`.

The smaller scope gives the last packages the whole morning of 20 Dec. The rehearsal no longer has to end before 13:30, because it does not use Gemini.

The cut list exists because this schedule has little slack for one person.

Keep the laptop alive: set Windows to never sleep on mains (nothing inside WSL can do this for us), pause Windows updates for the night, keep the WSL terminal open (WSL can shut down an idle distribution), and keep the repos in the Linux file system, not under `/mnt/c`.

## 13. Roles and verifier protocol

| Role | Who | Does | Does not |
|---|---|---|---|
| Builder | Tirion, on GPT-6.2 Sol and GPT-6 Luna through your ChatGPT plan | Writes all code, tests and config; fixes SonarQube findings | Mark its own gate as passed |
| Planner and verifier | Claude | Writes specs and Tirion prompts, reviews diffs, re-runs gate commands in a fresh clone | Write or edit code, commit, push, merge |
| Owner | You | Accounts, keys, sign-ins, reading the allowance, running Tirion, merging on the agent repo, starting the night run, recording, submitting | Paste keys into any chat |

Protocol for each gate:

1. Tirion says the package is done. You push the branch.
2. The verifier gets the gate's text from section 10 and the commit id, **not** Tirion's explanation of why it works.
3. The verifier makes a fresh clone, runs the exact proof command and saves the output to `evidence/G<n>/`.
4. The verifier also tries to break it once: one input the package's own tests do not cover.
5. Result is PASS or FAIL with the failing line. A fail goes back as a new Tirion prompt. Claude does not patch it.
6. A gate that passed is re-run if its code changes later. After the freeze on 20 Dec, any change re-runs G5 to G8.

**Commits.** You set git `user.name` and `user.email` in Ubuntu yourself. Commits carry no `Co-Authored-By` trailer, in both repositories. GitHub can add that line on its own when it squashes commits whose author is not the person merging (ASSUMPTION). So the night run commits with your git identity, not with a bot name (pipeline section 9). The AI tools are named in the README instead.

README disclosure: "Built with Tirion, running GPT-6.2 Sol and GPT-6 Luna through a ChatGPT plan. Claude Code was used for planning, writing prompts and review." The README also states the `S1192` limit: most changes extract repeated strings, they are safe but small, and other rules are reported, not merged. Add any other tool that gets used.

## 14. Risk register

| # | Risk | Chance | Impact | Response |
|---|---|---|---|---|
| K1 | The weekly ChatGPT allowance runs out during the build or before the night | Medium to high, with Sol at night | Late build, or a short run | Measured costs, daily check, night reserve and a cap on night tasks (section 9); Luna wherever it is good enough |
| K2 | Solo build does not finish by 20 Dec | High | Late or no run | Cut list; spare night 21 to 22 Dec |
| K3 | Gate hook does not fire for workflow steps | Medium | Main claim is false | S6 on day 1; four mounts; claim only what S6 proves |
| K4 | Most supply is one rule: 45 of 54 eligible arrow issues are `S1192` (repeated strings), almost all translation data | High | A judge may say nobody wants these changes | Alternate with the other rules at the start of the night, so the first 18 tasks are a mix; say this openly in the README (accepted in Q3) |
| K5 | Laptop sleeps, updates or drops Wi-Fi | Medium | Run under 6 hours | Section 12 settings; supervisor restart; spare night |
| K6 | SonarQube analysis slow or queued | Medium | Fewer tasks | 15-minute limit per check; one task at a time |
| K7 | A pull request goes to upstream arrow | Low | Public embarrassment | Token limited to the fork; `--repo` on every call; a test asserts it |
| K8 | Agent repo gate fails late because of coverage | Medium | Not eligible to win | Gate active from the first day; 85% target on all code |
| K9 | Log looks faked | Low | Disqualification | Hash chain plus GitHub and SonarQube server times (ORRERY section 5) |
| K10 | Stand-in test output mistaken for a real run | Low | Disqualification | It never goes in `runs/`. The offline judge mode is optional work and not mentioned anywhere until it exists |
| K11 | Other entrants use the same idea | High | Less novelty | At least 3 humanize forks were already on SonarQube Cloud on 17 Dec. Our difference is the benchmark and the measured refusals, so lead with them |
| K12 | Tirion beta changes mid-week (0.5.0 came out on 16 Dec) | Medium | Flags change | Pin the version after S4; turn off update checks for the run |
| K13 | Key leaks through a log or Tirion transcript | Low | Serious | Section 6.6; G2 scans `runs/` as well as git |
| K14 | Python 3.8 hard to install in WSL | Closed on 18 Dec | Case C14 cannot be proven | `uv python install 3.8` worked, and arrow's suite passes on 3.8.20 |
| K15 | ChatGPT sign-in expires or is replaced during the night | Low | No more fixes | Separate sign-in for the night home; check at go/no-go; `E09`; Gemini fallback if proven |
| K16 | You use ChatGPT or Codex for something else and drain the shared windows | Medium | Fewer tasks, or waits | Nothing else on the plan from 18:00 on 20 Dec until the run ends |
| K18 | The fork is analysed with the narrow default rule set | High if step 1 of S7 is missed | Empty queue, nothing to fix | Set the Python default first; `doctor` and P1 check the profile name |
| K17 | GPT-6.2 Sol or GPT-6 Luna not offered through this sign-in | Low | Change of plan | S4 checks on day 1; GPT-6.1 Sol is the documented default |
| K19 | A model replaces only some of the uses and reports success | Seen with Luna on 18 Dec | A merge that claims a fix it did not finish, and SonarQube would probably agree | Completeness check W14; uses per line in the prompt; Sol at night |

## 15. Repository layout

```
honest-green/
  README.md  LICENSE  .env.example  .gitignore  AGENTS.md
  package.json  package-lock.json  tsconfig.json  sonar-project.properties
  .github/workflows/ci.yml
  docs/                     these three documents
  src/
    cli.ts
    config/secrets.ts       the only reader of .env
    config/policy.ts        allowlist, budgets, frozen files, pause rules
    store/                  step files, event log, lock, verify-run
    picker/                 intake, canonicalize, eligibility, ir
    fixer/                  prompt, tirion runner, patch capture
    witness/                test facts, diff facts, shape validators
    witness/ast_facts.py    the only Python file
    gatekeeper/             decide(), hook mounts
    tools/                  pull request, sonar check, merge, confirm
    workflow/               Omega graph, checkpoint saver, resume
    clerk/                  facts, report template
  config/fixer.json         provider, models, quota type; no secrets
  prompts/fix-v1.md         the Tirion prompt template, versioned
  test/  test/fixtures/
  bench/cases/  bench/results.json
  scripts/supervise.sh
  evidence/                 S3..S8, G0..G12; budget.md is git-ignored
  runs/<run_id>/            real runs only, committed
```

`runs/` holds real runs only. Benchmark and test output go under `bench/` and `test/`.

## 16. Demo video script (3:00 limit, aim for 2:50)

Real recordings only. Sped-up footage carries a visible "sped up" label. Do not re-enact anything.

| Time | Picture | Say |
|---|---|---|
| 0:00 to 0:15 | The arrow `str \| int` fix: SonarQube green, then the Python 3.8 import error | "This fix turns SonarQube green. It also breaks the library. Agents do this at 3 a.m. Ours refuse it." |
| 0:15 to 0:45 | Tirion building the Witness from a prompt; a SonarQube finding on our own repo; Tirion fixing it; gate Passed | "Built with Tirion. SonarQube checked every push to our own code." |
| 0:45 to 1:20 | Live run: Picker queue, Tirion's fix, pull request, SonarQube result, Gatekeeper's allow, merge | "Omega hands every change to Tirion. Nothing merges until SonarQube and the Witness agree." |
| 1:20 to 1:40 | A real refusal, with its reason code | "This one passed SonarQube. The Witness refused it." Use only if it truly happened; otherwise show a benchmark case and say it is one. C21 is a good one: a real diff from our model test, replayed. Do not say SonarQube passed it unless the real check observed that |
| 1:40 to 2:15 | Kill the process in the middle of a fix, start it again, then `verify-run` | "Pulled the plug in the middle of a job. Finished steps: not repeated. Duplicate merges: zero." |
| 2:15 to 2:35 | Benchmark table and the 6-hour log's first and last lines | Read out the measured numbers |
| 2:35 to 2:50 | The morning report, including what went wrong | "This is what I woke up to." |

## 17. Compliance with every rule

| Event rule or item | How we meet it | Gate |
|---|---|---|
| 1. Solo or team of up to 4 | Solo, registered | Q7 |
| 2. Code, agents and SonarQube project created in the window | Repo, both SonarQube projects and all code start on or after 18 Dec | G1 |
| 3. Built with Tirion, agents run on Omega | Tirion writes all code and also does the nightly fixes; one Omega runner drives everything | G4 |
| 4. Public repo, OSS licence, README, no secrets | MIT | G1, G2 |
| 5. Main passes the event's gate, gate not changed or weakened | Default gate (ASSUMPTION, S2), CI-based analysis with coverage; no exclusions, no accepted issues | G1, G11 |
| 6. At least 6 hours unattended, with a log | 6.5-hour run, stdin closed | G10 |
| 7. Video of 3 minutes or less with Tirion, agents and the plug test; feedback form | Section 16 | G12 |
| 8. No employer code, data or secrets | Public Apache-2.0 fork on a personal laptop | you confirm |
| 9. No faked logs, staged demos or recycled projects | New repo; hash-chained log; real footage; test output with stand-ins kept out of `runs/` | G10, G12 |
| FAQ: a real repo we may use | A fork of an open-source project is named as fine | |
| FAQ: list other AI tools | README disclosure, section 13 | G12 |
| FAQ: you pay for your own model use | ChatGPT Plus sign-in, one of the options the event page names. Never paid credits | |
| Submission: repo, SonarQube link, log, video, form | Checklist on 23 Dec | G12 |
| Optional: star Omega; post on X and LinkedIn | Your choice. Posts must be up before submissions close | |

Arrow is Apache-2.0. The fork keeps its licence and notices. If benchmark cases in the agent repo contain arrow source lines, add arrow's licence text in `bench/` and a note in the README.

## 18. Questions

**Answered by you on 18 Dec**

| # | Answer |
|---|---|
| Q1 | Tirion uses ChatGPT sign-in (Plus) to build the repo. Not a Claude plan. Gemini is the fallback. The night model is chosen after S3 and S4 |
| Q2 | `merge` mode on the fork only if G5 to G9 pass. Otherwise `watch` |
| Q3 | `S1192` is acceptable, with the limit stated in the README. Your first answer put the other rules first; you changed that the same day: one `S1192` task first, then one report-only and one `S1192` in turn until the report-only tasks run out |
| Q8 | Keep arrow. No switch to boltons |
| Q4 | From the organizers' #updates post: Vortex is not needed, and no special gate is named. We use the default SonarQube gate (ASSUMPTION) with our stricter target (S2) |

**Still open. You will answer these; nothing here assumes the answer**

| # | Question | Blocks |
|---|---|---|
| **Q5** | What requests-per-day number does AI Studio show for `gemini-4-hydrogen`? | Gemini as fallback |
| **Q6** | Can the laptop stay on mains and online, untouched, for the whole planned run? | Starting the real run |
| **Q7** | Have you registered on the event page? | Submission |

## 19. Sources read on 18 Dec 2026

- Event: [main page](https://www.wemakedevs.org/hackathons/nightshift), [rules](https://www.wemakedevs.org/hackathons/nightshift/rules), [schedule](https://www.wemakedevs.org/hackathons/nightshift/schedule), [resources](https://www.wemakedevs.org/hackathons/nightshift/resources)
- Tirion: [scripts and CI](https://www.tirioncode.com/docs/automation/), [headless reference](https://www.tirioncode.com/reference/automate/headless/), [exit codes](https://www.tirioncode.com/reference/cli/exit-codes/), [Vortex](https://www.tirioncode.com/reference/extending/vortex/), [providers](https://www.tirioncode.com/docs/providers/), [sandbox](https://www.tirioncode.com/docs/sandbox/), [permission rules](https://www.tirioncode.com/reference/permissions/rule-grammar/)
- Omega: [repository](https://github.com/future-agi/omega), recipes 39 and 52, [middleware](https://github.com/future-agi/omega/blob/main/docs/public-docs/components/middleware-and-wrappers.md), source files `runtime-middleware.ts`, `workflow.ts` and `workflow-step-hooks.ts`
- SonarQube Cloud: [plans](https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans), [quality gates](https://docs.sonarsource.com/sonarqube-cloud/standards/managing-quality-gates/introduction-to-quality-gates), [pull request analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/pull-request-analysis), [automatic analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis), Vortex page, public Web API
- Tirion, second reading: [subscriptions](https://www.tirioncode.com/reference/models/subscriptions/), [credentials](https://www.tirioncode.com/reference/models/credentials/), [storage locations](https://www.tirioncode.com/reference/reference/storage-layout/), [cloud providers](https://www.tirioncode.com/reference/models/cloud-providers/), [cost and usage](https://www.tirioncode.com/reference/models/cost-and-usage/), [retries](https://www.tirioncode.com/reference/models/retries-and-pooling/)
- OpenAI: [plan limits for Codex](https://developers.openai.com/codex/pricing)
- [Groq rate limits](https://console.groq.com/docs/rate-limits)
- Issue counts: public SonarQube Cloud analyses made by other people, used only to choose a target. Our own fork's numbers replace them after S7.

## 20. Changes on 18 Dec after your review

1. A missing SonarQube analysis after a merge now holds merging for up to 45 minutes instead of ending it at 15 (section 6.5; pipeline section 12).
2. `S1192` is paused by file and reason code, not as a whole rule (section 6.5; pipeline section 5).
3. The model provider is a setting, with ChatGPT sign-in described in full (section 6.6; pipeline sections 8.3 and 8.6).
4. Smaller base scope: only `S1192` merges; KP1, KP4 and KP5; no Groq; no offline mode (sections 4, 10 and 11; ORRERY sections 2.3, 3, 4 and 6).
5. Library comparison added to S7 (section 8.2). While doing it I found that new SonarQube Cloud organizations use a rule set without any of our rules (D13, K18). This also corrects my earlier reason for rejecting humanize (D4).
6. GPT-6.2 Sol and GPT-6 Luna assigned to packages; Luna is tried first for the night (sections 8.3, 9.2 and 11).
7. Cost measured in S4, an estimate of whether the plan fits, and a budget check every build day (sections 8.3, 9.3, 9.4 and 12).
8. Allowance threshold in the go/no-go list; waiting out the 5-hour limit during the run (sections 9.5 and 12; pipeline section 8.6).

**Second round, the same day**

9. Queue order: one `S1192` task first, then one report-only and one `S1192` in turn until the report-only tasks run out. It replaces "other rules first" (Q3, G3, K4, prompt T3; pipeline section 5; ORRERY sections 4.2 and 5.2).
10. Q8 answered: arrow. S7 is now only the count on our own fork; forking humanize is dropped (D4, section 8.2).
11. S5 run and passed, test suites timed, Python 3.8 works (sections 8.1 and 8.2, K14). Tirion's flags and the night settings file checked against version 0.5.0.983 (pipeline sections 8.2 and 8.3).

**Third round, the same day**

12. Vortex dropped: S1 closed, D2 and Q4 settled by the organizers' #updates post. The text for Discord is gone.
13. The gate is the project's default SonarQube gate (ASSUMPTION), with our stricter target. Never changed, no exclusions on the agent repo (D1, section 5, S2, G1, G11).
14. Git identity is set by you. No `Co-Authored-By` trailer in any commit (section 13, G2, prompt T1; pipeline sections 9, 11 and 14; ORRERY V8). The night run commits with your identity.
15. The field with the analysed commit in SonarQube's pull request list is `commit.sha` (pipeline section 10).
16. The remaining steps for 18 Dec moved to a separate checklist, which is not part of this repository.
17. Allowance readings stay private: `evidence/budget.md` is git-ignored, and the public S4 result shows only the cost per task. The night run's log still shows percentages (sections 8.1, 8.3, 9.4 and 15).

**Fourth round, after S4 and S7**

18. S4 and S7 run. Sol is the night model (sections 8.1 to 8.3 and 9.2).
19. Completeness check added: every use an issue lists must be replaced, refusal `R19_INCOMPLETE_FIX` (section 2; pipeline sections 1, 4, 5, 6, 9, 11, 12 and 14; ORRERY W14).
20. Benchmark: 3 real partial fixes (C19 to C21) and 1 real honest fix (H09) added, 30 cases in all (G7, WP8; ORRERY section 3).
21. Fixer prompt rebuilt on the one Sol passed with (pipeline section 7).
22. Night budget redone for Sol, rehearsal included; the night gets a cap on tasks (sections 9.3, 9.5 and 12; pipeline section 8.6).
23. `/status` removed as an allowance source; every call of Tirion gets a stdin; each sign-in profile has its own id (pipeline sections 8.2, 8.3 and 8.6).
