# Changelog

## Unreleased

- Fixed: a learned card with no earlier review row (from Anki) counted against the day's new-card
  limit, so later sessions brought no new cards.
- Sessions: a repeat (learning or relearning step) now comes before the new cards; a card the
  session introduced still repeats at the end. A new session also takes in the steps falling due
  later the same day, ahead of the new cards.
- App server: a code card's hint names only what is missing, never what to do, and one that says part
  of the hidden answer is asked for again. `hintExercise` now also answers `lowersRating`: false for a
  slip of syntax alone. Pass that as `runExercise`'s `hinted`, so only a gap in understanding (or an
  empty blank) rates a pass Hard.
- Installable from npm: `npx agentic-spaced-repetition mcp` runs the MCP server, `srs app` the app
  server. An installed package keeps its deck in `~/.local/share/agentic-spaced-repetition/deck.db`
  (or `$XDG_DATA_HOME`); a checkout keeps `prisma/master.db`.
- A Claude Code plugin (`srs`) in this repo, with the MCP server and two skills: `/srs:study` and
  `/srs:add-cards`.
- `create_deck` MCP tool: a new deck no longer needs a database tool outside the server.
- `srs demo` adds a small Demo deck: two plain cards, two code cards.
- `@huggingface/transformers` is an optional dependency: duplicate detection by meaning is skipped
  where it can't install, and word overlap still runs.
- Fixed: Postgres code cards crashed on Node 22 and 24.
- App server: `runCode {lang, code, timeoutMs?, runId?}` runs a free snippet, not a card, in the code
  cards' sandbox and answers `{stdout, stderr, displays?, error?, durationMs, timedOut, stopped,
  outputCut}`; `stopRun {runId}` stops one. Up to four run at once (more is refused). Additive: no
  existing method changed. For programs that run code that is not a card (omdialog's code cells).
- `srs code` (`src/app/code-server.ts`): the app server's `runCode` and `stopRun` alone, with no deck,
  so a program that only runs code cannot reach `master.db`: no database module is in its import graph.
  A run stopped before its sandbox exists never starts, and ending the server removes the folders and
  kills the sandboxes of runs in flight.

## 0.1.0

The engine as it grew up in the author's own setup (as `flashcard-mcp`): FSRS-6 scheduling, the MCP
server, the JSON-lines app server, code cards in six languages, LLM grading, pressure, calibration,
leeches, the load check and Anki sync support.
