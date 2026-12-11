# Changelog

## Unreleased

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

## 0.1.0

The engine as it grew up in the author's own setup (as `flashcard-mcp`): FSRS-6 scheduling, the MCP
server, the JSON-lines app server, code cards in six languages, LLM grading, pressure, calibration,
leeches, the load check and Anki sync support.
