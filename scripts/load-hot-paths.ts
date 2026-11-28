/**
 * Lasttest der heißen Wege gegen einen Last-Tenant aus scripts/seed-load.ts.
 *
 *   tsx scripts/load-hot-paths.ts prepare   Eigenbestand buchen, Quellenmix rechnen
 *   tsx scripts/load-hot-paths.ts run [weg…] je Weg getrennt messen
 *
 * Erfordert GROSSHANDEL_BASE_URL und LOAD_TENANT_JSON (INHALT der --out-Datei
 * von seed-load.ts, z. B. PowerShell: $env:LOAD_TENANT_JSON = Get-Content <datei> -Raw). Optional: LOAD_CONCURRENCY=20, LOAD_SECONDS=30, LOAD_THINK_MS=0,
 * LOAD_JSON=<datei>.
 *
 * Jeder Weg läuft für sich mit fester Parallelität (Kunden-Wege verteilen sich
 * auf alle Kunden des Tenants). Gemessen wird vom Client aus — die Zahlen
 * enthalten den Netzweg hierher. Kunden-Token werden lokal mit dem JWT-Secret
 * des TEST-Tenants signiert; für echte Tenants gibt es dieses Secret nicht.
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";

const baseUrl = process.env.GROSSHANDEL_BASE_URL ?? "http://127.0.0.1:8787";
const raw = process.env.LOAD_TENANT_JSON;
if (!raw) { console.error("LOAD_TENANT_JSON fehlt (Inhalt der Ausgabe von seed-load.ts --out)."); process.exit(1); }
const T = JSON.parse(raw) as { tenant_id: string; warehouse_id: string; api_key: string; hmac_secret: string; jwt_secret: string; products: number; customers: number };
const C = Number(process.env.LOAD_CONCURRENCY ?? 20);
const SECONDS = Number(process.env.LOAD_SECONDS ?? 30);
// 0 = Stress (jeder virtuelle Kunde feuert sofort wieder); >0 = Denkpause in ms.
const THINK_MS = Number(process.env.LOAD_THINK_MS ?? 0);
const pad = (n: number, w: number) => String(n).padStart(w, "0");
const OWN = Math.floor(T.products * 0.6); // sku 0…OWN-1 mit Eigenbestand, Rest nur beim Lieferanten
const sku = (i: number) => `sku_load_${pad(i, 4)}`;
const rnd = (n: number) => Math.floor(Math.random() * n);

// ── Händler-Aufrufe: API-Key + HMAC ──────────────────────────────────────
async function tenant(method: string, path: string, body = ""): Promise<Response> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac("sha256", T.hmac_secret).update(`${method}\n${path}\n${ts}\n${createHash("sha256").update(body).digest("hex")}`).digest("hex");
  return fetch(`${baseUrl}${path}`, {
    method, body: body || undefined,
    headers: { "X-Api-Key": T.api_key, "X-Signature": sig, "X-Timestamp": ts, "Content-Type": "application/json", ...(method !== "GET" ? { "X-Idempotency-Key": randomUUID() } : {}) },
  });
}

// ── Kunden-Aufrufe: Kunden-JWT (HS256, wie src/auth/jwt.ts) ──────────────
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
function customerToken(customerId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "current" }));
  const p = b64u(JSON.stringify({ iss: `tenants:${T.tenant_id}`, sub: customerId, aud: "grosshandel.api", exp: now + 3600, iat: now - 5, scope: ["customer_self.read", "customer_self.write"], tenant_id: T.tenant_id, jti: randomUUID() }));
  return `${h}.${p}.${b64u(createHmac("sha256", T.jwt_secret).update(`${h}.${p}`).digest())}`;
}
const tokens = Array.from({ length: T.customers }, (_, i) => customerToken(`cust_load_${pad(i + 1, 3)}`));
async function customer(worker: number, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}/v1/customer${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${tokens[worker % tokens.length]}`, "X-Client-Version": "1.0.0", "X-Client-Platform": "ios", "Content-Type": "application/json", ...(method !== "GET" ? { "X-Idempotency-Key": randomUUID() } : {}) },
  });
}

// ── Wege ─────────────────────────────────────────────────────────────────
type Step = { name: string; ms: number; status: number; body?: string };
type Path = { name: string; concurrency?: number; run: (w: number) => Promise<Step[]> };

async function timed(name: string, f: () => Promise<Response>): Promise<{ step: Step; json: any }> {
  const t0 = performance.now();
  const res = await f();
  const text = await res.text();
  const step: Step = { name, ms: performance.now() - t0, status: res.status };
  // Vom Fehler das Ende zeigen: bei D1 steht die Ursache hinter dem SQL-Text.
  if (res.status >= 400) step.body = text.replace(/"instance":"[^"]*",?/, "").slice(-300);
  let json: any = null; try { json = JSON.parse(text); } catch { /* PDF o. Ä. */ }
  return { step, json };
}

