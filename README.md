# Honest Green

Honest Green is an early-stage Node.js/TypeScript project for a guarded SonarQube issue-fixing pipeline. **The pipeline is not finished.** Currently working commands are `nightshift doctor` (environment checks) and `nightshift secrets-scan` (count-only scan). `intake`, `run`, `resume`, `verify-run`, `bench`, `gate-fuzz`, `plug-test`, and `report` are placeholders that print `not implemented` and exit 2.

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

## License

MIT; see `LICENSE`.
