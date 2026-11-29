/**
 * Kunden-API unter `/v1/customer` — für die mobile App (Kunden-JWT aus
 * `/v1/oauth/token`). Tenant-Zugangsdaten (API-Key + HMAC) bleiben serverseitig
 * und kommen hier nie vor.
 *
 * Tenant und Kunde stammen IMMER aus der Sitzung (customerAuth), nie aus dem
 * Request. Bestellungen laufen über services/customer-orders.ts — denselben
 * Code wie der MCP-Endpunkt — und verlassen den Server nur als Kundenansicht.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppContext } from "../env";
import { CodedError } from "../errors/catalog";
import { getDb } from "../db/client";
import * as productsRepo from "../repos/products";
import * as customersRepo from "../repos/customers";
import * as ordersRepo from "../repos/orders";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { product_images, products } from "../db/schema/products";
import { productImagePath } from "./product-images";
import { tenants } from "../db/schema/tenants";
import { parseCursor, signCursor } from "../lib/http";
import { resolvePricingCached } from "../services/pricing-cache";
import { AVAILABILITY_TTL_MS, CATALOG_TTL_MS, cached, cachedMany, generation, readSession, statHeader, type CacheStat } from "../lib/read-cache";
import { newId } from "../lib/ids";
import { isSettled, readOperation, runOperation, settlePending, type CheckoutOperation } from "../services/customer-order-operations";
import * as orders from "../services/customer-orders";
import { awaitFreshInvoice } from "../services/invoice-async";
import { availableQuantities } from "../sourcing/availability";

export const customerApiRoutes = new Hono<AppContext>();

function session(c: Context<AppContext>, need: "read" | "write"): orders.CustomerSession {
  const tenant_id = c.var.tenant_id;
  const customer_id = c.var.customer_id;
  if (!tenant_id || !customer_id) throw new CodedError("GH-AUTH-001");
  const scopes = new Set(c.var.scopes ?? []);
  if (scopes.has("customer_self")) { scopes.add("customer_self.read"); scopes.add("customer_self.write"); }
  if (!scopes.has(`customer_self.${need}`)) throw new CodedError("GH-AUTH-004", { required: `customer_self.${need}` });
  return { tenant_id, customer_id };
}

type Product = NonNullable<Awaited<ReturnType<typeof productsRepo.findById>>>;

/** Jüngstes Bild je Artikel (mandantengetrennt) als öffentliche URL. */
async function imageUrls(c: Context<AppContext>, d1: D1Database, tenant_id: string, ids: string[]): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const rows = await getDb(d1)
    .select({ id: product_images.id, sku_id: product_images.sku_id, created_at: product_images.created_at })
    .from(product_images)
    .where(and(eq(product_images.tenant_id, tenant_id), inArray(product_images.sku_id, ids)))
    .orderBy(desc(product_images.created_at));
  const origin = new URL(c.req.url).origin;
  const out: Record<string, string> = {};
  for (const r of rows) if (!out[r.sku_id]) out[r.sku_id] = `${origin}${productImagePath(r.id)}`;
  return out;
}

/**
 * Lesewege des Katalogs: Cache (lib/read-cache.ts) und bei Fehlgriff eine
 * D1-Lesesitzung (Replikate). Der Katalog enthält KEINE Preise, deshalb ist der
 * Schlüssel je Tenant und nicht je Preisliste. Kommen je Preise in die
 * Katalogansicht, muss die Preisliste in den Schlüssel.
 * available_quantity hat eine eigene kurze TTL (AVAILABILITY_TTL_MS).
 */
type ReadCtx = { gen: string | null; d1: D1Database; stat: CacheStat; finish: () => void };
async function readCtx(c: Context<AppContext>, tenant_id: string): Promise<ReadCtx> {
  const s = readSession(c.env, c.req.header("x-d1-bookmark"));
  const gen = await generation(c.env, tenant_id);
  const stat: CacheStat = { hit: 0, miss: 0 };
  return {
    gen, d1: s.db, stat,
    finish: () => {
      const b = s.bookmark();
      if (b) c.header("x-d1-bookmark", b);
      c.header("X-Read-Cache", statHeader(gen, stat));
    },
  };
}

