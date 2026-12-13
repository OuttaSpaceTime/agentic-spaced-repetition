import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";

/**
 * "The code-only server has no database code" is a claim about what it imports, so this walks what
 * it imports: every relative module reachable from src/app/code-server.ts, and every package. None
 * may be the database client, the full SDK facade (which loads it), or a package that opens a
 * database. A change that drags one in, however indirectly, fails here.
 */

const ROOT = resolve(import.meta.dirname, "../..");
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\1/g;

function graph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    const text = readFileSync(file, "utf-8");
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[2] as string;
      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
        if (!existsSync(target)) throw new Error(`${relative(ROOT, file)} imports ${spec}, which is not a file`);
        queue.push(target);
      } else if (!spec.startsWith("node:")) {
        packages.add(spec);
      }
    }
  }
  return { files, packages };
}

describe("the code-only app server's import graph", () => {
  const { files, packages } = graph(join(ROOT, "src/app/code-server.ts"));
  const names = [...files].map((f) => relative(ROOT, f));

  it("reaches the sandbox (the walk sees what it should)", () => {
    expect(names).toEqual(expect.arrayContaining(["src/app/jsonlines.ts", "src/app/code-handlers.ts", "src/sdk/code.ts", "src/core/exercises/sandbox.ts"]));
  });

  it("has no database module, and not the SDK facade that loads one", () => {
    expect(names.filter((n) => n.startsWith("src/db/") || n === "src/sdk/index.ts" || n.startsWith("src/core/deck/"))).toEqual([]);
  });

  it("imports no package that opens a database or calls a model", () => {
    const forbidden = ["@prisma/client", "prisma", "@prisma/adapter-better-sqlite3", "better-sqlite3", "dotenv", "@anthropic-ai/sdk"];
    expect(forbidden.filter((p) => packages.has(p))).toEqual([]);
  });

  it("sees an import that is there (so an empty answer means something)", () => {
    expect(graph(join(ROOT, "src/app/server.ts")).packages.size + graph(join(ROOT, "src/app/server.ts")).files.size).toBeGreaterThan(files.size);
    expect([...graph(join(ROOT, "src/app/server.ts")).files].map((f) => relative(ROOT, f))).toContain("src/db/client.ts");
  });
});
