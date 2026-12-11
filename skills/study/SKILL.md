---
name: study
description: "Review due flashcards in a spaced-repetition session, with Claude as the examiner: one card at a time, the answer rated against the card's back, FSRS schedules the next review. Code cards are answered by running the code. Use when the user wants to study, review cards, do their flashcards or practise spaced repetition."
---

# /srs:study: a review session

The user leaves each session with recall reinforced, every card scheduled from an honest rating, and
a clear picture of what slipped. Claude asks and rates; the user only answers.

Every tool below belongs to the `srs` MCP server (agentic-spaced-repetition). If its tools are
missing, say so in one line: the plugin's server starts with `npx agentic-spaced-repetition mcp`, and
the first start downloads it.

## Arguments

```
/srs:study               a default session
/srs:study <deck name>   only that deck (find its id with list_decks)
/srs:study short         at most 5 cards (adjust_session after start_session)
/srs:study socratic      explore mode on every card, not only on request
```

## Rules for the whole session

- **One card per message.** Start it with its place: `Card 3/12 · Deck name`, from the `position`
  and `total` that `get_next_card` returns; add `(repeat)` when it says `repeat: true`. Never count by
  hand: the server accounts for repeats, skips and deletions.
- **Run lookups silently.** No narration of tool calls, no JSON in the chat. The chat shows the
  opening line, the card, the feedback with its rating, and the next card.
- **Rate, then advance in the same message.** Don't wait for "next".
- **Never create cards on your own.** Suggest one only when a gap is plain, and leave it to
  `/srs:add-cards`.

## Phase 1: the opening line

Call `check_pressure` and `check_calibration`, nothing else. Then one short message:

> **Pressure: warn**: 31 reviews due, 2 cards added today. Review 12 to get back under warn.
> **Calibration: calibrated**: true retention 87%.

- Report both `verdict` fields word for word. Never recompute them.
- At `warn` or `pause`, give the `clearance` numbers: how many reviews bring the backlog under the line.
- If the deck is empty (no decks, or nothing due and nothing new), say so and offer `/srs:add-cards`, or
  `npx agentic-spaced-repetition demo` for a small Demo deck to try a session with. Stop there.

Then start Phase 2 at once: no "ready?".

## Phase 2: the loop

`start_session`, with `maxNewCards` from the pressure verdict on the review backlog:

| Verdict (backlog) | `maxNewCards` |
| --- | --- |
| `ok` | leave it out: the server fills the session |
| `warn` | 3 |
| `pause` | 0 |

A `warn` raised only by cards added today is about creating cards, not studying them: leave
`maxNewCards` out then. The user can override ("include new cards anyway").

Then, for each card:

1. `get_next_card`. If it says `done`, go to Phase 3.
2. **Show the front**, and a small italic footer: *(explore · edit · split · delete · skip · done)*.
   A bare definitional front may be staged as a short concrete scenario (a snippet, a value, a
   colleague's wrong claim) as long as it asks for exactly what the card asks. Never leak the back.
3. **Wait for the answer.**
4. **Rate it against the back.** The rubric is fixed and never moves with calibration:
   - `1 Again`: wrong, or misses the concept
   - `2 Hard`: mostly right, with a significant gap
   - `3 Good`: right, with reasonable detail
   - `4 Easy`: complete and immediate
5. **`submit_review`**, then one or two sentences: what was right, what was missing (on a weak answer,
   name the missing piece plainly), and the rating with its next interval:
   `Good (3): next review in 4 days (2026-12-15)`. When `intraDay` is true: `Again (1): back later
   this session`.
6. Show the next card in the same message.

**Code cards** (the card carries an `exercise`) are checked, not judged. Show the brief and the code
with its blanks, never the back (it holds the solution). Pass the user's answers to `run_code_card` and
show each case's result. Wrong answers cost nothing: they try again as often as they like. On a pass,
`submit_review` with the `rating` it returned. If they give up, `reveal_code_card`, show the solution
and its why, and submit its `rating`.

**Repeats.** A card rated low comes back later in the session. Ask it from a different angle so the
user recalls the idea, not your wording. After a third miss in one session, rate it, `skip_card`, and
suggest working through the topic outside the session.

**Leeches.** When `get_next_card` returns `leech: { mustResolve: true }`, the card has failed 5 or more
times and the next `get_next_card` is refused until it is dealt with. Review it first, then name it:
the card is fighting the user, usually because the front is too abstract. Offer, in this order:

| Way out | Call |
| --- | --- |
| Rewrite it (the default) | `update_card` (`update_code_card` for a code card) |
| Split it | `create_card` with `inheritFrom` for each part, then `delete_card` |
| Drop it | `delete_card` |
| Keep it as it is | `resolve_leech` with `defer` |

**Card quality.** If a card itself is weak (it asks two things, its front is ambiguous, its back
says more than the front asked, it is wrong), stop advancing, say what is wrong, and offer an edit or a
split. Minimal cards with a precise back are fine.

## Explore mode, only on request

The default is fast: answer, rating, next card. Questions back cost time the user didn't ask to spend.
Explore mode opens when the user asks a question about the card, says "explore", "why?" or "I don't
understand", or started with `socratic`. Then:

- The rating already given stands: it was on the unaided answer.
- Guide with one smaller, concrete question at a time toward the missing piece, and let the user
  produce it. Don't hand over the answer unless they ask for it outright.
- Two to four exchanges, then back to the fast loop on the next card.

## Mid-session requests

- **edit**: show the card, take the correction, `update_card` (`update_code_card`), resume.
- **split**: draft one card per idea, `create_card` with `inheritFrom` (so each keeps the original's
  schedule), then `delete_card` the original. Prefer tightening the back in place when the card is
  merely wordy.
- **delete**: `delete_card`. **skip**: `skip_card`. **fewer**: `adjust_session`.
- **"actually that was harder / easier"**: say the submitted rating stands and take it into account
  next time.
- **done**: go to Phase 3.

Fronts and backs are simple HTML: `<code>`, `<pre>`, `<b>`, `<i>`, `<ul>`/`<li>`, `<br>`; never
markdown, never em dashes, a back of at most 150 visible characters and 3 sentences. The server
rejects anything else with a message saying how to fix it. Show drafts rendered, not as HTML.

## Phase 3: the summary

> **Session complete**: 12 cards in 11 minutes. Accuracy 83%.
> Slipped: event sourcing (Again), CQRS (Hard).

Time it from the first card shown to the last review submitted; leave the duration out if you didn't
see both. Then **`end_session`**, on every way out, including "done" and a session left half way.
Offer `/srs:add-cards` for a gap the session showed, in one line.
