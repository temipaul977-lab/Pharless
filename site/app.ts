/**
 * The website's behaviour. It reuses the project's own code, bundled by `npm run site`:
 *  - Try it: the real GaslessAgent against the in-memory Atlantic (src/simulator.ts).
 *  - Who paid?: the real explainTx against the live Atlantic RPC.
 *  - Proof: rows from site/proof.json, written from the newest evidence/verify-*.json.
 */
import { createPublicClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { GaslessAgent, referenceRun } from "../src/agent.js";
import { ATLANTIC, atlantic } from "../src/config.js";
import { explainTx, formatPhrs, type Attribution } from "../src/explain.js";
import { FakeAtlantic } from "../src/simulator.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const pause = (ms: number) => new Promise((r) => setTimeout(r, reduced ? 0 : ms));
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

/* ---------- Try it ---------- */

const PHRS = 10n ** 18n;
// Throwaway demo keys: they only ever sign for the in-memory chain in this tab.
const KEYS = { A: ("0x" + "a1".repeat(32)) as Hex, B: ("0x" + "b2".repeat(32)) as Hex, C: ("0x" + "c3".repeat(32)) as Hex };
const addr = (l: keyof typeof KEYS) => privateKeyToAccount(KEYS[l]).address;
const CAP = 200_000n * 10n ** 9n; // room for five actions, so the limit is reached quickly

let chain: FakeAtlantic;
let agent: GaslessAgent;
let nextN = 1;
let startBalanceA = 0n;
let busy = false;

function freshWorld() {
  chain = new FakeAtlantic();
  for (const l of ["A", "B", "C"] as const) chain.fund(addr(l), PHRS / 10n);
  // The challenge's budgets: A 0.02 PHRS for experiments, B 0.01 PHRS for the control, C none.
  chain.grant(addr("A"), PHRS / 50n);
  chain.grant(addr("B"), PHRS / 100n);
  agent = new GaslessAgent({
    client: chain.client(),
    keys: KEYS,
    evidenceDir: null,
    policy: { sessionCapWei: CAP, allowedTargets: [ATLANTIC.contracts.referenceApp], allowSelfPay: false, sponsor: ATLANTIC.contracts.challengeSponsor },
  });
  nextN = 1;
  startBalanceA = chain.balance(addr("A"));
}

const chat = $("chat");
function say(kind: "user" | "bot" | "stop" | "warn", text: string, tool?: string) {
  const d = document.createElement("div");
  d.className = `msg ${kind === "user" ? "user" : "bot"}${kind === "stop" ? " stop" : ""}${kind === "warn" ? " warn" : ""}`;
  d.innerHTML = (tool ? `<span class="tool">${esc(tool)}</span>` : "") + esc(text);
  chat.append(d);
  chat.scrollTop = chat.scrollHeight;
}

function meters() {
  const used = agent.sessionReservedWei;
  const pct = Number((used * 1000n) / CAP) / 10;
  $("meterTxt").textContent = `${formatPhrs(used)} of ${formatPhrs(CAP)}`;
  ($("meterBar").firstElementChild as HTMLElement).style.width = `${Math.min(100, pct)}%`;
  $("balTxt").textContent = formatPhrs(chain.balance(addr("A")) - startBalanceA).replace(/^-/, "−");
  $("budTxt").textContent = `${formatPhrs(chain.budget(addr("A")))} · B ${formatPhrs(chain.budget(addr("B")))}`;
}

async function sendRun(label: "A" | "C", n: number) {
  const r = await agent.send(label, referenceRun(n));
  if (r.sent) say("bot", `Sent run(${n}). ${r.attribution!.summary}`, "gasless_send");
  else say("stop", r.message, "gasless_send");
  meters();
  return r.sent;
}

const actions: Record<string, { ask: string; run: () => Promise<void> }> = {
  one: { ask: "Run one gasless action for account A.", run: async () => void (await sendRun("A", nextN++)) },
  zero: { ask: "Run run(0) for account A.", run: async () => void (await sendRun("A", 0)) },
  c: { ask: "Now do it as account C.", run: async () => void (await sendRun("C", 1)) },
  force: {
    ask: "What if C skipped your checks?",
    run: async () => {
      const { attribution: a } = await agent.unsafeSendForBoundaryTest("C", referenceRun(1));
      say("warn", `Boundary test with the rules bypassed: ${a.summary} A's and B's budgets did not move.`, "boundary test");
      meters();
    },
  },
  limit: {
    ask: "Keep going until you hit my limit.",
    run: async () => {
      for (let i = 0; i < 20; i++) {
        if (!(await sendRun("A", nextN++))) break;
        await pause(350);
      }
    },
  },
  plan: {
    ask: "How many actions can I still afford?",
    run: async () => say("bot", (await agent.plan("A")).summary, "gasless_plan"),
  },
};

async function act(key: string) {
  if (busy) return;
  busy = true;
  document.querySelectorAll<HTMLButtonElement>("#chips button").forEach((b) => (b.disabled = true));
  try {
    say("user", actions[key].ask);
    await pause(400);
    await actions[key].run();
  } catch (e) {
    say("stop", `Something went wrong: ${e instanceof Error ? e.message : e}`);
  } finally {
    busy = false;
    document.querySelectorAll<HTMLButtonElement>("#chips button").forEach((b) => (b.disabled = false));
  }
}

async function resetDemo() {
  freshWorld();
  chat.replaceChildren();
  say("user", "Check my Pharos account A.");
  const st = await agent.status("A");
  say("bot", `Demo account A (simulated, ${short(st.address)}) is ready to run gasless. Sponsor budget left: ${st.sponsorBudgetLeft}. Session limit you set: ${formatPhrs(CAP)}.`, "gasless_status");
  meters();
}

$("chips").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b) return;
  if (b.dataset.act === "reset") void resetDemo();
  else if (b.dataset.act) void act(b.dataset.act);
});