type CatalogPage = { items: Product[]; images: Record<string, string>; next_cursor: string | null };

async function availability(c: Context<AppContext>, r: ReadCtx, tenant_id: string, ids: string[]) {
  return cachedMany<number | null>(r.gen, tenant_id, "avail", ids, AVAILABILITY_TTL_MS,
    (missing) => availableQuantities(c.env, tenant_id, missing, r.d1), r.stat);
}

function productView(p: Product, images: Record<string, string> = {}, available: Record<string, number | null> = {}) {
  const json = (s: string, fallback: unknown) => { try { return JSON.parse(s) as unknown; } catch { return fallback; } };
  return {
    id: p.id,
    sku_code: p.sku_code,
    name: p.name,
    description: p.description ?? null,
    min_order_qty: p.min_order_qty,
    packaging_units: json(p.packaging_units, []),
    attributes: json(p.attributes, {}),
    image_url: images[p.id] ?? null,
    // Bestellbare Menge in Verkaufseinheiten; null = gerade nicht ermittelbar.
    available_quantity: available[p.id] ?? null,
  };
}

// ── Konto ────────────────────────────────────────────────────────────────
customerApiRoutes.get("/me", async (c) => {
  const s = session(c, "read");
  const db = getDb(c.env.DB);
  const cust = await customersRepo.requireById(db, s.tenant_id, s.customer_id);
  const tenant = (await db.select({ name: tenants.name, country: tenants.country, currency: tenants.currency })
    .from(tenants).where(and(eq(tenants.id, s.tenant_id), isNull(tenants.deleted_at))).limit(1))[0];
  return c.json({
    customer: { id: cust.id, name: cust.name, email: cust.email ?? null, country: cust.country, vat_id: cust.vat_id ?? null },
    merchant: { name: tenant?.name ?? null, country: tenant?.country ?? null, currency: tenant?.currency ?? null },
  });
});

// ── Katalog ──────────────────────────────────────────────────────────────
const ListQuery = z.object({
  q: z.string().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().max(500).optional(),
});

customerApiRoutes.get("/products", async (c) => {
  const s = session(c, "read");
  const parsed = ListQuery.safeParse(c.req.query());
  if (!parsed.success) throw new CodedError("GH-INPUT-001", { issues: parsed.error.flatten() });
  const r = await readCtx(c, s.tenant_id);
  const db = getDb(r.d1);
  const limit = parsed.data.limit ?? 20;
  const origin = new URL(c.req.url).origin;
  const { q, cursor: rawCursor } = parsed.data;
  // Cursor erst nach dem Cache prüfen wäre falsch: ein manipulierter Cursor darf
  // nie einen Eintrag anlegen. parseCursor wirft bei ungültiger Signatur.
  const cursor = q ? undefined : await parseCursor(c.env, rawCursor);
  const key = q ? `search:${limit}:${origin}:${q}` : `cat:${limit}:${origin}:${rawCursor ?? ""}`;
  const page = await cached<CatalogPage>(r.gen, s.tenant_id, key, CATALOG_TTL_MS, async () => {
    if (q) {
      const items = (await productsRepo.search(db, s.tenant_id, q, limit)).filter((p) => p.status === "active");
      return { items, images: await imageUrls(c, r.d1, s.tenant_id, items.map((p) => p.id)), next_cursor: null };
    }
    const rows = await productsRepo.list(db, s.tenant_id, { cursor, limit });
    const last = rows[rows.length - 1];
    const next_cursor = rows.length === limit && last ? await signCursor(c.env, { created_at: last.created_at, id: last.id }) : null;
    const items = rows.filter((p) => p.status === "active");
    return { items, images: await imageUrls(c, r.d1, s.tenant_id, items.map((p) => p.id)), next_cursor };
  }, r.stat);
  const avail = await availability(c, r, s.tenant_id, page.items.map((p) => p.id));
  r.finish();
  return c.json({ items: page.items.map((p) => productView(p, page.images, avail)), next_cursor: page.next_cursor });
});

