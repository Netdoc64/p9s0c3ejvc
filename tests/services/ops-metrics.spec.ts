import { env } from "cloudflare:test";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEmailAdapter, setEmailAdapter } from "../../src/auth/email";
import { watch, STATE_KEY } from "../../src/ops/watch";
import { evaluateMetrics, resetAnalyticsFetch, setAnalyticsFetch, THRESHOLDS } from "../../src/ops/metrics-alarms";
import { logger } from "../../src/middleware/logger";
import { errorHandler } from "../../src/middleware/error";
import { CodedError } from "../../src/errors/catalog";

/**
 * Die SQL-API von Analytics Engine wird nachgespielt: je Abfrage-Art eine
 * Antwort, die der Test vorgibt. Geprüft wird, was der Wächter daraus macht.
 */
interface Lage {
  burn: { total_1h: number; err_1h: number; total_6h: number; err_6h: number };
  p99: { p99: number; n: number };
  auth: Array<{ tenant: string; t: string; n: number }>;
  fail?: number;
}
const ruhig = (): Lage => ({
  burn: { total_1h: 1000, err_1h: 0, total_6h: 6000, err_6h: 0 },
  p99: { p99: 120, n: 500 },
  auth: [],
});

let lage: Lage;
let calls: Array<{ url: string; auth: string; sql: string }>;
let mails: Array<{ subject: string; text: string }>;

const ACCOUNT = "a".repeat(32);
const E = (extra: Record<string, unknown> = {}) => ({
  ...env,
  OPS_ALERT_EMAIL: "ops@betrieb.example",
  ANALYTICS_API_TOKEN: "test-analytics-token",
  ANALYTICS_ACCOUNT_ID: ACCOUNT,
  ANALYTICS_DATASET: "grosshandel_metrics_test",
  ...extra,
}) as never;

/** AE-Zeitformat `YYYY-MM-DD hh:mm:ss`, auf 5 min abgerundet. */
function bucket(msAgo: number): string {
  const t = Math.floor((Date.now() - msAgo) / 300_000) * 300_000;
  return new Date(t).toISOString().slice(0, 19).replace("T", " ");
}

beforeEach(async () => {
  lage = ruhig();
  calls = [];
  mails = [];
  setEmailAdapter({ async send(m) { mails.push({ subject: m.subject, text: m.text }); } });
  setAnalyticsFetch(async (url, init) => {
    const sql = String(init.body);
    calls.push({ url, auth: String((init.headers as Record<string, string>).Authorization), sql });
    if (lage.fail) return new Response("nope", { status: lage.fail });
    const data = sql.includes("quantileExactWeighted") ? [lage.p99]
      : sql.includes("GH-AUTH-") ? lage.auth
      : [lage.burn];
    return Response.json({ meta: [], data, rows: data.length });
  });
  await env.KV.delete(STATE_KEY);
});
afterEach(() => {
  resetAnalyticsFetch();
  resetEmailAdapter();
});

