/**
 * Preisvorschau aus dem Lese-Cache (lib/read-cache.ts) — nur für den reinen
 * Leseweg `POST /v1/customer/quotes`. Bestellungen rechnen weiter über
 * resolvePricingFromDb direkt gegen D1.
 *
 * Dieselben Daten wie resolvePricingFromDb, nur anders geschnitten, damit sich
 * der Cache lohnt (je Kunde × Artikel wären es zu viele Schlüssel):
 * - je KUNDE: Zuweisung samt zugewiesener Liste, alle Sonderpreise des Kunden,
 *   die Standardlisten-Kandidaten des Tenants (Datum wird erst hier geprüft,
 *   mit derselben Bedingung wie in der SQL-Abfrage).
 * - je PREISLISTE: alle Listeneinträge und Mengenstaffeln.
 * Der Schlüssel enthält also immer den Kunden bzw. die Preisliste: Kein Kunde
 * sieht je den Preis eines anderen. Die Engine (resolvePricing) bleibt unberührt.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { DB } from "../db/client";
import { customer_price_list_assignments, customer_special_prices, price_list_items, price_lists, qty_breaks } from "../db/schema/pricing";
import { resolvePricing, type PricingInput, type PricingResult } from "../engines/pricing";
import { CodedError } from "../errors/catalog";
import { CATALOG_TTL_MS, cached, type CacheStat } from "../lib/read-cache";

type PriceList = typeof price_lists.$inferSelect;
type CustomerPricing = {
  assigned: PriceList | null;
  defaults: PriceList[];
  specials: Array<typeof customer_special_prices.$inferSelect>;
};
type ListPricing = {
  items: Record<string, typeof price_list_items.$inferSelect>;
  breaks: Array<typeof qty_breaks.$inferSelect>;
};

export async function resolvePricingCached(db: DB, gen: string | null, stat: CacheStat, input: PricingInput): Promise<PricingResult> {
  const cust = await cached<CustomerPricing>(gen, input.tenant_id, `pc:${input.customer_id}`, CATALOG_TTL_MS, async () => {
    const [assignedRows, defaults, specials] = await db.batch([
      db.select({ list: price_lists }).from(customer_price_list_assignments)
        .innerJoin(price_lists, and(eq(price_lists.id, customer_price_list_assignments.price_list_id), isNull(price_lists.archived_at)))
        .where(and(eq(customer_price_list_assignments.tenant_id, input.tenant_id), eq(customer_price_list_assignments.customer_id, input.customer_id)))
        .limit(1),
      db.select().from(price_lists).where(and(eq(price_lists.tenant_id, input.tenant_id), eq(price_lists.is_default, 1), isNull(price_lists.archived_at))),
      db.select().from(customer_special_prices).where(and(eq(customer_special_prices.tenant_id, input.tenant_id), eq(customer_special_prices.customer_id, input.customer_id))),
    ]);
    return { assigned: assignedRows[0]?.list ?? null, defaults, specials };
  }, stat);

  // Wie resolvePricingFromDb: eine aktive zugewiesene Liste gilt ohne Datumsprüfung,
  // sonst die Standardliste, die am Stichtag gilt.
  const list = cust.assigned ?? cust.defaults.find((l) => l.valid_from <= input.on_date && (l.valid_to === null || l.valid_to > input.on_date));
  if (!list) throw new CodedError("GH-PRICE-001", { reason: "no_default_price_list" });

  const pl = await cached<ListPricing>(gen, input.tenant_id, `pl:${list.id}`, CATALOG_TTL_MS, async () => {
    const [items, breaks] = await db.batch([
      db.select().from(price_list_items).where(eq(price_list_items.price_list_id, list.id)),
      db.select().from(qty_breaks).where(eq(qty_breaks.price_list_id, list.id)),
    ]);
    return { items: Object.fromEntries(items.map((i) => [i.sku_id, i])), breaks };
  }, stat);

  return resolvePricing(input, {
    customer_special: cust.specials.filter((s) => s.sku_id === input.sku_id),
    applicable_price_list: list,
    list_item: pl.items[input.sku_id] ?? null,
    qty_breaks: pl.breaks,
  });
}
