# Project rules

- Keep Node.js 22.18+ and TypeScript strict mode with ES modules.
- Never install or import packages from the `@omega` scope; use `@future-agi/omega-*` packages.
- Only `src/config/secrets.ts` reads `.env`; never print secret values.
- `secrets-scan` prints counts only and treats missing `.env` or Tirion homes as absent.
- Every `tirion` invocation must close or explicitly set stdin.
- Never change the SonarQube quality gate, add exclusions, or add suppression comments.
- Do not commit or push. Never write a `Co-Authored-By` line.
- `runs/` and `evidence/` are committed proof; only `evidence/budget.md` is ignored.
- Keep tests independent of tools installed on the host.
- Every new test must be seen to fail against the broken or old behaviour before it counts. Say in the final report how you checked that.
- Do not modify files in `docs/` unless explicitly requested.
