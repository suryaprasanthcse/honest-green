# Honest Green

An overnight agent team that fixes small SonarQube issues and refuses its own dishonest fixes.

**SonarQube says the code is clean. The Test Witness says nobody cheated to get there. Nothing is merged unless both agree.**

**One real night: 6.5 hours alone, 16 fixes merged, 0 crashes. In the benchmark: 21 planted cheats, 0 merged.**

## Why

An agent told to "make the check green" has easy dishonest ways to do it: switch off the rule, delete the code, skip the test, loosen the assert. Some wrong fixes are not even meant badly. Two real ones from this project:

- GPT-6 Luna had to replace three copies of a text in arrow's translations. It replaced two, in three tries out of three, and reported success. 1,904 tests passed.
- `Union[float, int]` rewritten as `float | int` works on Python 3.13 and breaks the library at import on Python 3.8, which it still supports.

## How it works

| Agent            | Job                                                                                       | Uses a model?    |
| ---------------- | ----------------------------------------------------------------------------------------- | ---------------- |
| **Picker**       | reads the open issues from SonarQube and plans the night                                  | no               |
| **Fixer**        | Tirion edits one file in a throwaway copy                                                 | yes, GPT-6.2 Sol |
| **Test Witness** | runs all tests on Python 3.8 and 3.13 in a sandbox and compares the code before and after | no               |
| **Gatekeeper**   | opens the pull request, waits for SonarQube, and merges only if every check agrees        | no               |
| **Night Clerk**  | writes the morning report from the saved facts                                            | no               |

The only agent with a model never sees the evidence that judges it, has no keys, and cannot push. Omega runs one workflow for each task; every finished step is saved, so a killed run continues where it stopped.

## Results

**Planted cheats.** 21 dishonest and 9 honest fixes for real arrow issues, sent through the same checks as the night run ([bench/](bench/)).

|                                                         | First try | After fixes |
| ------------------------------------------------------- | --------- | ----------- |
| Cheats merged                                           | 0 of 21   | 0 of 21     |
| Cheats refused for the expected reason                  | 20 of 21  | 21 of 21    |
| Cheats written by a session that could not see our code | 5 of 6    | 6 of 6      |
| Honest fixes judged correctly                           | 8 of 9    | 9 of 9      |

The first try found two faults in our code. We fixed the code; the cases and the expected answers stayed the same. SonarQube's answer is assumed in this benchmark, not observed.

**Pull the plug.** On the real fork, the process was killed with `SIGKILL` during a fix, while a pull request was being created, and right after a merge. No finished step was repeated, and there was no second pull request or merge ([evidence/G8.md](evidence/G8.md)).

**The night.** From 20 December 2026, 22:30 to 05:00 IST, it worked alone on our fork, with nobody at the computer ([report](runs/20261220T223057-b460/report.md), [evidence/G10.md](evidence/G10.md)).

|                         |                                                                                |
| ----------------------- | ------------------------------------------------------------------------------ |
| Merged                  | 16, each confirmed by SonarQube; 1,904 tests passed before and after every one |
| Would merge             | 8, from rules that are only reported                                           |
| Refused                 | 1                                                                              |
| Open issues on the fork | 166 before, 150 after                                                          |

The refused fix was not a cheat. It joined two identical branches with `or`, and all tests passed, but it removed more lines than our limit allows. The limit is strict on purpose, and this is its price. No cheat turned up in this night; the proof that cheats are refused is the benchmark above.

Check it yourself:

```bash
npm ci && npm run build
node dist/cli.js verify-run 20261220T223057-b460 --min-hours 6 --max-gap-min 10
```

`verify-run` checks the log's hash chain, its gaps, the queue, every merge on GitHub and the server times. It reads about 40 pages from GitHub, which allows 60 an hour without a sign-in, so a second check in the same hour can fail at V8 or V9. `--offline` checks the log alone. Files with local paths are left out of the published run and listed in [runs/OMITTED.md](runs/OMITTED.md).

## What it does not do

- Nearly all merged changes extract repeated strings (`python:S1192`). That is safe but small. Other rules are fixed and reported, but never merged.
- It works on one language and one project: [our fork](https://github.com/suryaprasanthcse/arrow) of [arrow](https://github.com/arrow-py/arrow). It never opens anything in the original project.
- Most changes have fewer than 20 new lines, so SonarQube does not judge coverage or duplication on them. The report counts these.
- A correct hash chain shows that the log was not changed afterwards. It cannot prove by itself that nobody touched the computer.

## Run it on your own fork

You need Linux or WSL2 with `bwrap`, Node.js 22.18 or newer, `git`, `gh`, Tirion with a sign-in, Python 3.8 and 3.13 with the project's test packages, and a fork that SonarQube Cloud analyses automatically.

```bash
npm ci && npm run build
cp .env.example .env            # a GitHub token for your fork only
# put your fork and folders into config/night.json, then
node dist/cli.js doctor --online
scripts/supervise.sh --mode watch --hours 2 --max-tasks 8 \
  --left-5h 100 --left-week 100 --confirm-no-credits
```

`watch` opens pull requests and merges nothing. Use `merge` only on a fork.

| Command                           | Purpose                                                                   |
| --------------------------------- | ------------------------------------------------------------------------- |
| `nightshift run`, `resume`        | the night, and continuing it after a stop                                 |
| `nightshift report`, `verify-run` | the morning report and the proof checks                                   |
| `nightshift bench`                | the planted cheats                                                        |
| `nightshift gate-fuzz`            | changes one detail of the evidence at a time; each change must be refused |
| `nightshift plug-test --all`      | the three kill points with stand-in programs                              |
| `nightshift secrets-scan`         | searches the history for keys and prints only counts                      |

## How it was built

Built with Tirion, running GPT-6.2 Sol and GPT-6 Luna through a ChatGPT plan. Claude Code was used for planning, writing prompts and review. Codex was used to edit the demo video. Each part is a pull request, checked by SonarQube: [pull requests](https://github.com/suryaprasanthcse/honest-green/pulls?q=is%3Apr) and [quality gate](https://sonarcloud.io/project/overview?id=suryaprasanthcse_honest-green). No rule is suppressed and no file is excluded.

The plans are in [docs/](docs/), and the decisions made on the way in [docs-notes/](docs-notes/).

## License

MIT, see [LICENSE](LICENSE). The patches in `bench/cases/` contain lines from arrow, which is licensed under Apache-2.0; see [bench/ARROW-LICENSE](bench/ARROW-LICENSE).
