/** npm run site:open: builds the website and serves it at http://localhost:8080 (Ctrl+C to stop). */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { ROOT } from "../src/config.js";

await import("./build-site.js");
const dir = join(ROOT, "site");
const types: Record<string, string> = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const port = Number(process.env.PORT ?? 8080);
createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname)).replace(/^([/\\])+/, "");
  const file = join(dir, path || "index.html");
  if (!file.startsWith(dir) || /[/\\](shims|tsconfig)|\.ts$/.test(file.slice(dir.length))) return void res.writeHead(404).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`Pharless website: http://localhost:${port}  (Ctrl+C to stop)`));
