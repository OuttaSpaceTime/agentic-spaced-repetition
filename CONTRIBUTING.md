# Contributing

Thanks for taking a look. Issues and pull requests are welcome; for anything larger than a fix,
open an issue first so we can agree on the shape.

## A checkout

```bash
git clone https://github.com/OuttaSpaceTime/agentic-spaced-repetition
cd agentic-spaced-repetition
npm install
npm test && npm run typecheck && npm run lint
```

A checkout keeps its deck in `prisma/master.db`; point `DATABASE_URL` at a throwaway file
(`file:/tmp/try.db`) to experiment. Run any adapter from source with `npm run dev:mcp`,
`npm run dev:app` or `npm run dev:cli -- <command>`. To try the plugin from your checkout, start
Claude Code with `claude --plugin-dir .`.

The code-card tests run real code, so they need Linux with `bwrap`, Python, Ruby with the
`activesupport`, `activerecord` and `sqlite3` gems, and Chromium or Chrome. CI installs all of it
(`.github/workflows/ci.yml`), so a pull request is checked even if your machine lacks some.

## How the code is laid out

[docs/architecture.md](docs/architecture.md) is the overview; `CLAUDE.md` has the reasons behind
each rule, file by file. The short version:

- Every rule and query lives in `src/core/<domain>/`, entered only through the domain's `index.ts`,
  and a domain imports only lower ones (`__tests__/core/domains.test.ts` checks both).
- The adapters (`src/mcp`, `src/app`, `src/cli`) import only from `src/sdk/index.ts` and translate
  transport. A new capability is a core function, exported from the SDK, then a one-line tool.
- **Tests first.** Each suite gets its own temporary SQLite database (`__tests__/setup.ts`). Import
  `describe`/`it`/`expect` from `"vitest"`.

## Good first contributions

- **A new code-card language** (Go, Rust, Lua, ...): one `case` in `makeRunner`
  (`src/core/exercises/runners.ts`), a harness that writes `{error, cases}` to fd 3, and its tests in
  `__tests__/core/exercises/runners.test.ts`. The existing runners show the pattern.
- **Running on macOS**: code cards need a sandbox; `sandbox-exec` might stand in for bubblewrap.
- **More demo cards** for `srs demo`, kept small enough not to raise the intake warning.
- **Skills for other agents**: the skills in `skills/` are written for Claude Code; a version for
  another MCP client is welcome.
