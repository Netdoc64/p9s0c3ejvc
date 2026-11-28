/**
 * Metrik-Alarme des Betriebs-Wächters aus Workers Analytics Engine (SQL-API).
 * Deckt die drei Alarme aus monitoring/alerts.json ab, die D1 nicht sehen kann:
 *
 * - api_availability_burn_critical / _warning: 5xx-Anteil gegen das
 *   Fehlerbudget des SLO api_availability_30d (Burn-Rate 1 h > 14,4 bzw. 6 h > 1)
 * - p99_latency_breach: p99 der Dauer für /v1/orders/* über 30 min > 500 ms
 * - auth_failure_spike: GH-AUTH-* je Tenant, stärkstes 5-min-Fenster der
 *   letzten 15 min > 10 × Grundrate der 24 h davor
 *
 * Ohne ANALYTICS_API_TOKEN oder ANALYTICS_ACCOUNT_ID ist dieser Teil still aus
 * (`configured: false`). Scheitert die Abfrage, gilt die Lage als UNBEKANNT
 * (`ok: false`): der Wächter meldet dann nichts als behoben, was vorher offen war.
 *
 * Alarmtexte tragen nur Zähler, Raten und Tenant-IDs.
 */
import type { Env } from "../env";
import { getSLO } from "../observability/slos";
import { KIND_HTTP, NO_TENANT } from "../observability/analytics";
import type { Alarm } from "./watch";

/** Präfixe der Alarm-IDs, die aus Metriken stammen (für „Lage unbekannt“). */
export const METRIC_ALARM_PREFIXES: readonly string[] = [
  "api_availability_burn_", // gitleaks:allow -- Alarm-ID, kein Schluessel
  "p99_latency_breach",
  "auth_failure_spike:",
  "metrics_unavailable",
];

export const THRESHOLDS = {
  burnCritical: getSLO("api_availability_30d")?.alert_at_burn_rate.critical ?? 14.4,
  burnWarning: getSLO("api_availability_30d")?.alert_at_burn_rate.warning ?? 1,
  /** Erlaubte Fehlerquote = 1 − Ziel (0,1 % bei 99,9 %). */
  errorBudget: 1 - (getSLO("api_availability_30d")?.target ?? 0.999),
  /** Unter so vielen Anfragen ist eine Quote Rauschen (ein 5xx von drei Anfragen). */
  minRequests1h: 50,
  minRequests6h: 200,
  p99Ms: 500,
  minOrderRequests: 20,
  authFactor: 10,
  /** Mindestzahl Anmeldefehler im 5-min-Fenster, auch bei Grundrate 0. */
  authMinPerWindow: 20,
} as const;

/** 24 h Grundlage minus die 15 min, die bewertet werden = 285 Fenster à 5 min. */
const BASELINE_WINDOWS = (24 * 60 - 15) / 5;

export type SqlFetch = (input: string, init: RequestInit) => Promise<Response>;
let sqlFetch: SqlFetch = (input, init) => fetch(input, init);
/** Nur für Tests: die SQL-API nachspielen. */
export function setAnalyticsFetch(f: SqlFetch): void { sqlFetch = f; }
export function resetAnalyticsFetch(): void { sqlFetch = (input, init) => fetch(input, init); }

export interface MetricsResult { alarms: Alarm[]; configured: boolean; ok: boolean }

const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const DATASET_RE = /^[A-Za-z0-9_]{1,64}$/;
const ACCOUNT_RE = /^[0-9a-f]{32}$/;

async function query<T>(env: Env, dataset: string, sql: string): Promise<T[]> {
  const res = await sqlFetch(`https://api.cloudflare.com/client/v4/accounts/${env.ANALYTICS_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.ANALYTICS_API_TOKEN}`, "Content-Type": "text/plain" },
    body: sql.replaceAll("$DS", dataset) + " FORMAT JSON",
  });
  if (!res.ok) throw new Error(`analytics_sql_${res.status}`);
  const body = (await res.json()) as { data?: T[] };
  return body.data ?? [];
}

/** AE liefert Zeitstempel als `YYYY-MM-DD hh:mm:ss` (UTC). */
function parseTs(v: unknown): number {
  const s = String(v ?? "");
  return Date.parse(s.includes("T") ? s : s.replace(" ", "T") + "Z");
}

