#!/usr/bin/env node

/**
 * The installed command (`srs`, and the package's own name for npx). It picks
 * an adapter and nothing else: `mcp` and `app` start those servers, everything
 * else is the admin CLI. It sits above the three adapters so that none of them
 * imports another (__tests__/sdk/boundary.test.ts).
 */
async function run(command: string | undefined): Promise<void> {
  if (command === "mcp") return (await import("./mcp/server.js")).runMcpServer();
  if (command === "app") return (await import("./app/server.js")).runAppServer();
  await import("./cli/index.js");
}

run(process.argv[2]).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
