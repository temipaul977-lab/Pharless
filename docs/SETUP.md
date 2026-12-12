# Setup

## 1. Install

You need Node.js 20 or newer and Git.

```bash
git clone https://github.com/temipaul977-lab/gaslessmcp
cd gaslessmcp
npm ci
npm test
```

## 2. Test accounts

Use three fresh test accounts, never a wallet with real funds:

- **A**: has a ChallengeSponsor budget. Used for experiments.
- **B**: has its own budget. Kept clean for the control transaction.
- **C**: no budget. Used for the unauthorized-request checks.

The organizers grant budgets to A and B. Each address must be activated by receiving a little PHRS once. Check with:

```bash
npm run cli -- status 0xYourAddress
```

## 3. Keys

```bash
cp .env.example .env
```

Open `.env` in a text editor and paste each private key after `PRIVATE_KEY_A=`, `PRIVATE_KEY_B=` and `PRIVATE_KEY_C=`. In MetaMask: account menu → Account details → Show private key.

`.env` stays on your computer: git ignores it, and GaslessMCP never sends keys to the agent or writes them to evidence files. Never paste a key into a chat, issue or form.

## 4. Try it

```bash
npm run cli -- accounts
npm run cli -- status A
npm run cli -- plan A
npm run cli -- send A --run 1              # dry run
npm run cli -- send A --run 1 --broadcast  # sends one sponsored action
```

## 5. Connect an AI assistant

Claude Desktop: Settings → Developer → Edit Config, then add the block that `npx -y github:temipaul977-lab/gaslessmcp config` prints, with the full path to your `.env` in `GASLESS_ENV_FILE`. On Windows use forward slashes, for example `C:/Users/you/gasless/.env`. Restart Claude Desktop.

From a clone instead of npx: use `"command": "node"` and `"args": ["/full/path/to/gaslessmcp/bin/gaslessmcp.mjs", "mcp"]`. The `.env` in the clone is found automatically.

Claude Code: `claude mcp add gasless -- node /full/path/to/gaslessmcp/bin/gaslessmcp.mjs mcp`