export async function evaluateMetrics(env: Env, now = Date.now()): Promise<MetricsResult> {
  const dataset = env.ANALYTICS_DATASET ?? "";
  if (!env.ANALYTICS_API_TOKEN || !env.ANALYTICS_ACCOUNT_ID) return { alarms: [], configured: false, ok: true };
  if (!DATASET_RE.test(dataset) || !ACCOUNT_RE.test(env.ANALYTICS_ACCOUNT_ID)) {
    return { alarms: [{ id: "metrics_unavailable", severity: "warning", text: "Metrik-Auswertung falsch eingerichtet (Dataset-Name oder Konto ungültig)." }], configured: true, ok: false };
  }
  const T = THRESHOLDS;
  const out: Alarm[] = [];
  try {
    const [burn, lat, auth] = await Promise.all([
      query<{ total_1h: unknown; err_1h: unknown; total_6h: unknown; err_6h: unknown }>(env, dataset,
        `SELECT sumIf(_sample_interval, timestamp > NOW() - INTERVAL '1' HOUR) AS total_1h,
                sumIf(_sample_interval, double1 >= 500 AND timestamp > NOW() - INTERVAL '1' HOUR) AS err_1h,
                SUM(_sample_interval) AS total_6h,
                sumIf(_sample_interval, double1 >= 500) AS err_6h
           FROM $DS WHERE timestamp > NOW() - INTERVAL '6' HOUR AND blob3 = '${KIND_HTTP}'`),
      query<{ p99: unknown; n: unknown }>(env, dataset,
        `SELECT quantileExactWeighted(0.99)(double2, _sample_interval) AS p99, SUM(_sample_interval) AS n
           FROM $DS WHERE timestamp > NOW() - INTERVAL '30' MINUTE AND blob3 = '${KIND_HTTP}' AND blob1 LIKE '% /v1/orders%'`),
      query<{ tenant: unknown; t: unknown; n: unknown }>(env, dataset,
        `SELECT index1 AS tenant, toStartOfFiveMinutes(timestamp) AS t, SUM(_sample_interval) AS n
           FROM $DS WHERE timestamp > NOW() - INTERVAL '24' HOUR AND blob3 = '${KIND_HTTP}' AND blob2 LIKE 'GH-AUTH-%'
          GROUP BY tenant, t`),
    ]);

    const b = burn[0];
    if (b) {
      const t1 = num(b.total_1h), e1 = num(b.err_1h), t6 = num(b.total_6h), e6 = num(b.err_6h);
      const r1 = t1 > 0 ? e1 / t1 / T.errorBudget : 0;
      const r6 = t6 > 0 ? e6 / t6 / T.errorBudget : 0;
      if (t1 >= T.minRequests1h && r1 > T.burnCritical) {
        out.push({ id: "api_availability_burn_critical", severity: "critical", text: `Fehlerbudget brennt: ${e1} von ${t1} Anfragen in 1 h mit 5xx (Burn-Rate ${r1.toFixed(1)}, Grenze ${T.burnCritical}).` });
      }
      if (t6 >= T.minRequests6h && r6 > T.burnWarning) {
        out.push({ id: "api_availability_burn_warning", severity: "warning", text: `Fehlerbudget wird angegriffen: ${e6} von ${t6} Anfragen in 6 h mit 5xx (Burn-Rate ${r6.toFixed(1)}, Grenze ${T.burnWarning}).` });
      }
    }

    const l = lat[0];
    if (l && num(l.n) >= T.minOrderRequests && num(l.p99) > T.p99Ms) {
      out.push({ id: "p99_latency_breach", severity: "warning", text: `p99-Latenz /v1/orders/* in 30 min: ${Math.round(num(l.p99))} ms bei ${num(l.n)} Anfragen (Grenze ${T.p99Ms} ms).` });
    }

    const recentFrom = now - 15 * 60_000;
    const per = new Map<string, { peak: number; base: number }>();
    for (const r of auth) {
      const tenant = String(r.tenant ?? NO_TENANT) || NO_TENANT;
      const e = per.get(tenant) ?? { peak: 0, base: 0 };
      // Fenster, das in die letzten 15 min hineinreicht, zählt zur Spitze.
      if (parseTs(r.t) + 5 * 60_000 > recentFrom) e.peak = Math.max(e.peak, num(r.n));
      else e.base += num(r.n);
      per.set(tenant, e);
    }
    for (const [tenant, e] of [...per.entries()].sort(([a], [b2]) => a.localeCompare(b2))) {
      const baseline = e.base / BASELINE_WINDOWS;
      const limit = Math.max(T.authFactor * baseline, T.authMinPerWindow);
      if (e.peak > limit) {
        const wer = tenant === NO_TENANT ? "ohne erkannten Tenant" : `Tenant ${tenant}`;
        out.push({ id: `auth_failure_spike:${tenant}`, severity: "warning", text: `Anmeldefehler-Spitze ${wer}: ${e.peak} in 5 min (Grundrate ${baseline.toFixed(1)} je 5 min).` });
      }
    }
    return { alarms: out, configured: true, ok: true };
  } catch (err) {
    console.log(JSON.stringify({ event: "ops.metrics_query_failed", reason: err instanceof Error ? err.message : "unknown" }));
    return { alarms: [{ id: "metrics_unavailable", severity: "warning", text: "Metrik-Auswertung (Analytics Engine) nicht erreichbar; Fehlerbudget, p99 und Anmeldefehler gerade unbewertet." }], configured: true, ok: false };
  }
}
