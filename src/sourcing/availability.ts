/**
 * Bestellbare Menge je Artikel für den Kundenkatalog.
 *
 * Eine Kundenposition kommt GANZ aus dem eigenen Lager oder GANZ aus der
 * gewählten Lieferanten-Quelle (siehe sourcing/fulfil.ts) — sie wird nicht
 * geteilt. Bestellbar ist deshalb das MAXIMUM beider Mengen, nicht die Summe:
 * 5 im Lager und 50 beim Lieferanten heißt „bis 50 auf einmal“, nicht 55.
 *
 * Eigenbestand = verfügbare Menge im Standardlager (dasselbe Lager, aus dem
 * Kundenbestellungen reservieren). Lieferant = zuletzt gewählte, noch gültige
 * Quelle. Schlägt die Abfrage fehl, ist die Menge unbekannt (null), nie 0.
 */
import type { Env } from "../env";
import * as stockSvc from "../services/stock";

export async function availableQuantities(env: Env, tenantId: string, skuIds: string[], db: D1Database = env.DB): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  if (!skuIds.length) return out;
  const marks = skuIds.map(() => "?").join(",");
  // EIN D1-Aufruf (batch) statt drei nacheinander: Standardlager per
  // Unterabfrage, Bewegungen und Lieferantenmenge gemeinsam. Der Katalog ist
  // der häufigste Kundenaufruf (docs/lasttest-2026-11.md).
  const [moved, supplied] = await db.batch([
    db.prepare(`WITH wh AS (SELECT COALESCE((SELECT id FROM warehouses WHERE tenant_id = ?1 AND is_default = 1 LIMIT 1), 'wh_default') AS id)
        SELECT wh.id AS warehouse_id, m.sku_id FROM wh LEFT JOIN stock_movements m
          ON m.tenant_id = ?1 AND m.warehouse_id = wh.id AND m.sku_id IN (${skuIds.map((_, i) => `?${i + 2}`).join(",")})
        GROUP BY m.sku_id`)
      .bind(tenantId, ...skuIds),
    db.prepare(`SELECT sku_id, available_units FROM product_sourcing_state
        WHERE tenant_id = ? AND provider IS NOT NULL AND (expires_at IS NULL OR expires_at > ?) AND sku_id IN (${marks})`)
      .bind(tenantId, new Date().toISOString(), ...skuIds),
  ]) as [D1Result<{ warehouse_id: string; sku_id: string | null }>, D1Result<{ sku_id: string; available_units: number }>];
  const wh = moved.results?.[0]?.warehouse_id ?? "wh_default";
  const withStock = new Set((moved.results ?? []).flatMap((r) => (r.sku_id ? [r.sku_id] : [])));
  const fromSupplier = new Map((supplied.results ?? []).map((r) => [r.sku_id, r.available_units]));
  await Promise.all(skuIds.map(async (sku) => {
    try {
      const own = withStock.has(sku) ? Math.max(0, (await stockSvc.getAvailable(env, { tenant_id: tenantId, warehouse_id: wh, sku_id: sku })).available) : 0;
      out[sku] = Math.max(own, fromSupplier.get(sku) ?? 0);
    } catch {
      out[sku] = null;
    }
  }));
  return out;
}