customerApiRoutes.get("/products/:id", async (c) => {
  const s = session(c, "read");
  const r = await readCtx(c, s.tenant_id);
  const id = c.req.param("id");
  const p = await cachedProduct(c, r, s.tenant_id, id);
  if (!p || p.status !== "active") throw new CodedError("GH-PROD-001");
  const images = await cached(r.gen, s.tenant_id, `img:${new URL(c.req.url).origin}:${p.id}`, CATALOG_TTL_MS, () => imageUrls(c, r.d1, s.tenant_id, [p.id]), r.stat);
  const view = productView(p, images, await availability(c, r, s.tenant_id, [p.id]));
  r.finish();
  return c.json(view);
});

async function cachedProduct(c: Context<AppContext>, r: ReadCtx, tenant_id: string, id: string): Promise<Product | null> {
  return cached(r.gen, tenant_id, `prod:${id}`, CATALOG_TTL_MS, async () => (await productsRepo.findById(getDb(r.d1), tenant_id, id)) ?? null, r.stat);
}

// ── Preisvorschau ────────────────────────────────────────────────────────
const QuoteBody = z.object({ sku_id: z.string().startsWith("sku_"), qty: z.number().int().positive().max(100_000) }).strict();

customerApiRoutes.post("/quotes", async (c) => {
  const s = session(c, "read");
  const parsed = QuoteBody.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw new CodedError("GH-INPUT-001", { issues: parsed.error.flatten() });
  const rc = await readCtx(c, s.tenant_id);
  // Ein Eintrag je Tenant statt je Artikel: Die Vorschau fragt quer durch den
  // Katalog, je Artikel träfe der Cache unter Last kaum (Lasttest 29.11.).
  const index = await cached(rc.gen, s.tenant_id, "pidx", CATALOG_TTL_MS, async () => {
    const rows = await getDb(rc.d1).select({ id: products.id, name: products.name, status: products.status })
      .from(products).where(and(eq(products.tenant_id, s.tenant_id), isNull(products.deleted_at)));
    return Object.fromEntries(rows.map((r) => [r.id, { id: r.id, name: r.name, status: r.status }]));
  }, rc.stat);
  const p = index[parsed.data.sku_id];
  if (!p || p.status !== "active") throw new CodedError("GH-PROD-001");
  const checked_at = new Date().toISOString();
  // Kundenspezifisch: Schlüssel je Kunde bzw. Preisliste (services/pricing-cache.ts).
  const r = await resolvePricingCached(getDb(rc.d1), rc.gen, rc.stat, { tenant_id: s.tenant_id, customer_id: s.customer_id, sku_id: p.id, qty: parsed.data.qty, on_date: checked_at });
  rc.finish();
  return c.json({
    sku_id: p.id,
    name: p.name,
    qty: parsed.data.qty,
    unit_price_cents: r.unit_price_cents,
    total_cents: r.unit_price_cents * parsed.data.qty,
    currency: r.currency,
    net: true,
    checked_at,
  });
});

// ── Bestellungen ─────────────────────────────────────────────────────────
const OperationId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/);
const OrderBody = z.object({
  operation_id: OperationId.optional(),
  lines: z.array(z.object({ sku_id: z.string().startsWith("sku_"), qty: z.number().int().positive().max(100_000) }).strict()).min(1).max(100),
}).strict();

customerApiRoutes.post("/orders", async (c) => {
  const s = session(c, "write");
  const parsed = OrderBody.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw new CodedError("GH-INPUT-001", { issues: parsed.error.flatten() });
  const { lines, operation_id } = parsed.data;
  const id = newId("order");
  // Kein Rückgriff auf einen offenen Entwurf: ein neuer Warenkorb ist ein neuer
  // Auftrag. Die Wiederaufnahme nach Antwortverlust läuft über operation_id.
  const result = await checkout(c, s, operation_id, { kind: "draft", order_id: id }, lines, async () => {
    // Ansicht aus dem soeben gespeicherten Stand, ohne den Auftrag erneut zu lesen.
    return viewRecord(c, s, await orders.createDraftRecord(c.env, s, lines, "mobile_app", id));
  });
  return c.json(result, 201);
});

