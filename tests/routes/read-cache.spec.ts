/**
 * Kunden-Lesecache (src/lib/read-cache.ts): Treffer, gezielte Invalidierung
 * über den Händlerweg, Trennung der Preise je Kunde, kurze Bestands-TTL.
 */
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issueTokenPair } from "../../src/auth/token-issuance";
import { bumpGeneration, setReadCacheForTests } from "../../src/lib/read-cache";
import { clearTenants, seedTenant, type SeededTenant } from "../_setup/seed";
import { signedHeaders } from "../_setup/sign";

const BASE = "https://example.com";
const CLIENT = { "X-Client-Version": "1.0.0", "X-Client-Platform": "web" };
let t: SeededTenant;
const tokens: Record<string, string> = {};
const now = () => new Date().toISOString();

beforeEach(async () => {
  await setReadCacheForTests(env as never, true);
  t = await seedTenant({ slug: "cache-a" });
  for (const id of ["cust_a", "cust_b"]) {
    await env.DB.prepare("INSERT INTO customers (id, tenant_id, name, email, country, b2b_b2c, created_at, updated_at) VALUES (?, ?, ?, ?, 'DE', 'b2b', ?, ?)")
      .bind(id, t.tenant_id, id, `${id}@x.example`, now(), now()).run();
    tokens[id] = (await issueTokenPair(env as never, t.tenant_id, id, ["customer_self"])).access_token;
  }
  await env.DB.prepare(`INSERT INTO products (id, tenant_id, sku_code, name, tax_class, is_perishable, min_order_qty, packaging_units, attributes, status, created_at, updated_at)
    VALUES ('sku_c1', ?, 'C1', 'Rose alt', 'reduced', 0, 1, '[]', '{}', 'active', ?, ?)`).bind(t.tenant_id, now(), now()).run();
  await env.DB.prepare("INSERT INTO price_lists (id, tenant_id, name, currency, is_default, valid_from, created_at) VALUES ('pl_std', ?, 'Std', 'EUR', 1, '2000-01-01T00:00:00.000Z', ?)")
    .bind(t.tenant_id, now()).run();
  await env.DB.prepare("INSERT INTO price_list_items (id, price_list_id, sku_id, unit_price_cents, created_at) VALUES ('pli_1', 'pl_std', 'sku_c1', 100, ?)").bind(now()).run();
  await env.DB.prepare("INSERT INTO customer_special_prices (id, tenant_id, customer_id, sku_id, unit_price_cents, valid_from, created_at) VALUES ('csp_b', ?, 'cust_b', 'sku_c1', 70, '2000-01-01T00:00:00.000Z', ?)")
    .bind(t.tenant_id, now()).run();
  // Frische Generation: der Test-Worker hält Einträge früherer Tests mit gleicher Tenant-ID.
  await bumpGeneration(env as never, t.tenant_id);
});
afterEach(async () => {
  await setReadCacheForTests(env as never, false);
  for (const table of ["products", "customers", "price_lists", "price_list_items", "customer_special_prices", "product_sourcing_state"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await clearTenants();
});

const get = (cust: string, path: string) => SELF.fetch(`${BASE}/v1/customer${path}`, { headers: { ...CLIENT, Authorization: `Bearer ${tokens[cust]}` } });
const quote = async (cust: string) => {
  const res = await SELF.fetch(`${BASE}/v1/customer/quotes`, {
    method: "POST", body: JSON.stringify({ sku_id: "sku_c1", qty: 1 }),
    headers: { ...CLIENT, Authorization: `Bearer ${tokens[cust]}`, "Content-Type": "application/json" },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { unit_price_cents: number }).unit_price_cents;
};
const names = async () => ((await (await get("cust_a", "/products?limit=20")).json()) as { items: Array<{ name: string }> }).items.map((i) => i.name);

describe("Kunden-Lesecache", () => {
  it("Katalog kommt aus dem Cache, bis der Händlerweg den Artikel ändert", async () => {
    expect(await names()).toEqual(["Rose alt"]);
    // Direkt in D1 geändert (kein Händlerweg): der Cache liefert noch den alten Stand.
    await env.DB.prepare("UPDATE products SET name = 'Rose direkt' WHERE id = 'sku_c1'").run();
    expect(await names()).toEqual(["Rose alt"]);

    const body = JSON.stringify({ name: "Rose neu" });
    const res = await SELF.fetch(`${BASE}/v1/products/sku_c1`, {
      method: "PATCH", body,
      headers: await signedHeaders({ apiKey: t.api_key_plain, hmacSecret: t.hmac_secret, method: "PATCH", pathname: "/v1/products/sku_c1", body }),
    });
    expect(res.status).toBe(200);
    expect(await names()).toEqual(["Rose neu"]);
  });

  it("Preisvorschau: Sonderpreis bleibt beim Kunden, Preisänderung wirkt nach Invalidierung", async () => {
    expect(await quote("cust_a")).toBe(100);
    expect(await quote("cust_b")).toBe(70);
    expect(await quote("cust_a")).toBe(100);

    await env.DB.prepare("UPDATE price_list_items SET unit_price_cents = 120 WHERE id = 'pli_1'").run();
    expect(await quote("cust_a")).toBe(100); // noch gecacht
    await bumpGeneration(env as never, t.tenant_id);
    expect(await quote("cust_a")).toBe(120);
    expect(await quote("cust_b")).toBe(70);
  });

  it("Bestand hat eine eigene, kurze TTL und wird nicht über die Katalog-TTL festgehalten", async () => {
    const avail = async () => ((await (await get("cust_a", "/products/sku_c1")).json()) as { available_quantity: number | null }).available_quantity;
    expect(await avail()).toBe(0);
    await env.DB.prepare(`INSERT INTO product_sourcing_state (tenant_id, sku_id, provider, connection, source_ref, cost_cents, price_cents, available_units, expires_at, reason, computed_at)
      VALUES (?, 'sku_c1', 'file-import', 'l', 'x', 10, 20, 30, ?, 'cheapest', ?)`).bind(t.tenant_id, new Date(Date.now() + 86_400_000).toISOString(), now()).run();
    expect(await avail()).toBe(0); // innerhalb der Bestands-TTL
    await bumpGeneration(env as never, t.tenant_id); // wie nach recompute
    expect(await avail()).toBe(30);
  });

  it("Preisvorschau läuft ohne Idempotenz-Sperre (reiner Leseweg)", async () => {
    const res = await SELF.fetch(`${BASE}/v1/customer/quotes`, {
      method: "POST", body: JSON.stringify({ sku_id: "sku_c1", qty: 2 }),
      headers: { ...CLIENT, Authorization: `Bearer ${tokens.cust_a}`, "Content-Type": "application/json", "X-Idempotency-Key": "quote-key-0001" },
    });
    expect(res.status).toBe(200);
    const locks = await env.DB.prepare("SELECT COUNT(*) AS n FROM idempotency_locks WHERE key LIKE '%quote-key-0001'").first<{ n: number }>();
    expect(locks?.n).toBe(0);
  });
});
