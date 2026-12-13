# Architecture and internals

What a contributor or an integrator needs; the README covers using it. `CLAUDE.md` holds the reasons
behind each rule, file by file.

## Layers

```
CLI (src/cli)  ───────┐
MCP server (src/mcp) ─┼── SDK (src/sdk/index.ts) ── core (src/core/*) ── Prisma/SQLite
App server (src/app) ─┘
```

- **Core** (`src/core/`) holds every rule and every query: scheduling, pressure, calibration,
  leeches, content rules, exercises, sync.
- **SDK** (`src/sdk/index.ts`) is a facade over the core. It is the only thing the adapters import
  (`__tests__/sdk/boundary.test.ts` fails on a deeper import). A new capability is a core function,
  exported from the SDK, then a one-line adapter method.
- **Adapters** only translate transport:
  - the **MCP server** (`src/mcp/server.ts`), 33 tools over stdio for Claude Code or any MCP client;
  - the **app server** (`src/app/server.ts`), newline-delimited JSON over stdio, for programs;
  - the **admin CLI** (`src/cli/index.ts`): `demo`, `overview`, `load`, `easy-days`, `db:dump`,
    `db:restore`. Nothing that studies or edits cards goes through it.

The installed command (`srs`, also `agentic-spaced-repetition` for npx) is `src/bin.ts`, which only
picks the adapter: `mcp`, `app`, or else the CLI.

The database is `DATABASE_URL` if set. Otherwise a checkout uses `prisma/master.db` (the name stays:
it is data, and a machine that already has one keeps using it), and an installed package uses
`$XDG_DATA_HOME/agentic-spaced-repetition/deck.db` (`~/.local/share/...`), so an update never takes
the deck with it (`defaultDatabaseUrl` in `src/db/client.ts`). Nothing outside this repo opens it.

## Adapters

### MCP server

`srs mcp` (in a checkout: `npm run dev:mcp`). 33 tools over stdio; their descriptions are the
contract, and `__tests__/mcp/server.test.ts` pins the payloads the skills read.

- Sessions: `start_session`, `get_next_card`, `submit_review`, `skip_card`, `adjust_session`,
  `end_session`, `resolve_leech`
- Cards: `create_card`, `get_card`, `update_card`, `delete_card`, `delete_cards`, `list_cards`,
  `search_cards`, `suspend_card`, `unsuspend_card`, `find_similar_cards`, `get_due_cards`
- Code cards: `create_code_card`, `update_code_card`, `check_code_card`, `run_code_card`,
  `reveal_code_card`
- Card notes: `list_card_notes`, `resolve_card_note`
- Decks and stats: `create_deck`, `list_decks`, `get_deck_stats`, `delete_deck`, `get_stats`,
  `check_pressure`, `check_calibration`, `get_session_history`

### App server

```bash
DATABASE_URL=file:/path/to/deck.db srs app      # or, in a checkout: npm run dev:app
```

One long-lived process per client. It prints `{"ready": true}` once, then answers one JSON line per
request: `{"id", "method", "params"}` in, `{"id", "result"}` or `{"id", "error": {"message"}}` out.
Requests run concurrently, so match replies by `id`. Datetimes are ISO-8601 UTC strings. Methods:

- Study loop (Omvida): `startSession`, `nextCard`, `grade`, `review`, `undoReview`, `skip`,
  `endSession`, `resolveLeech`, `runExercise {cardId, answers, hinted?}`, `hintExercise {cardId, answers, previous?}`,
  `revealExercise`
- Free snippets (not cards; omdialog): `runCode {lang, code, timeoutMs?, runId?}` -> `{stdout, stderr, displays?,
  error?: {name, message, traceback?}, durationMs, timedOut, stopped, outputCut}`, `stopRun {runId}` -> `{stopped}`.
  Up to four at once, each its own request (unlike `runExercise`, a newer one does not stop the one before);
  `srs code` serves only these two and opens no database
- Deck: `cards`, `searchCards`, `deleteCard`, `recentlyStudied`, `notes`, `setNote`, `sessions`,
  `overview`, `stamp` (change tokens `{stamp, reviews, notes}` that move when any process edits a card, reviews one or writes a note)
- Plain data for other programs: `cardRecords {ids?, inheritedFrom?, includeSuspended?}`,
  `reviewRecords {cardIds?}`, `tombstones`, `calibration`, `deckOverview`,
  `syncApply {schedules?, reviews?, imports?, deletions?, schedulerOptions?}` (one transaction)

CLAUDE.md has the details and the reasons behind them.

### Admin CLI

```bash
srs demo                         # a small Demo deck to try a session with
srs overview [--pending N]       # pending cards and progress picture, as JSON
srs load [--target N]            # the load check: forecast and advice on New cards/day
srs easy-days [--apply]          # move reviews off Easy Days' reduced days (dry run without --apply)
srs db:dump <file>               # portable SQL dump
srs db:restore <file> [--force]
```

In a checkout, `npm run dev:cli -- <command>` runs the same from source.

## Who uses it

The author's own setup drives everything through this repo's adapters: a Claude Code study workspace
(the MCP server, plus a Python client over the app server for its Anki sync and card-quality gate)
and Omvida, a Quickshell desktop app with a study loop, deck browser and bar widget over the app
server and `srs overview`. Nothing outside this repo opens the database file.

## Behaviour worth knowing

`check_pressure` is the single source of truth for due counts and the verdict, on two axes: review
backlog (due cards excluding state New; warn at 20, pause at 50) and cards added today (warn at 5,
pause at 15). `create_card` is blocked at `pause`; `inheritFrom` splits and `update_card` are always
allowed, and a split of an already-studied card does not count as intake.

`check_calibration` counts reviews with `elapsedDays >= 1`, the first per card per local day, rated
3 or better, and answers `over-difficult`, `calibrated`, `under-difficult` or `low-signal` (fewer
than 50 eligible reviews, or more than 80% of ratings Good).

Leeches: `get_next_card` flags a card at 5 lapses and the next call errors until the card is
rewritten (`update_card`), split (`create_card` with `inheritFrom`, then `delete_card`), deleted, or
kept with `resolve_leech(action: "defer")`.

Deletion is explicit state: `delete_card` writes a `DeletedCard` tombstone, which the Anki sync reads
so a deletion reaches every machine. Card CUIDs must stay stable, since they are the Anki note guids.

