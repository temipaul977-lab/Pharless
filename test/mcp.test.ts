import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function connect() {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/server.ts"],
      env: { ...process.env, PRIVATE_KEY_A: "0x" + "11".repeat(32), PRIVATE_KEY_B: "", PRIVATE_KEY_C: "", ADDRESS_A: "", ADDRESS_B: "0xc6066c521cF7bDDceC884a8CF206911E207F0793", ADDRESS_C: "", GASLESS_ENV_FILE: "" } as Record<string, string>,
    }),
  );
  return client;
}

describe("MCP server", () => {
  it("exposes the five gasless tools and never returns keys", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "gasless_accounts",
        "gasless_explain",
        "gasless_plan",
        "gasless_send",
        "gasless_status",
      ]);
      const r = await client.callTool({ name: "gasless_accounts", arguments: {} });
      const body = (r.content as { text: string }[])[0].text;
      expect(body).toContain("0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"); // address of key 0x11..11
      expect(body).not.toContain("11".repeat(32));
      const accounts = JSON.parse(body).accounts;
      expect(accounts).toEqual([
        { label: "A", address: "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A", canSend: true },
        { label: "B", address: "0xc6066c521cF7bDDceC884a8CF206911E207F0793", canSend: false },
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("rejects a send with no call", async () => {
    const client = await connect();
    try {
      const r = await client.callTool({ name: "gasless_send", arguments: { account: "A" } });
      expect(r.isError).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);
});