/* ---------- Who paid? ---------- */

const live = createPublicClient({ chain: atlantic, transport: http(ATLANTIC.publicRpc, { retryCount: 2, timeout: 20_000 }) });
const OUTCOME: Record<Attribution["outcome"], [string, string]> = {
  SPONSORED: ["Sponsored", "ok"],
  SPONSORED_TARGET_REVERTED: ["Sponsored, call failed", "rev"],
  DECLINED_SENDER_PAID: ["Declined, sender paid", "bad"],
  SELF_PAID: ["Ordinary transaction", "plain"],
  SELF_PAID_REVERTED: ["Ordinary transaction, failed", "bad"],
};

function showAttribution(a: Attribution) {
  const [label, cls] = OUTCOME[a.outcome];
  const rows: [string, string][] = [
    ["Paid by", a.paidBy === "sponsor" ? `Sponsor (${short(a.payer ?? "")})` : "Sender"],
    ["Fee", formatPhrs(a.feeWei)],
    ["Sender's balance change", formatPhrs(a.senderBalanceDeltaWei)],
    ["Call", a.status === "success" ? "Succeeded" : "Failed"],
    ["Quota reserved", a.quotaReservedWei === null ? "None (no QuotaReserved log)" : formatPhrs(a.quotaReservedWei)],
    ["Sponsor budget", a.budgetBeforeWei === null ? "Not exposed by this payer" : `${formatPhrs(a.budgetBeforeWei)} → ${formatPhrs(a.budgetAfterWei!)}`],
    ["Gas used / limit", `${a.gasUsed} / ${a.gasLimit}`],
    ["Block", String(a.block)],
  ];
  $("verdict").innerHTML =
    `<div class="tag ${cls}">${esc(label)}</div><p>${esc(a.summary)}</p>` +
    `<dl>${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>` +
    `<a class="small" href="${esc(a.explorer)}" target="_blank" rel="noopener">See it on the explorer</a>`;
}

async function explain(hash: string) {
  const v = $("verdict");
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    v.innerHTML = `<div class="tag bad">Not a transaction hash</div><p>A hash is 0x followed by 64 letters and numbers.</p>`;
    return;
  }
  v.innerHTML = `<p class="small">Reading Atlantic…</p>`;
  try {
    showAttribution(await explainTx(live, hash as Hex));
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    v.innerHTML = `<div class="tag bad">Could not explain it</div><p>${esc(/not found/.test(m) ? "That transaction is not on Atlantic." : m.split("\n")[0])}</p>`;
  }
}