async function checkout<T>(
  c: Context<AppContext>, s: orders.CustomerSession, operationId: string | undefined,
  operation: Pick<CheckoutOperation, "order_id" | "kind">, payload: unknown, execute: () => Promise<T>,
): Promise<T> {
  if (!operationId) return execute();
  const key = OperationId.safeParse(c.req.header("X-Idempotency-Key"));
  if (!key.success) throw new CodedError("GH-INPUT-001", { field: "X-Idempotency-Key" });
  await settlePending(c.env, s, (order_id) => viewOrder(c, s, order_id));
  return runOperation(c.env, s, operationId, key.data, operation, payload, execute);
}

async function viewOrder(c: Context<AppContext>, s: orders.CustomerSession, id: string) {
  return viewRecord(c, s, await orders.requireOwn(c.env, s, id));
}

/** Reservierung läuft zwei Stunden nach dem Reservierungsschritt ab (nur solange unbestätigt). */
function reservationExpiry(doc: Awaited<ReturnType<typeof orders.requireOwn>>["doc"]): string | undefined {
  const reserved = doc.plan.executed_steps.find((step) => step.type === "reserve_stock" && !step.error_code);
  return reserved && doc.state.current === "awaiting_confirmation"
    ? new Date(Date.parse(reserved.started_at) + 7_200_000).toISOString() : undefined;
}

/** Kundenansicht aus einem eigenen, schon geladenen Stand (Eigentum prüft der Aufrufer). */
async function viewRecord(c: Context<AppContext>, s: orders.CustomerSession, { doc, etag }: Awaited<ReturnType<typeof orders.requireOwn>>) {
  const view = await orders.view(c.env, s, doc);
  return { ...view, revision: etag, reservation_expires_at: reservationExpiry(doc) };
}

const ConfirmBody = z.object({ operation_id: OperationId.optional(), expected_revision: z.string().min(1).max(128).optional() }).strict();

customerApiRoutes.post("/orders/:id/confirm", async (c) => {
  const s = session(c, "write");
  const id = c.req.param("id");
  const parsed = ConfirmBody.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw new CodedError("GH-INPUT-001");
  const { operation_id, expected_revision } = parsed.data;
  if (operation_id && !expected_revision) throw new CodedError("GH-INPUT-001", { field: "expected_revision" });
  // Auftrag und Vorgang gleichzeitig lesen (unabhängig). Der gelesene Stand geht
  // an confirmRecord weiter; ist er beim Speichern veraltet, greift die Versions-
  // prüfung des ganzen Batches (GH-ORDER-002) — ein erneutes Lesen spart das nicht.
  const [current, operation] = await Promise.all([
    orders.requireOwn(c.env, s, id),
    operation_id ? readOperation(c.env, s, operation_id) : Promise.resolve(null),
  ]);
  if (operation_id && !operation) {
    if (expected_revision !== current.etag) throw new CodedError("GH-ORDER-002");
    const expires = reservationExpiry(current.doc);
    if (expires && Date.parse(expires) <= Date.now()) {
      throw new CodedError("GH-STOCK-002");
    }
  }
  return c.json(await checkout(c, s, operation_id, { kind: "confirm", order_id: id }, { id, expected_revision }, async () =>
    viewRecord(c, s, await orders.confirmRecord(c.env, s, id, expected_revision, current, (p) => c.executionCtx.waitUntil(p)))));
});

const CancelBody = z.object({ reason: z.string().max(200).optional(), operation_id: OperationId.optional() }).strict();

