# Code cards

A code card is answered by running it, after Execute Program: the code runs in a sandbox (bubblewrap,
no network) and the answer is compared by value, so any equivalent answer passes. Write one when what
is learned is **how code behaves** and running it can tell a right answer from a wrong one. Keep a
plain card for what doesn't run: tradeoffs, why a design was chosen, threat models.

| Prefer | Over |
| --- | --- |
| Predict what surprising code evaluates to | Recall a method name |
| Find the bug: the output shows it, fix the blank | Fill in syntax |
| A contrast (`each` beside `map`, `==` beside `is`) | One API in isolation |
| The concept, breadth first | Version quirks, exact signatures |

## The three kinds

| Kind | The user | Format |
| --- | --- | --- |
| `predict` | reads the code, types what each case's `expr` gives | no blanks; the goals are hidden |
| `fill` | completes the `{{c1::blanks}}` until every `expr` equals its `goal` | goals shown |
| `compose` | the same with bigger pieces: a whole function body | a multi-line blank is a block |

```json
{
  "kind": "fill",
  "lang": "python",
  "brief": "Keep the even numbers, squared.",
  "source": "def even_squares(xs):\n    return [{{c1::x * x for x in xs if x % 2 == 0}}]",
  "cases": [
    { "expr": "even_squares([1, 2, 3, 4])", "goal": "[4, 16]" },
    { "expr": "even_squares([3])", "goal": "[]" }
  ],
  "explain": "The <code>if</code> filters before the expression maps."
}
```

- **`brief`**: what to solve, one or two sentences of simple HTML, without the answer.
- **`source`**: as little code as the idea needs, one screen at most.
- **`setup`** (optional): hidden code run before `source`: plumbing only (an import, a connection, a
  table). Anything the answer depends on stays in `source`, where it can be read.
- **`cases`**: each `goal` is an expression in the card's language, compared the language's own way.
  A good second case catches the tempting wrong answer. On a `predict` card a goal can also be
  `error` (the case raises) or, in TypeScript, `type error` (the compiler refuses it).
- **`explain`**: the one-clause why, shown once it is over. Same limits as a card's back.
- **Blanks** are always `c1`.
- **`lang`**: `ruby`, `python`, `javascript`, `typescript` (checked by `tsc --strict` first),
  `postgres` (PGlite: each case's `expr` is a query, its goal the rows as `[[1, "ada"]]`), `html`
  (Chromium: cases are JavaScript in the page, with `box(selector)` and `css(selector, property)`).
  Ruby and Python need those interpreters on the machine; HTML needs Chromium or Chrome.

## Check it, don't trust it

1. **`check_code_card`** while drafting. It saves nothing; it runs the solution and returns what each
   case really gives and the `problems` that would refuse it. Read the real values before showing a
   draft: a surprise there is either the card's best idea or a mistake.
2. **`create_code_card`** makes the same checks and refuses a solution that fails, one that passes with
   every blank empty, or one whose two runs differ.

Show a draft as its code with blanks and goals, rendered, and name its kind; never raw JSON.

## In a review

`run_code_card` with the user's answers (one per blank, or one per case on `predict`). Wrong tries cost
nothing; a pass rates Good. Giving up is `reveal_code_card`, which shows the solution and rates Again.
Pass the `rating` either returns to `submit_review`.

A card keeps its kind for life: to change a plain card into a code card, create the new one with
`inheritFrom` and delete the old.
