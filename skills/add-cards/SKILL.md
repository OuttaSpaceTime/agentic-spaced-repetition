---
name: add-cards
description: "Turn a topic, a page or a paragraph into 2-3 sharp spaced-repetition flashcards: Claude checks the deck's load and existing cards, suggests ready cards, the user picks, and only the picked ones are created. Writes code cards (answered by running them) when the topic is how code behaves. Use when the user wants to add, create or make flashcards or cards on something."
---

# /srs:add-cards: suggest, pick, create

Two messages: Claude's suggestions, then the creation report. Every card that enters the deck was
picked by the user, passed the duplicate check and meets the content rules. Fewer, sharper cards beat
more cards.

Every tool below belongs to the `srs` MCP server (agentic-spaced-repetition).

```
/srs:add-cards                         ask for the topic in one line
/srs:add-cards <topic>                 cards on a topic
/srs:add-cards <topic> in <deck>       into that deck
/srs:add-cards <url>                   cards from a page (fetch it first)
/srs:add-cards <a paragraph>           cards from the text's key ideas
```

## 1. Check the load first

`check_pressure`, before anything else:

- `ok`: one line, `Pressure: ok.`, and go on.
- `warn`: the counts and reasons in one line, then ask whether to add cards anyway; on yes, suggest
  at most 2. A deck that grows faster than it is reviewed is how people quit spaced repetition.
- `pause`: the server refuses new cards. Say so with the `clearance` numbers and stop. Fixing an
  existing card (`update_card`) still works.

## 2. Groundwork, silently

In one turn: `list_decks` (pick the deck that already holds the topic; if none fits, `create_deck`
with a short name) and `find_similar_cards` on the topic. Then, for each draft:

1. **One claim per card.** List the claims worth remembering first: a named subject, exactly one
   assertion, the conditions it holds under. One card per claim. A claim with an "and" is two.
2. **Judgment over definitions.** Prefer "Two URLs differ only in port. Same origin or not, and why?"
   over "What is an origin?". A concrete front (a scenario, a snippet, a value) with a transferable
   answer is the strongest card. Name the role, not the product ("the identity provider", not a vendor).
3. **Breadth first.** The most general idea of a topic comes before its specifics, which stay a
   lookup until asked for.
4. **`find_similar_cards`** on each draft's front and back. Drop it above 80% similarity. Between 50%
   and 80%, keep it only with a line naming the close card.

## 3. Suggest, in one message

A line on existing coverage if there is any, then the numbered drafts, rendered (never raw HTML):

> **1. Two URLs differ only in port. Under the same-origin policy, are they the same origin?**
> No. An origin is scheme, host and port, so a different port is a different origin.
> *#web #security*
>
> Pick (`1,3`), edit (`2: shorter`), `all` or `none`.

Default to 2-3 suggestions, never more than 5.

## 4. Create and report

`create_card` for each picked card (deck id, front, back, tags as an array), one after another. If a
card is derived from an existing one (a split or a rewording of a card with reviews), pass
`inheritFrom` with the original's id so it keeps its schedule, then `delete_card` the original. Report
in one or two lines: how many, and each front in short. A rejected write names the rule and the fix:
shorten or split, never rephrase just to slip past it.

## The content rules (the server enforces them)

- **Simple HTML only**: `<br>`, `<code>`, `<pre><code>`, `<b>`, `<i>`, `<ul>`/`<ol>`/`<li>`; literal
  angle brackets as `&lt;` `&gt;`. No markdown, no bare newlines, no em dashes.
- **The back**: at most 150 visible characters and 3 sentences (markup is free). The shortest correct
  answer to this front, and stop: no restated question, no summary, nothing the front didn't ask.
- **The front**: exactly one question, with only one defensible answer without seeing the back. Fronts
  have no length limit, so a scenario is welcome.
- **No clozes** (`{{c1::...}}`) on plain cards: only code cards have them.

## Code cards

When what is learned is how code behaves and running it can tell right from wrong, suggest a code card.
Read `references/code-cards.md` first. In short: prefer predicting surprising output and
find-the-bug over blanks that test spelling; draft with `check_code_card` (it runs the solution and
shows what each case really gives) and show only a draft that passes; create with `create_code_card`.
