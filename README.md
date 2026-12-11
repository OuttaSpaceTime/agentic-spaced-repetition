# agentic-spaced-repetition

[![CI](https://github.com/OuttaSpaceTime/agentic-spaced-repetition/actions/workflows/ci.yml/badge.svg)](https://github.com/OuttaSpaceTime/agentic-spaced-repetition/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agentic-spaced-repetition)](https://www.npmjs.com/package/agentic-spaced-repetition)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Spaced repetition you do with your AI agent.** Claude (or any MCP client) asks you the cards that
are due, rates your answers against the card's back, and an FSRS scheduler decides when you see each
one again. Code cards are answered by *running* your answer in a sandbox, like Execute Program. The
deck is a local SQLite file, and its scheduling matches Anki's, so the same deck can be reviewed in Anki.

![A /srs:study session: a wrong answer is rated Again, then a code card is failed once and passed](docs/demo.gif)

<sub>From a real session on the demo deck, trimmed.</sub>

## Why an engine for agents

An LLM is a good examiner but a bad scheduler, and a flashcard app is the opposite. This puts the
scheduling, the rules and the memory in a server, and lets the agent do the talking:

- **FSRS-6 scheduling** (`ts-fsrs`) with Anki's learning steps, desired retention and weights.
- **Code cards** in Python, JavaScript, TypeScript, Ruby, SQL (Postgres via PGlite) and HTML/CSS
  (Chromium): predict the output, fill the blank, or write the function. Answers are compared by
  value in a real interpreter, so any equivalent answer passes. A card whose solution fails is refused
  when it is written.
- **Guardrails against overload**, the usual way people quit spaced repetition: the server reports a
  review backlog and today's intake as `ok`, `warn` or `pause`, and refuses new cards at `pause`.
- **Honest difficulty.** `check_calibration` measures true retention against an 80-90% band, so the
  agent tunes *how* it asks, never *what counts as correct*.
- **Leeches are enforced**: a card that keeps failing blocks the session until it is rewritten,
  split, deleted or explicitly kept.
- **Write-time content rules**: one question per front, short answers, HTML that Anki renders. A card
  that breaks them is rejected with a message saying how to fix it.
- **Duplicate detection** by word overlap and by meaning (local embeddings, optional).

## Quick start

You need Node.js 22 or newer.

### Claude Code (plugin)

```
/plugin install srs --marketplace OuttaSpaceTime/agentic-spaced-repetition
```

On Claude Code older than 2.1.275, add the marketplace first:
`/plugin marketplace add OuttaSpaceTime/agentic-spaced-repetition`, then `/plugin install srs@agentic-spaced-repetition`.

This adds the MCP server and two skills:

- **`/srs:study`**: a review session, one card at a time, rated by Claude.
- **`/srs:add-cards <topic>`**: Claude suggests 2-3 sharp cards on a topic, a page or a paragraph;
  you pick, and only those are created.

Want something to try first? Add a small demo deck (two plain cards, two code cards), then run `/srs:study`:

```bash
npx agentic-spaced-repetition demo
```

### Any other MCP client

```json
{
  "mcpServers": {
    "srs": {
      "command": "npx",
      "args": ["-y", "agentic-spaced-repetition", "mcp"]
    }
  }
}
```

Or with Claude Code without the plugin: `claude mcp add srs -- npx -y agentic-spaced-repetition mcp`.
The server's tool descriptions say how to use each tool; the skills in [`skills/`](skills/) show a
complete study loop you can adapt to your own agent.

### Where your deck lives

`~/.local/share/agentic-spaced-repetition/deck.db` (or under `$XDG_DATA_HOME`). Set `DATABASE_URL`
(`file:/path/to/deck.db`) to keep it elsewhere. Back it up with `npx agentic-spaced-repetition db:dump deck.sql`.

### Requirements for code cards

Code cards run in [bubblewrap](https://github.com/containers/bubblewrap) (no network, read-only
system), so they need **Linux with `bwrap` installed**. JavaScript, TypeScript and SQL need nothing
else; Python and Ruby use the interpreters on your machine; HTML cards use Chromium or Chrome.
Without a sandbox, everything except code cards still works. The first duplicate check downloads a
small embedding model; set `FLASHCARD_EMBEDDINGS=off` to skip it.

## How a session works

1. **Pressure and calibration.** The agent reads the backlog and your measured retention first.
2. **The session.** Due reviews first (30 by default), then new cards fill the rest, fewer when the
   backlog is high.
3. **Each card.** You answer; the agent rates it Again, Hard, Good or Easy against the back with a
   fixed rubric, and says in a sentence what was missing. Ask "why?" and it switches to guided
   questions for that card. Cards rated low come back later in the session.
4. **The summary.** Accuracy, what slipped, and the session is closed.

## More

- [docs/architecture.md](docs/architecture.md): the layers, all MCP tools, the JSON-lines app server
  for programs, the admin CLI, and the behaviour worth knowing.
- [CONTRIBUTING.md](CONTRIBUTING.md): setting up a checkout, the test-first workflow, and good first
  contributions (a new code-card language is a self-contained one).
- [CHANGELOG.md](CHANGELOG.md).

## License

MIT, see [LICENSE](LICENSE).