const QUERIES = ["rose", "tulpe rot", "gerbera", "lilie", "60cm", "weiss"];
async function order(w: number, lines: Array<{ sku_id: string; qty: number }>, prefix: string): Promise<Step[]> {
  const a = await timed(`${prefix}.create`, () => customer(w, "POST", "/orders", { lines }));
  if (a.step.status !== 201) return [a.step];
  // 201 mit on_hold ist für den Lasttest ein Fehler: dann fehlt Bestand oder
  // Charge, und gemessen wäre ein anderer Weg als gewollt.
  if (a.json.state !== "awaiting_confirmation") return [{ ...a.step, status: 0, body: `state=${a.json.state} ${JSON.stringify(a.json.issues ?? a.json.blocking ?? "").slice(0, 200)}` }];
  const b = await timed(`${prefix}.confirm`, () => customer(w, "POST", `/orders/${a.json.id}/confirm`, {}));
  return [a.step, b.step];
}
const PATHS: Path[] = [
  { name: "catalog", run: async (w) => [(await timed("catalog", () => customer(w, "GET", "/products?limit=20"))).step] },
  { name: "catalog_search", run: async (w) => [(await timed("catalog_search", () => customer(w, "GET", `/products?limit=20&q=${encodeURIComponent(QUERIES[rnd(QUERIES.length)] as string)}`))).step] },
  { name: "quote", run: async (w) => [(await timed("quote", () => customer(w, "POST", "/quotes", { sku_id: sku(rnd(T.products)), qty: 1 + rnd(300) }))).step] },
  { name: "order", run: (w) => order(w, [0, 1, 2].map(() => ({ sku_id: sku(rnd(OWN)), qty: 1 + rnd(20) })), "order") },
  { name: "order_supplier", run: (w) => order(w, [{ sku_id: sku(rnd(OWN)), qty: 1 + rnd(5) }, { sku_id: sku(OWN + rnd(T.products - OWN)), qty: 1 + rnd(3) }], "order_supplier") },
  { name: "offers", run: async () => [(await timed("offers", () => tenant("GET", `/v1/sourcing/offers?limit=50&after=${50 * rnd(10)}`))).step] },
  { name: "recompute", concurrency: 2, run: async () => [(await timed("recompute", () => tenant("POST", "/v1/sourcing/recompute", "{}"))).step] },
  { name: "stock_overview", run: async () => [(await timed("stock_overview", () => tenant("GET", "/v1/stock/overview?limit=50"))).step] },
];

function pct(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number : 0;
}

async function runPath(p: Path): Promise<Array<Record<string, number | string>>> {
  const c = p.concurrency ?? C;
  const steps: Step[] = [];
  const end = Date.now() + SECONDS * 1000;
  await Promise.all(Array.from({ length: c }, async (_, w) => {
    while (Date.now() < end) {
      try { steps.push(...await p.run(w)); } catch (e) { steps.push({ name: p.name, ms: 0, status: 0, body: String(e) }); }
      // Denkpause je virtuellem Kunden (±50 %), damit sich die Kunden nicht im Gleichschritt bewegen.
      if (THINK_MS > 0) await new Promise((r) => setTimeout(r, THINK_MS * (0.5 + Math.random())));
    }
  }));
  const names = [...new Set(steps.map((s) => s.name))];
  return names.map((name) => {
    const all = steps.filter((s) => s.name === name);
    const ok = all.filter((s) => s.status >= 200 && s.status < 300).map((s) => s.ms).sort((a, b) => a - b);
    const errs = all.filter((s) => !(s.status >= 200 && s.status < 300));
    const sample = errs[0];
    if (sample) console.log(`  ! ${name}: ${errs.length}× Fehler, z. B. ${sample.status} ${sample.body ?? ""}`);
    return { weg: name, last: c, n: all.length, rps: +(all.length / SECONDS).toFixed(1), p50: Math.round(pct(ok, 50)), p95: Math.round(pct(ok, 95)), p99: Math.round(pct(ok, 99)), fehler_pct: +((errs.length / Math.max(1, all.length)) * 100).toFixed(2) };
  });
}

async function prepare(): Promise<void> {
  let done = 0;
  const queue = Array.from({ length: OWN }, (_, i) => i);
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      // Wareneingang als CHARGE (mit MHD): verderbliche Ware braucht sie für die
      // FEFO-Prüfung, sonst weicht jede Position auf den Lieferanten aus.
      const mhd = new Date(Date.now() + 21 * 86_400_000).toISOString().slice(0, 10);
      const body = JSON.stringify({ warehouse_id: T.warehouse_id, sku_id: sku(i), qty: 100_000, mhd, notes: "lasttest" });
      const r = await tenant("POST", "/v1/stock/batches", body);
      if (r.status !== 201) throw new Error(`Bestand ${sku(i)}: ${r.status} ${await r.text()}`);
      await r.arrayBuffer().catch(() => undefined);
      if (++done % 100 === 0) console.log(`  Bestand ${done}/${OWN}`);
    }
  }));
  const r = await tenant("POST", "/v1/sourcing/recompute", "{}");
  console.log(`✓ Eigenbestand für ${OWN} Artikel, Quellenmix: ${r.status} ${await r.text()}`);
}

async function main(): Promise<void> {
  const [cmd, ...only] = process.argv.slice(2);
  if (cmd === "prepare") return prepare();
  if (cmd !== "run") { console.error("prepare | run [weg…]"); process.exit(1); }
  const rows: Array<Record<string, number | string>> = [];
  for (const p of PATHS.filter((x) => !only.length || only.includes(x.name))) {
    console.log(`→ ${p.name} (${p.concurrency ?? C} parallel, ${SECONDS} s)`);
    const r = await runPath(p);
    console.table(r);
    rows.push(...r);
  }
  console.table(rows);
  if (process.env.LOAD_JSON) writeFileSync(process.env.LOAD_JSON, JSON.stringify(rows, null, 2));
}

main().catch((e) => { console.error("✗", e instanceof Error ? e.message : e); process.exit(1); });
export {};