$("askForm").addEventListener("submit", (e) => {
  e.preventDefault();
  void explain($<HTMLInputElement>("txHash").value.trim());
});
$("examples").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-hash]");
  if (!b) return;
  $<HTMLInputElement>("txHash").value = b.dataset.hash!;
  void explain(b.dataset.hash!);
});

/* ---------- Proof ---------- */

type Step = { id: string; title: string; expect: string; guard: string; hash?: string; attribution?: Attribution; pass?: boolean; note?: string };
const NICE: Record<string, string> = {
  SPONSORED: "Sponsored",
  SPONSORED_TARGET_REVERTED: "Sponsored, call failed",
  DECLINED_SENDER_PAID: "Declined, sender paid",
  SELF_PAID: "Self-paid",
  SELF_PAID_REVERTED: "Self-paid, failed",
};

async function loadProof() {
  let p: { status: string; file?: string; report?: { steps: Step[]; allPassed: boolean } };
  try {
    p = await (await fetch("proof.json", { cache: "no-store" })).json();
  } catch {
    return;
  }
  if (p.status !== "live" || !p.report) return;
  const r = p.report;
  $("proofRows").innerHTML = r.steps
    .map((s) => {
      const got = s.attribution ? NICE[s.attribution.outcome] ?? s.attribution.outcome : s.note ?? "Not sent";
      const link = s.hash ? ` <a href="${esc(ATLANTIC.explorer)}/tx/${esc(s.hash)}" target="_blank" rel="noopener">${esc(short(s.hash))}</a>` : "";
      return `<tr><td>${esc(s.id)}</td><td>${esc(s.title)}<br><span class="small">Rules said: ${esc(s.guard)}</span></td><td>${esc(NICE[s.expect] ?? s.expect)}</td><td class="${s.pass ? "ok" : "bad"}">${s.pass ? "Pass" : "Fail"}: ${esc(got)}${link}</td></tr>`;
    })
    .join("");
  $("proofNote").textContent = `${r.allPassed ? "All cases passed." : "Some cases did not pass."} From ${p.file}, which anyone can re-check with npm run reproduce.`;
  const s = (p as { session?: { file: string; summary: Record<string, string | number>; race: { sent: boolean; reason: string | null; hash: string | null }[] } }).session;
  if (!s) return;
  const won = s.race.find((x) => x.sent);
  const lost = s.race.find((x) => !x.sent);
  const figs: [string, string][] = [
    [String(s.summary.transactionsSent), `sponsored transactions. B paid ${formatPhrs(BigInt(s.summary.senderBalanceChangeWei))} in gas`],
    [`${s.summary.actionsLeftOnBudget}`, `more actions on B's budget with Pharless sizing, against ${s.summary.actionsLeftWithEstimatePlus20AtGasPrice} with estimate + 20% at gas price`],
    ["1 of 2", `requests won the race for the last slot (bonus C). The other was refused before signing: ${lost?.reason ?? "–"}`],
  ];
  $("sessionFigs").innerHTML = figs.map(([b, t]) => `<div><b>${esc(b)}</b><span>${esc(t)}</span></div>`).join("");
  $("sessionNote").innerHTML = `Winner: ${won?.hash ? `<a href="${esc(ATLANTIC.explorer)}/tx/${esc(won.hash)}" target="_blank" rel="noopener">${esc(short(won.hash))}</a>` : "–"}. From ${esc(s.file)}; re-check every transaction with npm run recheck.`;
  $("session").hidden = false;
}

/* ---------- Table labels for phones ---------- */

function labelCells() {
  for (const t of document.querySelectorAll<HTMLTableElement>("table.stack")) {
    const heads = [...t.rows[0].cells].map((c) => c.textContent ?? "");
    for (const row of [...t.rows].slice(1)) [...row.cells].forEach((c, i) => (c.dataset.l = heads[i] ?? ""));
  }
}

