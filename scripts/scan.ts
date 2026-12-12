/**
 * Secret scan: run before every commit (`npm run scan`) and in CI.
 * Fails if any file git would publish contains a private key or recovery phrase.
 *
 *  1. No .env file is tracked (only .env.example), and .env.example has empty key lines.
 *  2. No 32-byte hex value sits next to the words key, secret, mnemonic or seed.
 *  3. No run of 12 or more recovery-phrase (BIP-39) words.
 *  4. If a local .env exists, none of its PRIVATE_KEY values appears anywhere in the repo.
 *     This is the strongest check, and it only runs on your own computer.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { english } from "viem/accounts";
import { ROOT } from "../src/config.js";

const words = new Set(english);
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
  .filter((f) => existsSync(join(ROOT, f)));

const problems: string[] = [];
const flag = (file: string, line: number, why: string) => problems.push(`${file}:${line}  ${why}`);

const localKeys = existsSync(join(ROOT, ".env"))
  ? readFileSync(join(ROOT, ".env"), "utf8")
      .split("\n")
      .map((l) => /^\s*PRIVATE_KEY_\w+\s*=\s*(?:0x)?([0-9a-fA-F]{64})\s*$/.exec(l)?.[1]?.toLowerCase())
      .filter((k): k is string => !!k)
  : [];

// Generated or third-party files full of hashes and constants; they still get checks 1, 3 and 4.
const GENERATED = new Set(["package-lock.json", "site/app.js"]);
const keyWords = /(private|secret|mnemonic|seed|\bkey\b|_key|key_|apikey)/i;
const hex32 = /(?:0x|\b)[0-9a-fA-F]{64}\b/;

for (const file of files) {
  const base = file.split("/").pop()!;
  if (/^\.env(\..+)?$/.test(base) && base !== ".env.example") flag(file, 0, "an .env file must never be committed");
  let text: string;
  try {
    text = readFileSync(join(ROOT, file), "utf8");
  } catch {
    continue;
  }
  if (text.includes("\u0000")) continue; // binary
  const lower = text.toLowerCase();
  for (const k of localKeys) if (lower.includes(k)) flag(file, 0, "contains one of the private keys from your local .env");

  text.split("\n").forEach((line, i) => {
    const n = i + 1;
    if (base === ".env.example" && /^\s*PRIVATE_KEY_\w+\s*=\s*\S/.test(line)) flag(file, n, "PRIVATE_KEY lines in .env.example must stay empty");
    if (!GENERATED.has(file) && keyWords.test(line) && hex32.test(line)) flag(file, n, "a 32-byte hex value next to the word key/secret/seed");
    let run = 0;
    for (const w of line.toLowerCase().split(/[^a-z]+/).filter(Boolean)) {
      run = words.has(w) ? run + 1 : 0;
      if (run >= 12) {
        flag(file, n, "looks like a recovery phrase (12+ BIP-39 words in a row)");
        break;
      }
    }
  });
}

if (problems.length) {
  console.error(`Secret scan FAILED. Fix these before committing:\n${problems.map((p) => "  " + p).join("\n")}`);
  process.exit(1);
}
console.log(`Secret scan passed: ${files.length} files, no keys or recovery phrases${localKeys.length ? `, none of your ${localKeys.length} local keys` : ""}.`);
