import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEmailAdapter, setEmailAdapter } from "../../src/auth/email";
import { getDb } from "../../src/db/client";
import { customers } from "../../src/db/schema/customers";
import { randomSecret, sha256Hex } from "../../src/lib/crypto";
import { newId } from "../../src/lib/ids";
import * as ordersRepo from "../../src/repos/orders";
import type { OrderDoc } from "../../src/schemas/order";
import { clearTenants, seedTenant, type SeededTenant } from "../_setup/seed";
import { signedHeaders } from "../_setup/sign";

// Auskunft nach Art. 15/20: nur Inhaber, mandantengetrennt, nie Geheimnisse.

const ADMIN = (env as unknown as { ADMIN_API_KEY: string }).ADMIN_API_KEY;
const BASE = "https://example.com";
/** Jeder geheime Wert im Seed trägt diese Marke — sie darf im Export nirgends auftauchen. */
const MARK = "GEHEIM_MARKE";

let a: SeededTenant;
let b: SeededTenant;
let mails: string[];

async function addCustomer(t: SeededTenant, name: string): Promise<string> {
  const id = newId("customer");
  const now = new Date().toISOString();
  await getDb(env.DB).insert(customers).values({
    id, tenant_id: t.tenant_id, name, email: `${name.toLowerCase()}@kunde.example`, phone: "+49 30 1111111",
    country: "DE", b2b_b2c: "b2b", vat_status: "valid",
    addresses: JSON.stringify({ billing: { line1: "Blumenweg 1", postal_code: "10117", city: "Berlin", country: "DE" } }),
    metadata: "{}", created_at: now, updated_at: now,
  });
  return id;
}

async function seedEverything(t: SeededTenant, customer_id: string): Promise<{ order_id: string }> {
  const now = new Date();
  const ts = now.toISOString();
  const later = new Date(now.getTime() + 3_600_000).toISOString();
  const order_id = newId("order");
  const doc = {
    meta: { schema_version: "order-document/1.0", doc_type: "order", id: order_id, tenant_id: t.tenant_id, parent_order_id: null },
    customer_id,
    customer_snapshot: { id: customer_id, name: "Anna", country: "DE", b2b_b2c: "b2b", vat_id: null, vat_status: "valid" },
    source: { channel: "mobile_app", actor: "customer" },
    actor: { type: "customer", id: customer_id },
    lines: [{ line_no: 1, sku_id: "sku_export", qty: 2, unit_price_cents: 100, tax_scheme: null, tax_rate_pct: 0, tax_rule_id: null, line_total_cents: 200, warehouse_id: "wh_export", reservation_id: `res_${MARK}`, resolution: { internal: MARK } }],
    totals: { subtotal_cents: 200, tax_cents: 0, total_cents: 200, currency: "EUR" },
    state: { current: "invoiced", history: [{ from: null, to: "draft", ts }] },
    plan: { next_steps: [], executed_steps: [{ step_id: "s1", type: "reserve_stock", started_at: ts, ended_at: ts, decision_reason: MARK }] },
    external_refs: { invoice_number: "RE-2026-0001" },
    issues: { blocking: [], warnings: [] },
    gates_log: { note: MARK },
    audit: { note: MARK },
  } as unknown as OrderDoc;
  await ordersRepo.create(getDb(env.DB), doc);
  const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
  await run("INSERT INTO invoices (id, tenant_id, order_id, invoice_number, total_cents, currency, country, pdf_r2_key, pdf_hash, created_at, updated_at) VALUES (?, ?, ?, 'RE-2026-0001', 200, 'EUR', 'DE', ?, ?, ?, ?)",
    newId("event"), t.tenant_id, order_id, `r2/${MARK}`, MARK, ts, ts);
  await run("INSERT INTO devices (id, tenant_id, customer_id, platform, push_token, active, last_seen_at, created_at) VALUES (?, ?, ?, 'ios', ?, 1, ?, ?)",
    newId("event"), t.tenant_id, customer_id, `push_${MARK}_${randomSecret(8)}`, ts, ts);
  await run("INSERT INTO auth_authenticators (id, customer_id, tenant_id, type, identifier, secret_hash, created_at) VALUES (?, ?, ?, 'password', ?, ?, ?)",
    newId("event"), customer_id, t.tenant_id, `${customer_id}@kunde.example`, MARK, ts);
  await run("INSERT INTO auth_magic_link_tokens (id, tenant_id, customer_id, email, code_hash, expires_at, created_at) VALUES (?, ?, ?, 'anna@kunde.example', ?, ?, ?)",
    newId("event"), t.tenant_id, customer_id, MARK, later, ts);
  await run("INSERT INTO auth_refresh_tokens (id, tenant_id, customer_id, token_hash, scope, family_id, issued_at, expires_at) VALUES (?, ?, ?, ?, 'customer_self', ?, ?, ?)",
    newId("event"), t.tenant_id, customer_id, `${MARK}_${randomSecret(8)}`, newId("event"), ts, later);
  await run("INSERT INTO auth_authorization_codes (code_hash, tenant_id, customer_id, client_id, code_challenge, code_challenge_method, scope, expires_at, created_at) VALUES (?, ?, ?, 'app', ?, 'S256', 'customer_self', ?, ?)",
    `${MARK}_${randomSecret(8)}`, t.tenant_id, customer_id, MARK, later, ts);
  return { order_id };
}

async function exportAs(t: SeededTenant, customer_id: string, key?: { plain: string; hmac: string }): Promise<Response> {
  const pathname = `/v1/dsgvo/customers/${customer_id}/export`;
  const headers = await signedHeaders({ apiKey: key?.plain ?? t.api_key_plain, hmacSecret: key?.hmac ?? t.hmac_secret, method: "GET", pathname });
  return SELF.fetch(`${BASE}${pathname}`, { headers });
}

