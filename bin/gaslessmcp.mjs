#!/usr/bin/env node
// One entry point for npx:  npx -y github:temipaul977-lab/gaslessmcp <command>
//   mcp      start the MCP server on stdio (what Claude, Cursor and other agents launch)
//   demo     the whole story offline in five seconds, no keys or network
//   config   print the JSON to paste into an MCP client's config
//   anything else goes to the CLI (accounts, status, plan, send, explain)
import { register } from "tsx/esm/api";
import { fileURLToPath } from "node:url";

register();
const [cmd] = process.argv.slice(2);
const here = (p) => new URL(p, import.meta.url).href;

if (cmd === "mcp") {
  process.argv.splice(2, 1);
  await import(here("../src/server.ts"));
} else if (cmd === "demo") {
  await import(here("../src/demo.ts"));
} else if (cmd === "config") {
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          gasless: {
            command: "npx",
            args: ["-y", "github:temipaul977-lab/gaslessmcp", "mcp"],
            env: { GASLESS_ENV_FILE: "<full path to your .env, e.g. " + envFile + ">" },
          },
        },
      },
      null,
      2,
    ),
  );
} else {
  await import(here("../src/cli.ts"));
}