describe("Metrik-Alarme aus Analytics Engine", () => {
  it("ohne Token: Teil still aus, keine Abfrage, Rest läuft", async () => {
    const r = await evaluateMetrics({ ...env, ANALYTICS_ACCOUNT_ID: ACCOUNT, ANALYTICS_DATASET: "x" } as never);
    expect(r).toEqual({ alarms: [], configured: false, ok: true });
    const w = await watch({ ...env, OPS_ALERT_EMAIL: "ops@betrieb.example" } as never);
    expect(w.firing).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("ruhige Lage: keine Alarme; Abfrage geht mit Token an das Konto und Dataset", async () => {
    const r = await evaluateMetrics(E());
    expect(r.alarms).toEqual([]);
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`);
      expect(c.auth).toBe("Bearer test-analytics-token");
      expect(c.sql).toContain("FROM grosshandel_metrics_test");
      expect(c.sql).toContain("_sample_interval");
      expect(c.sql).toMatch(/FORMAT JSON$/);
    }
  });

  it("Burn-Rate: kritisch über 14,4 in 1 h, Warnung über 1 in 6 h", async () => {
    // 2 % 5xx in 1 h = Burn 20; 0,5 % in 6 h = Burn 5.
    lage.burn = { total_1h: 1000, err_1h: 20, total_6h: 6000, err_6h: 30 };
    const ids = (await evaluateMetrics(E())).alarms.map((a) => [a.id, a.severity]);
    expect(ids).toEqual([["api_availability_burn_critical", "critical"], ["api_availability_burn_warning", "warning"]]);

    // Nur 6 h über Budget, 1 h ruhig.
    lage.burn = { total_1h: 1000, err_1h: 1, total_6h: 6000, err_6h: 12 };
    expect((await evaluateMetrics(E())).alarms.map((a) => a.id)).toEqual(["api_availability_burn_warning"]);
  });

  it("Burn-Rate: wenig Verkehr ist Rauschen", async () => {
    lage.burn = { total_1h: THRESHOLDS.minRequests1h - 1, err_1h: 10, total_6h: THRESHOLDS.minRequests6h - 1, err_6h: 10 };
    expect((await evaluateMetrics(E())).alarms).toEqual([]);
  });

  it("p99 für /v1/orders/* über 500 ms, nur bei genug Anfragen", async () => {
    lage.p99 = { p99: 812.4, n: 300 };
    const a = (await evaluateMetrics(E())).alarms;
    expect(a.map((x) => x.id)).toEqual(["p99_latency_breach"]);
    expect(a[0]?.text).toContain("812 ms");
    expect(calls.find((c) => c.sql.includes("quantileExactWeighted"))?.sql).toContain("LIKE '% /v1/orders%'");

    lage.p99 = { p99: 9000, n: THRESHOLDS.minOrderRequests - 1 };
    expect((await evaluateMetrics(E())).alarms).toEqual([]);
  });

  it("Anmeldefehler-Spitze je Tenant: 10 × Grundrate, Mindestzahl, ohne Tenant eigener Eimer", async () => {
    const base = Array.from({ length: 12 }, (_, i) => ({ tenant: "tn_a", t: bucket((i + 4) * 3_600_000), n: 6 }));
    lage.auth = [
      ...base, // Grundrate tn_a: 72 / 285 ≈ 0,25 je 5 min → Grenze = Mindestzahl 20
      { tenant: "tn_a", t: bucket(0), n: 45 },
      { tenant: "tn_b", t: bucket(5 * 60_000), n: 15 }, // unter Mindestzahl
      { tenant: "-", t: bucket(0), n: 30 },
      { tenant: "tn_c", t: bucket(3 * 3_600_000), n: 400 }, // alte Spitze, nicht in den letzten 15 min
    ];
    const a = (await evaluateMetrics(E())).alarms;
    expect(a.map((x) => x.id)).toEqual(["auth_failure_spike:-", "auth_failure_spike:tn_a"]);
    expect(a[0]?.text).toContain("ohne erkannten Tenant");
    expect(a[1]?.text).toContain("Tenant tn_a: 45 in 5 min");
  });

  it("Anmeldefehler: hohe Grundrate hebt die Grenze", async () => {
    // Grundrate 50 je 5 min → Grenze 500.
    lage.auth = [
      { tenant: "tn_a", t: bucket(10 * 3_600_000), n: 50 * 285 },
      { tenant: "tn_a", t: bucket(0), n: 450 },
    ];
    expect((await evaluateMetrics(E())).alarms).toEqual([]);
    lage.auth[1]!.n = 501;
    expect((await evaluateMetrics(E())).alarms.map((a) => a.id)).toEqual(["auth_failure_spike:tn_a"]);
  });

  it("Wächter: alle drei Alarme NEU per Mail, dann still, dann BEHOBEN", async () => {
    lage.burn = { total_1h: 1000, err_1h: 20, total_6h: 6000, err_6h: 30 };
    lage.p99 = { p99: 900, n: 100 };
    lage.auth = [{ tenant: "tn_a", t: bucket(0), n: 99 }];

    const r1 = await watch(E());
    expect(r1.neu.map((a) => a.id).sort()).toEqual([
      "api_availability_burn_critical", "api_availability_burn_warning", "auth_failure_spike:tn_a", "p99_latency_breach",
    ]);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toContain("KRITISCH");
    expect(mails[0]?.text).toContain("NEU [critical] Fehlerbudget brennt");
    expect(mails[0]?.text).toContain("NEU [warning] p99-Latenz");
    expect(mails[0]?.text).toContain("NEU [warning] Anmeldefehler-Spitze Tenant tn_a");

    await watch(E());
    expect(mails).toHaveLength(1);

    lage = ruhig();
    const r3 = await watch(E());
    expect(r3.behoben.sort()).toEqual([
      "api_availability_burn_critical", "api_availability_burn_warning", "auth_failure_spike:tn_a", "p99_latency_breach",
    ]);
    expect(mails).toHaveLength(2);
    expect(mails[1]?.text.match(/^BEHOBEN /gm)).toHaveLength(4);
    expect(mails[1]?.subject).toContain("0 neu, 4 behoben");
  });

  it("SQL-API weg: Lage unbekannt, offene Metrik-Alarme werden NICHT als behoben gemeldet", async () => {
    lage.p99 = { p99: 900, n: 100 };
    await watch(E());
    expect(mails).toHaveLength(1);

    lage.fail = 403;
    const r = await watch(E());
    expect(r.behoben).toEqual([]);
    expect(r.neu.map((a) => a.id)).toEqual(["metrics_unavailable"]);
    expect(r.firing.map((a) => a.id).sort()).toEqual(["metrics_unavailable", "p99_latency_breach"]);

    lage.fail = undefined;
    lage.p99 = { p99: 100, n: 100 };
    const r2 = await watch(E());
    expect(r2.behoben.sort()).toEqual(["metrics_unavailable", "p99_latency_breach"]);
  });

  it("falsch eingerichtet (Konto keine 32 Hex): Warnung statt Abfrage", async () => {
    const r = await evaluateMetrics(E({ ANALYTICS_ACCOUNT_ID: "kein-konto" }));
    expect(r.ok).toBe(false);
    expect(r.alarms.map((a) => a.id)).toEqual(["metrics_unavailable"]);
    expect(calls).toHaveLength(0);
  });
});

describe("Logger schreibt Datenpunkte", () => {
  type Point = { indexes?: string[]; blobs?: string[]; doubles?: number[] };
  function app(points: Point[]) {
    const a = new Hono<{ Bindings: Record<string, unknown>; Variables: { tenant_id?: string; customer_id?: string; request_id: string } }>();
    a.use("*", logger() as never);
    a.onError(errorHandler as never);
    a.get("/v1/orders/:id", (c) => { c.set("tenant_id", "tn_a"); c.set("customer_id", "cus_geheim"); return c.json({ ok: true }); });
    a.get("/v1/fail", () => { throw new CodedError("GH-AUTH-001"); });
    a.get("/health", (c) => c.json({ ok: true }));
    const METRICS = { writeDataPoint: (p: Point) => { points.push(p); } };
    return { fetch: (path: string) => a.request(path, {}, { METRICS }) };
  }

  it("Route als Vorlage, Status, Dauer, Tenant — keine IDs, keine Kundendaten", async () => {
    const points: Point[] = [];
    const { fetch } = app(points);
    await fetch("/v1/orders/ord_123?email=kunde@example.com");
    expect(points).toHaveLength(1);
    const p = points[0]!;
    expect(p.indexes).toEqual(["tn_a"]);
    expect(p.blobs).toEqual(["GET /v1/orders/:id", "", "http"]);
    expect(p.doubles?.[0]).toBe(200);
    expect(typeof p.doubles?.[1]).toBe("number");
    const raw = JSON.stringify(p);
    for (const bad of ["ord_123", "kunde@example.com", "cus_geheim"]) expect(raw).not.toContain(bad);
  });

  it("Anmeldefehler ohne Tenant: Fehlercode und Eimer `-`; /health schreibt nichts", async () => {
    const points: Point[] = [];
    const { fetch } = app(points);
    await fetch("/v1/fail");
    await fetch("/health");
    expect(points).toHaveLength(1);
    expect(points[0]?.indexes).toEqual(["-"]);
    expect(points[0]?.blobs?.[1]).toBe("GH-AUTH-001");
    expect(points[0]?.doubles?.[0]).toBe(401);
  });

  it("ohne Binding und bei Fehler im Binding läuft die Anfrage weiter", async () => {
    const a = new Hono();
    a.use("*", logger() as never);
    a.get("/x", (c) => c.text("ok"));
    expect((await a.request("/x", {}, {})).status).toBe(200);
    const broken = { writeDataPoint: () => { throw new Error("kaputt"); } };
    expect((await a.request("/x", {}, { METRICS: broken })).status).toBe(200);
  });
});
