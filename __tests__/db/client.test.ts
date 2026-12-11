import { describe, it, expect } from "vitest";
import { join } from "path";
import { defaultDatabaseUrl } from "../../src/db/client.js";

describe("defaultDatabaseUrl", () => {
  it("keeps a checkout's deck in its prisma folder", () => {
    expect(defaultDatabaseUrl("/home/me/code/agentic-spaced-repetition/", {})).toBe("file:./prisma/master.db");
  });

  it("puts an installed package's deck in the user's data folder, not inside the package", () => {
    const root = "/home/me/.npm/_npx/abc/node_modules/agentic-spaced-repetition/";
    expect(defaultDatabaseUrl(root, { HOME: "/home/me" })).toBe(
      `file:${join("/home/me", ".local", "share", "agentic-spaced-repetition", "deck.db")}`
    );
    expect(defaultDatabaseUrl(root, { HOME: "/home/me", XDG_DATA_HOME: "/data" })).toBe(
      `file:${join("/data", "agentic-spaced-repetition", "deck.db")}`
    );
  });
});
