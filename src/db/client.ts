import { mkdirSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, resolve, sep } from "path";
import { PrismaClient } from "@prisma/client";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

export { ROOT } from "../root.js";
import { ROOT } from "../root.js";

let prisma: PrismaClient | undefined;
const clientUrls = new WeakMap<PrismaClient, string>();

/**
 * The database's `file:` URL: DATABASE_URL, else `defaultDatabaseUrl()`. A
 * relative path is taken from the repo root, as prisma.config.ts does, never
 * from the working directory, so a process started elsewhere opens the same deck.
 */
export function databaseUrl(): string {
  return absoluteFileUrl(process.env["DATABASE_URL"] ?? defaultDatabaseUrl());
}

/**
 * Where the deck lives when DATABASE_URL names none. A checkout keeps it in its
 * prisma folder, as it always has. A package installed from npm (its root inside
 * a node_modules, the npx cache's included) keeps it in the user's data folder
 * instead, `$XDG_DATA_HOME/agentic-spaced-repetition/deck.db` (default
 * `~/.local/share`), so an update or a cleared npx cache never takes it along.
 */
export function defaultDatabaseUrl(root: string = ROOT, env: NodeJS.ProcessEnv = process.env): string {
  if (!root.split(sep).includes("node_modules")) return "file:./prisma/master.db";
  const data = env["XDG_DATA_HOME"] ?? join(env["HOME"] ?? homedir(), ".local", "share");
  return `file:${join(data, "agentic-spaced-repetition", "deck.db")}`;
}

/** The database file `databaseUrl()` names. */
export function databaseFile(): string {
  return databaseUrl().slice("file:".length);
}

function absoluteFileUrl(url: string): string {
  if (!url.startsWith("file:")) return url;
  const path = url.slice("file:".length);
  return isAbsolute(path) ? url : `file:${resolve(ROOT, path)}`;
}

export function createClient(url: string = databaseUrl()): PrismaClient {
  const dbUrl = absoluteFileUrl(url);
  // SQLite makes the file but not its folder: a first start in a fresh data folder needs it.
  if (dbUrl.startsWith("file:")) mkdirSync(dirname(dbUrl.slice("file:".length)), { recursive: true });
  const client = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl }) });
  clientUrls.set(client, dbUrl);
  return client;
}

/** The URL a client was created with, so a schema push targets the file it reads. */
export function clientUrl(db: PrismaClient): string {
  return clientUrls.get(db) ?? databaseUrl();
}

export function getDb(): PrismaClient {
  prisma ??= createClient();
  return prisma;
}

export function setDb(client: PrismaClient): void {
  prisma = client;
}