async function staffToken(t: SeededTenant, role: "owner" | "staff"): Promise<string> {
  const email = `${role}@firma.example`;
  await SELF.fetch(`${BASE}/admin/tenants/${t.slug}/staff`, { method: "POST", headers: { "X-Admin-Key": ADMIN, "Content-Type": "application/json" }, body: JSON.stringify({ email, role }) });
  const h = { "Content-Type": "application/json", "X-Tenant-Slug": t.slug };
  await SELF.fetch(`${BASE}/v1/auth/staff/code/request`, { method: "POST", headers: h, body: JSON.stringify({ email }) });
  const code = /Anmelde-Code: (\w{8})/.exec(mails.at(-1) ?? "")?.[1];
  return ((await (await SELF.fetch(`${BASE}/v1/auth/staff/code/verify`, { method: "POST", headers: h, body: JSON.stringify({ email, code }) })).json()) as { access_token: string }).access_token;
}

beforeEach(async () => {
  const s = Math.random().toString(36).slice(2, 8);
  a = await seedTenant({ slug: `dsgvo-a-${s}` });
  b = await seedTenant({ slug: `dsgvo-b-${s}` });
  mails = [];
  setEmailAdapter({ async send(m) { mails.push(m.text); } });
});

afterEach(async () => {
  resetEmailAdapter();
  for (const table of ["auth_authorization_codes", "auth_refresh_tokens", "auth_magic_link_tokens", "auth_authenticators", "devices", "invoices", "order_lines", "orders", "customers"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await clearTenants();
});

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("GET /v1/dsgvo/customers/{id}/export", () => {
  it("liefert alle Bereiche des Kunden, aber keinen Hash, Token oder internen Order-Teil", async () => {
    const id = await addCustomer(a, "Anna");
    const { order_id } = await seedEverything(a, id);
    const res = await exportAs(a, id);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toContain(`customer-export-${id}.json`);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toContain(MARK);
    const body = JSON.parse(text) as Body;
    expect(body.schema_version).toBe("dsgvo-export/2.0");
    expect(body.customer).toMatchObject({ id, name: "Anna", email: "anna@kunde.example", phone: "+49 30 1111111" });
    expect(body.addresses.billing.city).toBe("Berlin");
    expect(body.orders).toHaveLength(1);
    expect(body.orders[0]).toMatchObject({ id: order_id, invoice: { number: "RE-2026-0001" }, customer_snapshot: { name: "Anna" } });
    expect(body.orders[0]).not.toHaveProperty("plan");
    expect(body.invoices).toEqual([expect.objectContaining({ invoice_number: "RE-2026-0001", order_id })]);
    expect(body.returns).toEqual([]);
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]).not.toHaveProperty("push_token");
    expect(body.sign_in.authenticators[0]).not.toHaveProperty("secret_hash");
    expect(body.sign_in.login_codes[0]).toMatchObject({ email: "anna@kunde.example", attempts: 0 });
    expect(body.sign_in.login_codes[0]).not.toHaveProperty("code_hash");
    expect(body.sign_in.sessions).toHaveLength(1);
    expect(body.sign_in.authorizations[0]).toMatchObject({ client_id: "app" });
  });

  it("Mandantentrennung: Kunde von A ist von B aus nicht gefunden", async () => {
    const id = await addCustomer(a, "Anna");
    await seedEverything(a, id);
    const res = await exportAs(b, id);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("GH-CUST-001");
  });

  it("Export enthält nur Daten des einen Kunden", async () => {
    const anna = await addCustomer(a, "Anna");
    const bert = await addCustomer(a, "Bert");
    await seedEverything(a, bert);
    const body = (await (await exportAs(a, anna)).json()) as Body;
    expect(body.orders).toEqual([]);
    expect(body.invoices).toEqual([]);
    expect(body.devices).toEqual([]);
    expect(body.sign_in.sessions).toEqual([]);
  });

  it("einfache Mitarbeiter: 403, Inhaber: 200", async () => {
    const id = await addCustomer(a, "Anna");
    const path = `${BASE}/v1/dsgvo/customers/${id}/export`;
    const staff = await staffToken(a, "staff");
    expect((await SELF.fetch(path, { headers: { Authorization: `Bearer ${staff}` } })).status).toBe(403);
    const owner = await staffToken(a, "owner");
    expect((await SELF.fetch(path, { headers: { Authorization: `Bearer ${owner}` } })).status).toBe(200);
  });

  it("API-Key mit Scope read: 403", async () => {
    const id = await addCustomer(a, "Anna");
    const plain = `gh_${randomSecret(24)}`;
    const hmac = randomSecret(32);
    await env.DB.prepare("INSERT INTO api_keys (id, tenant_id, key_hash, hmac_secret, name, scope, created_at) VALUES (?, ?, ?, ?, 'lesen', 'read', ?)")
      .bind(newId("api_key"), a.tenant_id, await sha256Hex(plain), hmac, new Date().toISOString()).run();
    expect((await exportAs(a, id, { plain, hmac })).status).toBe(403);
  });

  it("alter Pfad customer-export ist weg", async () => {
    const id = await addCustomer(a, "Anna");
    const pathname = `/v1/dsgvo/customer-export/${id}`;
    const headers = await signedHeaders({ apiKey: a.api_key_plain, hmacSecret: a.hmac_secret, method: "GET", pathname });
    expect((await SELF.fetch(`${BASE}${pathname}`, { headers })).status).toBe(404);
  });
});