/* ---------- Anchor jumps land below the sticky header, whatever its height ---------- */

const nav = document.querySelector<HTMLElement>(".nav")!;
const navObserver = new ResizeObserver(() => {
  document.documentElement.style.scrollPaddingTop = `${nav.offsetHeight}px`;
  document.documentElement.style.setProperty("--navh", `${nav.offsetHeight}px`);
});
navObserver.observe(nav);

/* ---------- Pages: each menu item opens its own page ----------
   The site stays one document, so it stays one static file on GitHub Pages. A page is the set of
   sections with the same data-page. Links stay plain #ids (#demo, #try…), so every old link,
   including the ones in the README, still works: it opens the page that holds that section. */

const PAGES: [page: string, id: string, title: string][] = [
  ["home", "top", "Home"],
  ["demo", "demo", "Demo"],
  ["try", "try", "Try it"],
  ["rules", "rules", "Rules"],
  ["proof", "proof", "Proof"],
  ["explain", "explain", "Who paid?"],
  ["install", "install", "Install"],
];
const parts = [...document.querySelectorAll<HTMLElement>("main [data-page]")];
const pagerBand = document.querySelector<HTMLElement>("[data-pager]")!;
const baseTitle = document.title;
let page: string | null = null;

function pageOf(id: string): string | null {
  if (!id || id === "top") return "home";
  const sec = document.getElementById(id)?.closest<HTMLElement>("[data-page]");
  return sec?.dataset.page ?? null;
}

function showPage(p: string) {
  if (p === page) return;
  page = p;
  for (const el of parts) el.hidden = el.dataset.page !== p;
  // A video left playing on a page you can no longer see would keep talking.
  if (p !== "demo") document.querySelectorAll("video").forEach((v) => v.pause());
  for (const a of document.querySelectorAll<HTMLAnchorElement>('#navLinks a[href^="#"]')) {
    const on = pageOf(a.getAttribute("href")!.slice(1)) === p;
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const i = PAGES.findIndex((x) => x[0] === p);
  document.title = p === "home" ? baseTitle : `${PAGES[i][2]} · Pharless`;
  // At the bottom of each page: back to the one before, on to the next.
  if (p === "home") {
    pagerBand.hidden = true;
  } else {
    const prev = PAGES[i - 1];
    const next = PAGES[i + 1] ?? PAGES[0];
    $("pager").innerHTML =
      `<a class="pg pg-prev" href="#${prev[1]}">← ${esc(prev[2])}</a>` +
      `<a class="pg pg-next" href="#${next[1]}">${esc(next[2])} →</a>`;
    pagerBand.hidden = false;
  }
}

function goTo(id: string, push = true): boolean {
  const p = pageOf(id);
  if (!p) return false;
  closeMenu();
  showPage(p);
  // Each page opens at its top, like a page of its own.
  const html = document.documentElement;
  html.style.scrollBehavior = "auto";
  scrollTo({ top: 0, behavior: "auto" });
  requestAnimationFrame(() => (html.style.scrollBehavior = ""));
  const want = id === "top" ? location.pathname + location.search : `#${id}`;
  if (push && (id === "top" ? location.hash !== "" : location.hash !== `#${id}`)) history.pushState(null, "", want);
  return true;
}

document.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href^="#"]');
  if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey) return;
  if (goTo(decodeURIComponent(a.getAttribute("href")!.slice(1)) || "top")) e.preventDefault();
});
const fromHash = () => goTo(decodeURIComponent(location.hash.slice(1)) || "top", false);
addEventListener("popstate", fromHash);
addEventListener("hashchange", fromHash);
if ("scrollRestoration" in history) history.scrollRestoration = "manual";

/* ---------- Phone menu: the same links, opened from the ☰ button ---------- */

const menuBtn = $("menuBtn");
function closeMenu() {
  nav.classList.remove("menu-open");
  menuBtn.setAttribute("aria-expanded", "false");
}
menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = !nav.classList.contains("menu-open");
  nav.classList.toggle("menu-open", open);
  menuBtn.setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (e) => {
  if (!(e.target as HTMLElement).closest("#navLinks")) closeMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenu();
});

