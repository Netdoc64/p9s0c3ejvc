/**
 * Datenpunkte für Workers Analytics Engine (Binding `METRICS`, je Umgebung ein
 * eigenes Dataset). Der Betriebs-Wächter liest sie über die SQL-API aus
 * (src/ops/metrics-alarms.ts).
 *
 * Schema — eine Stelle, damit Schreiber und Abfragen nicht auseinanderlaufen:
 *
 * | Feld    | Inhalt                                             |
 * |---------|----------------------------------------------------|
 * | index1  | Tenant-ID oder `-` (z. B. Anmeldefehler vor Auth)  |
 * | blob1   | Route als Vorlage: `GET /v1/orders/:id`            |
 * | blob2   | Fehlercode (`GH-AUTH-001`) oder leer               |
 * | blob3   | Art des Datenpunkts, heute nur `http`              |
 * | double1 | HTTP-Status                                        |
 * | double2 | Dauer in ms                                        |
 *
 * Bewusst NICHT drin: Kunden-ID, Bestell-ID, Request-ID, Rufnummern, Mails,
 * rohe Pfade. Die Route ist immer die Vorlage aus dem Router, nie der
 * tatsächliche Pfad — der kann IDs oder Adressen tragen.
 */

export interface HttpPoint {
  route: string;
  status: number;
  error_code?: string;
  tenant_id?: string;
  duration_ms: number;
}

export const NO_TENANT = "-";
export const KIND_HTTP = "http";

/** Minimale Form des Bindings (AnalyticsEngineDataset). */
export interface MetricsDataset {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_RE = /^GH-[A-Z]+-\d{3}$/;

export function writeHttpPoint(ds: MetricsDataset | undefined, p: HttpPoint): void {
  if (!ds) return;
  const tenant = p.tenant_id && TENANT_RE.test(p.tenant_id) ? p.tenant_id : NO_TENANT;
  const code = p.error_code && CODE_RE.test(p.error_code) ? p.error_code : "";
  try {
    ds.writeDataPoint({
      indexes: [tenant],
      blobs: [p.route.slice(0, 200), code, KIND_HTTP],
      doubles: [p.status, p.duration_ms],
    });
  } catch {
    // Messung darf nie eine Anfrage kippen.
  }
}