customerApiRoutes.post("/orders/:id/cancel", async (c) => {
  const s = session(c, "write");
  const parsed = CancelBody.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw new CodedError("GH-INPUT-001", { issues: parsed.error.flatten() });
  const id = c.req.param("id");
  await orders.requireOwn(c.env, s, id);
  const { operation_id, reason } = parsed.data;
  return c.json(await checkout(c, s, operation_id, { kind: "cancel", order_id: id }, { id, reason }, async () => {
    await orders.cancel(c.env, s, id, reason);
    return viewOrder(c, s, id);
  }));
});

const OrdersQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().max(500).optional(),
});

customerApiRoutes.get("/orders", async (c) => {
  const s = session(c, "read");
  const parsed = OrdersQuery.safeParse(c.req.query());
  if (!parsed.success) throw new CodedError("GH-INPUT-001", { issues: parsed.error.flatten() });
  const limit = parsed.data.limit ?? 20;
  const cursor = await parseCursor(c.env, parsed.data.cursor);
  const { items, next_cursor } = await ordersRepo.list(getDb(c.env.DB), s.tenant_id, { customer_id: s.customer_id, cursor, limit });
  return c.json({
    items: items.map((r) => ({ id: r.id, state: r.state_current, total_cents: r.total_cents, currency: r.currency, created_at: r.created_at })),
    next_cursor: next_cursor ? await signCursor(c.env, next_cursor) : null,
  });
});

customerApiRoutes.get("/orders/:id", async (c) => {
  const s = session(c, "read");
  return c.json(await viewRecord(c, s, await ownWithFreshInvoice(c, s, c.req.param("id"))));
});

/**
 * Eigener Auftrag; ist seine Rechnung eben erst vorgemerkt (Bestätigung vor
 * Sekunden), wird kurz auf sie gewartet bzw. sie hier ausgestellt
 * (services/invoice-async.ts → awaitFreshInvoice). Eigentum zuerst.
 */
async function ownWithFreshInvoice(c: Context<AppContext>, s: orders.CustomerSession, id: string) {
  const record = await orders.requireOwn(c.env, s, id);
  if (await awaitFreshInvoice(c.env, s.tenant_id, id, record.doc.external_refs as Record<string, unknown>)) {
    return orders.requireOwn(c.env, s, id);
  }
  return record;
}

customerApiRoutes.get("/order-operations/:id", async (c) => {
  const s = session(c, "read");
  const id = c.req.param("id");
  const operation = await readOperation(c.env, s, id);
  if (!operation) return c.json({ operation_id: id, repeat_allowed: true, state: "not_recorded" });
  const saved = operation.response_json ? JSON.parse(operation.response_json) as { id: string } : undefined;
  if (!saved) {
    // Nur lesen: abgeschlossen wird der Vorgang auf dem nächsten Schreibweg (settlePending).
    const record = await ordersRepo.findById(getDb(c.env.DB), s.tenant_id, operation.order_id);
    if (!record || record.doc.customer_id !== s.customer_id || !isSettled(operation.kind, record.doc.state.current)) {
      return c.json({ operation_id: id, repeat_allowed: false, state: "pending" });
    }
  }
  const order = await viewOrder(c, s, saved?.id ?? operation.order_id);
  return c.json({ operation_id: id, repeat_allowed: false, state: "completed", order });
});

customerApiRoutes.get("/orders/:id/invoice", async (c) => {
  const s = session(c, "read");
  const r = await ownWithFreshInvoice(c, s, c.req.param("id"));
  const refs = r.doc.external_refs as Record<string, unknown>;
  const key = refs.invoice_pdf_r2_key;
  if (typeof key !== "string" || !key) throw new CodedError("GH-PDF-003");
  const obj = await c.env.ASSETS.get(key);
  // Bestellung sagt „Rechnung da“, R2 hat sie nicht: ein Serverfehler, kein „gibt es nicht“.
  if (!obj) throw new CodedError("GH-PDF-001", { reason: "invoice_object_missing" });
  const number = typeof refs.invoice_number === "string" ? refs.invoice_number : "rechnung";
  return new Response(obj.body as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${number}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
});