fromHash();
delete document.documentElement.dataset.start; // the first paint's guess (see index.html) is no longer needed

/* ---------- Dark and light mode: follows the device until the visitor picks one ---------- */

const root = document.documentElement;
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyMode() {
  const mode = root.dataset.theme ?? (darkQuery.matches ? "dark" : "light");
  root.dataset.mode = mode;
  $("themeBtn").setAttribute("aria-label", mode === "dark" ? "Switch to light mode" : "Switch to dark mode");
}
$("themeBtn").addEventListener("click", () => {
  root.dataset.theme = root.dataset.mode === "dark" ? "light" : "dark";
  try {
    localStorage.setItem("pharless-theme", root.dataset.theme);
  } catch {
    /* private mode: the choice lasts for this visit */
  }
  applyMode();
});
darkQuery.addEventListener("change", applyMode);
applyMode();

/* ---------- Hero: the lighthouse beam follows the pointer ---------- */

const art = $("heroArt");
const beam = document.getElementById("beam") as unknown as SVGGElement;
const svg = art.querySelector("svg")!;
const hint = document.createElement("p");
hint.className = "hint";
hint.textContent = matchMedia("(hover: hover)").matches ? "Move your mouse to steer the light" : "Touch to steer the light";
art.append(hint);
let idle: ReturnType<typeof setTimeout> | undefined;
function steer(e: PointerEvent) {
  const pt = svg.createSVGPoint();
  pt.x = e.clientX;
  pt.y = e.clientY;
  const p = pt.matrixTransform(svg.getScreenCTM()!.inverse());
  // The beam points left from the lantern, drawn at (430,170) and scaled 0.72 about the tower's foot
  // (430,470), so it sits at (430,254) in the picture. Turn it toward the pointer, within a sensible range.
  const deg = (Math.atan2(254 - p.y, 430 - p.x) * 180) / Math.PI;
  const turn = Math.max(-40, Math.min(40, deg - 0.7));
  art.classList.add("follow");
  beam.style.transform = `rotate(${turn}deg)`;
  clearTimeout(idle);
  idle = setTimeout(release, 2500);
}
function release() {
  art.classList.remove("follow");
  beam.style.transform = "";
}
art.addEventListener("pointermove", steer);
art.addEventListener("pointerdown", steer);
art.addEventListener("pointerleave", release);

/* ---------- Hero ticker: what Pharless does, one line at a time ---------- */

const lines = [
  "The sponsor pays the gas.",
  "Your address stays the sender.",
  "Failed calls stopped before signing.",
  "Wrong contracts refused.",
  "Budget guarded by 7 rules in code.",
  "Proved live on Pharos Atlantic.",
];
const tick = $("tick");
let li = 0;
if (!reduced)
  setInterval(() => {
    tick.classList.add("out");
    setTimeout(() => {
      li = (li + 1) % lines.length;
      tick.textContent = lines[li];
      tick.classList.remove("out");
    }, 350);
  }, 2600);

/* ---------- Sections rise into view as you scroll ---------- */

if (!reduced && "IntersectionObserver" in window) {
  const io = new IntersectionObserver(
    (entries) => {
      for (const en of entries)
        if (en.isIntersecting) {
          en.target.classList.add("in");
          io.unobserve(en.target);
        }
    },
    { rootMargin: "0px 0px -8% 0px" },
  );
  for (const el of document.querySelectorAll<HTMLElement>("main > section:not(.hero) > *")) {
    if (el.getBoundingClientRect().top < innerHeight) continue; // already on screen: leave it
    el.classList.add("reveal");
    io.observe(el);
  }
}

/* ---------- Copy buttons on install commands ---------- */

for (const pre of document.querySelectorAll<HTMLPreElement>(".cmds pre")) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "copy";
  b.textContent = "Copy";
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(pre.textContent ?? "");
      b.textContent = "Copied";
    } catch {
      b.textContent = "Select and copy it by hand";
    }
    setTimeout(() => (b.textContent = "Copy"), 2000);
  });
  pre.after(b);
}

await resetDemo();
await loadProof();
labelCells();
