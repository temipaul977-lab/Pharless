/**
 * npm run site: bundles site/app.ts (the real agent, simulator and explainer) for the browser and
 * writes site/proof.json from the newest evidence/verify-*.json. The site is static: serve site/.
 */
import { build } from "esbuild";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config.js";

const shim = join(ROOT, "site/shims/node.ts");
await build({
  entryPoints: [join(ROOT, "site/app.ts")],
  outfile: join(ROOT, "site/app.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  alias: { "node:fs": shim, "node:path": shim, "node:url": shim, dotenv: shim },
  banner: { js: 'globalThis.process??={env:{},cwd:()=>"/"};' },
  logLevel: "warning",
});

const runs = readdirSync(join(ROOT, "evidence")).filter((f) => /^verify-.*\.json$/.test(f)).sort();
const latest = runs.at(-1);
const proof = latest
  ? { status: "live", file: `evidence/${latest}`, report: JSON.parse(readFileSync(join(ROOT, "evidence", latest), "utf8")) }
  : { status: "waiting" };
const sessions = readdirSync(join(ROOT, "evidence")).filter((f) => /^session-report-.*\.json$/.test(f)).sort();
const lastSession = sessions.at(-1);
if (lastSession && proof.status === "live") {
  const s = JSON.parse(readFileSync(join(ROOT, "evidence", lastSession), "utf8"));
  Object.assign(proof, { session: { file: `evidence/${lastSession}`, summary: s.summary, race: s.steps.filter((x: { id: string }) => x.id.startsWith("C")).map((x: { result: { sent: boolean; reason: string | null }; hash?: string }) => ({ sent: x.result.sent, reason: x.result.reason, hash: x.hash ?? null })) } });
}
writeFileSync(join(ROOT, "site/proof.json"), JSON.stringify(proof, null, 2) + "\n");
console.log(`site/app.js built. Proof: ${latest ?? "waiting for the live run"}.`);
