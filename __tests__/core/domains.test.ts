import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { dirname, join, normalize, relative, sep } from "path";

/**
 * The core is folders by domain, and each folder's index.ts is its only way in.
 * A file outside a domain (the SDK, another domain) imports `<domain>/index.js`,
 * never a file inside it, so files inside a domain can be renamed, split or
 * merged without touching anything else. Domains import only domains below
 * them, which keeps the graph free of cycles (a cycle through two barrels
 * would make module start-up order matter). The rank is the layering in
 * CLAUDE.md ("Architecture"); a new domain gets a rank here.
 */
const RANK: Record<string, number> = {
  scheduling: 0, // FSRS, days, due, rest days: pure rules
  content: 0, // what a card's text may be: content rules, cloze
  exercises: 1, // code cards: format, runners, sandbox
  deck: 2, // cards, decks, notes, leeches, pressure, embeddings
  claude: 2, // the Claude API calls: grading, hints
  study: 3, // sessions, study ahead, easy days
  sync: 3, // anki-sync's writer, change stamps
  reports: 4, // overview, analytics, calibration
  load: 4, // the load check: measure, forecast, advice
};

const CORE = "src/core";

function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(dir, f));
}

/** Every relative module specifier in a file: static imports, re-exports, dynamic import() and require(), either quote. */
function relativeSpecifiers(source: string): string[] {
  const found: string[] = [];
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'`])(\.{1,2}\/[^"'`]*)\1/g;
  for (const m of source.matchAll(pattern)) found.push(m[2]);
  return found;
}

/** The domain a repo-relative path is in, or null outside src/core/<domain>/. */
function domainOf(path: string): string | null {
  const parts = normalize(path).split(sep);
  return parts[0] === "src" && parts[1] === "core" && parts.length > 3 ? parts[2] : null;
}

/** What a specifier in `file` points at, repo-relative, without the .js. */
function target(file: string, spec: string): string {
  return normalize(join(dirname(file), spec)).replace(/\.js$/, "");
}

const domains = readdirSync(CORE).filter((d) => statSync(join(CORE, d)).isDirectory());

describe("core domains", () => {
  it("every domain has a rank and an index.ts", () => {
    for (const d of domains) {
      expect(RANK[d], `src/core/${d} has no rank in domains.test.ts`).toBeTypeOf("number");
      expect(() => statSync(join(CORE, d, "index.ts")), `src/core/${d}/index.ts`).not.toThrow();
    }
  });

  it("anything outside a domain enters it only through its index.ts", () => {
    for (const file of sources("src")) {
      const own = domainOf(file);
      for (const spec of relativeSpecifiers(readFileSync(file, "utf-8"))) {
        const to = target(file, spec);
        const theirs = domainOf(to + ".ts");
        if (theirs == null || theirs === own) continue;
        expect(relative(join(CORE, theirs), to), `${file} imports ${spec}`).toBe("index");
      }
    }
  });

  it("a domain imports only domains below it", () => {
    for (const d of domains) {
      for (const file of sources(join(CORE, d))) {
        for (const spec of relativeSpecifiers(readFileSync(file, "utf-8"))) {
          const theirs = domainOf(target(file, spec) + ".ts");
          if (theirs == null || theirs === d) continue;
          expect(RANK[theirs], `${file} imports ${theirs}/, which is not below ${d}/`).toBeLessThan(RANK[d]);
        }
      }
    }
  });

  it("a domain's own files import each other directly, not through their index", () => {
    for (const d of domains) {
      for (const file of sources(join(CORE, d))) {
        if (file.endsWith(`${sep}index.ts`)) continue;
        for (const spec of relativeSpecifiers(readFileSync(file, "utf-8"))) {
          expect(target(file, spec), `${file} imports its own index`).not.toBe(join(CORE, d, "index"));
        }
      }
    }
  });
});
