# Honest Green

Honest Green is an early-stage Node.js/TypeScript project for a guarded SonarQube issue-fixing pipeline. **The pipeline is not finished.** Working commands are `nightshift doctor` (environment checks), `nightshift secrets-scan` (count-only scan), and `nightshift verify-run` (run evidence verification). `intake`, `run`, `resume`, `bench`, `gate-fuzz`, `plug-test`, and `report` are placeholders that print `not implemented` and exit 2.

Most automatic changes will extract repeated strings, which is safe but small; other rules are reported, not merged.

Built with Tirion, running GPT-6.2 Sol and GPT-6 Luna through a ChatGPT plan. Claude Code was used for planning, writing prompts and review.

## Requirements and setup

Requires Node.js 22.18 or newer. Install dependencies with `npm ci`; copy `.env.example` to `.env` and set needed keys locally. Never share key values. `.env` is ignored by Git.

```sh
npm run lint
npm test
npm run build
npx nightshift doctor
npx nightshift secrets-scan
```

`doctor` checks for Node, git, gh, Tirion, Python 3.8 and 3.13, free disk, Git identity, npm's location, and presence of configured keys. Key status is reported as set/missing only; missing keys warn and do not alone fail.

`secrets-scan` scans git history, `runs/`, `evidence/`, configured `.env` values, and the auth folders in the configured Tirion homes. It requires Git at `/usr/bin/git` (Git's child helpers use a fixed `/usr/bin:/bin` PATH). It outputs counts only. Run it locally before publishing proof; missing `.env` or homes are treated as absent. Short values under eight characters are skipped and counted.

The GitHub Actions workflow runs lint, build, tests with lcov coverage, and the SonarCloud scan for pushes to `main` and pull requests. Configure the repository secret `SONAR_TOKEN`. The workflow does not modify the SonarQube quality gate or configure exclusions.

## Run evidence

```sh
npm run build
npx nightshift verify-run 20261220T223000-a1b2 --min-hours 6 --max-gap-min 10 --offline
npm run test:kill
```

`verify-run` reads `runs/<run_id>/events.jsonl` without modifying it. It prints one result each for V1–V9 and exits 1 if any check fails (2 for invalid arguments). Defaults are six hours unattended and a ten-minute maximum log gap. `--offline` runs V1–V7 and prints `SKIPPED` for V8 and V9; it does not certify GitHub or SonarQube evidence. Online, the fork and branch come from `run.start` (Arrow uses `master`). The verifier checks GitHub and SonarQube Cloud; unavailable or incomplete required records fail their check. Optional read credentials come from the existing `GITHUB_TOKEN_FORK` and `SONAR_TOKEN` configuration.

A valid local hash chain does not independently prove when events occurred or that nobody touched the machine. An hour without pull requests has only the recorded `time.check` as outside time evidence. The store requires Linux/WSL2 with abstract Unix sockets and a local filesystem shared within the same Linux namespaces. The kill suite repeats all three real SIGKILL cases and the stale-lock race 20 times, without Git credentials, Tirion or internet access. See [`docs-notes/wp2-decisions.md`](docs-notes/wp2-decisions.md) for the evidence format and recovery decisions.

## License

MIT; see `LICENSE`.
