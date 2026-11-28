import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEmailAdapter, setEmailAdapter } from "../../src/auth/email";
import { issueTokenPair } from "../../src/auth/token-issuance";
import { requestStaffCode, verifyStaffCode } from "../../src/auth/staff";
import * as stockSvc from "../../src/services/stock";
import { clearTenants, seedTenant, type SeededTenant } from "../_setup/seed";

const ADMIN = (env as unknown as { ADMIN_API_KEY: string }).ADMIN_API_KEY;
const BASE = "https://example.com";
const CLIENT = { "X-Client-Version": "1.0.0", "X-Client-Platform": "ios" };

let t: SeededTenant;
let mails: Array<{ to: string; text: string }>;

beforeEach(async () => {
  t = await seedTenant({ slug: "staff-a" });
  mails = [];
  setEmailAdapter({ async send(m) { mails.push({ to: m.to, text: m.text }); } });
});
afterEach(async () => {
  resetEmailAdapter();
  await env.DB.prepare("DELETE FROM customers").run();
  await clearTenants();
});

async function addViaAdmin(email: string, role?: string) {
  return SELF.fetch(`${BASE}/admin/tenants/staff-a/staff`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, ...(role ? { role } : {}) }),
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Tenant-Slug": "staff-a", ...headers },
    body: JSON.stringify(body),
  });
}

async function login(email: string): Promise<string> {
  expect((await post("/v1/auth/staff/code/request", { email })).status).toBe(200);
  const code = /Anmelde-Code: ([2-9A-HJ-NP-Z]{8})/.exec(mails.at(-1)?.text ?? "")?.[1];
  expect(code).toBeTruthy();
  const res = await post("/v1/auth/staff/code/verify", { email, code });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

const bearer = (tok: string) => ({ Authorization: `Bearer ${tok}` });

describe("Mitarbeiter-Anmeldung", () => {
  it("Inhaber anlegen (Admin), per Code anmelden, Tenant-API mit dem Token nutzen", async () => {
    expect((await addViaAdmin("Chefin@Firma.example")).status).toBe(201);
    const tok = await login("chefin@firma.example");
    const me = await SELF.fetch(`${BASE}/v1/staff/me`, { headers: bearer(tok) });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: "chefin@firma.example", role: "owner" });
    expect((await SELF.fetch(`${BASE}/v1/customers`, { headers: bearer(tok) })).status).toBe(200);
  });

  it("unbekannte Adresse: gleiche Antwort, keine Mail", async () => {
    const res = await post("/v1/auth/staff/code/request", { email: "niemand@firma.example" });
    expect(res.status).toBe(200);
    expect(mails).toHaveLength(0);
  });

  it("Kunden-Token kommt nicht in den Tenant-Bereich, Mitarbeiter-Token nicht in den Kundenbereich", async () => {
    const cust = await SELF.fetch(`${BASE}/v1/customers`, { method: "GET" });
    expect(cust.status).toBe(401);
    await env.DB.prepare("INSERT INTO customers (id, tenant_id, name, email, country, b2b_b2c, created_at, updated_at) VALUES ('cust_x', ?, 'K', 'k@firma.example', 'DE', 'b2b', ?, ?)")
      .bind(t.tenant_id, new Date().toISOString(), new Date().toISOString()).run();
    const pair = await issueTokenPair(env as never, t.tenant_id, "cust_x", ["customer_self"]);
    expect((await SELF.fetch(`${BASE}/v1/customers`, { headers: bearer(pair.access_token) })).status).toBe(401);

    await addViaAdmin("chef@firma.example");
    const staffTok = await login("chef@firma.example");
    expect((await SELF.fetch(`${BASE}/v1/customer/me`, { headers: { ...CLIENT, ...bearer(staffTok) } })).status).toBe(401);
  });

  it("nach fünf Fehlversuchen gilt auch der richtige Code nicht mehr (Dienst, ohne Rate-Limit)", async () => {
    await addViaAdmin("chef@firma.example");
    const r = await requestStaffCode(env as never, t.tenant_id, "chef@firma.example");
    const code = r.code as string;
    const falsch = code[0] === "A" ? "B" + code.slice(1) : "A" + code.slice(1);
    for (let i = 0; i < 5; i++) {
      await expect(verifyStaffCode(env as never, t.tenant_id, "chef@firma.example", falsch)).rejects.toMatchObject({ code: "GH-AUTH-006" });
    }
    await expect(verifyStaffCode(env as never, t.tenant_id, "chef@firma.example", code)).rejects.toMatchObject({ code: "GH-AUTH-006" });
  });

  it("über HTTP bremst zusätzlich das Rate-Limit (5 je Minute)", async () => {
    await addViaAdmin("chef@firma.example");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post("/v1/auth/staff/code/verify", { email: "chef@firma.example", code: "AAAAAAAA" })).status);
    expect(statuses.at(-1)).toBe(429);
  });

  it("ein Code gilt einmal", async () => {
    await addViaAdmin("chef@firma.example");
    await post("/v1/auth/staff/code/request", { email: "chef@firma.example" });
    const code = /Anmelde-Code: (\w{8})/.exec(mails.at(-1)?.text ?? "")?.[1] as string;
    expect((await post("/v1/auth/staff/code/verify", { email: "chef@firma.example", code })).status).toBe(200);
    expect((await post("/v1/auth/staff/code/verify", { email: "chef@firma.example", code })).status).toBe(410);
  });

  it("nur der Inhaber verwaltet Mitarbeiter; gesperrt ist sofort draußen", async () => {
    await addViaAdmin("chef@firma.example");
    const owner = await login("chef@firma.example");
    const add = await SELF.fetch(`${BASE}/v1/staff`, { method: "POST", headers: { ...bearer(owner), "Content-Type": "application/json" }, body: JSON.stringify({ email: "lager@firma.example" }) });
    expect(add.status).toBe(201);
    const lagerId = ((await add.json()) as { id: string }).id;

    const lager = await login("lager@firma.example");
    expect((await SELF.fetch(`${BASE}/v1/staff`, { headers: bearer(lager) })).status).toBe(200);
    const versuch = await SELF.fetch(`${BASE}/v1/staff`, { method: "POST", headers: { ...bearer(lager), "Content-Type": "application/json" }, body: JSON.stringify({ email: "x@firma.example" }) });
    expect(versuch.status).toBe(403);

    expect((await SELF.fetch(`${BASE}/v1/staff/${lagerId}`, { method: "DELETE", headers: bearer(owner) })).status).toBe(204);
    expect((await SELF.fetch(`${BASE}/v1/customers`, { headers: bearer(lager) })).status).toBe(401);
  });

  it("doppelte Adresse: 409", async () => {
    expect((await addViaAdmin("chef@firma.example")).status).toBe(201);
    expect((await addViaAdmin("CHEF@firma.example")).status).toBe(409);
  });

  it("CORS: Dashboard-Origin darf den Tenant-Bereich, aber nicht den Kundenbereich", async () => {
    const pre = (path: string, origin: string) => SELF.fetch(`${BASE}${path}`, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET" } });
    expect((await pre("/v1/customers", "https://admin.pilot.example")).headers.get("Access-Control-Allow-Origin")).toBe("https://admin.pilot.example");
    expect((await pre("/v1/customers", "https://boese.example")).headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect((await pre("/v1/customer/me", "https://admin.pilot.example")).headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("Review-Funde: Rechte", () => {
  it("einfache Mitarbeiter dürfen keine Webhooks anlegen und nicht pseudonymisieren", async () => {
    await addViaAdmin("chef@firma.example");
    const owner = await login("chef@firma.example");
    await SELF.fetch(`${BASE}/v1/staff`, { method: "POST", headers: { ...bearer(owner), "Content-Type": "application/json" }, body: JSON.stringify({ email: "lager@firma.example" }) });
    const lager = await login("lager@firma.example");
    const h = { ...bearer(lager), "Content-Type": "application/json" };
    expect((await SELF.fetch(`${BASE}/v1/webhooks`, { method: "POST", headers: h, body: JSON.stringify({ url: "https://hooks.example.com/x", topic_filter: "*" }) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/dsgvo/pseudonymize-customer`, { method: "POST", headers: h, body: JSON.stringify({ customer_id: "cust_x" }) })).status).toBe(403);
  });

  it("Webhook merkt sich den Ersteller; beim Sperren sieht der Inhaber dessen Webhooks", async () => {
    await addViaAdmin("chef@firma.example");
    const owner = await login("chef@firma.example");
    const add = await SELF.fetch(`${BASE}/v1/staff`, { method: "POST", headers: { ...bearer(owner), "Content-Type": "application/json" }, body: JSON.stringify({ email: "zweit@firma.example", role: "owner" }) });
    const zweitId = ((await add.json()) as { id: string }).id;
    const zweit = await login("zweit@firma.example");
    const wh = await SELF.fetch(`${BASE}/v1/webhooks`, { method: "POST", headers: { ...bearer(zweit), "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://hooks.example.com/x" }) });
    expect(wh.status).toBe(201);
    const whId = ((await wh.json()) as { id: string }).id;

    const list = (await (await SELF.fetch(`${BASE}/v1/webhooks`, { headers: bearer(owner) })).json()) as { items: Array<{ id: string; created_by: string }> };
    expect(list.items.find((i) => i.id === whId)?.created_by).toBe(`staff:${zweitId}`);

    expect((await SELF.fetch(`${BASE}/v1/staff/${zweitId}`, { method: "DELETE", headers: bearer(owner) })).status).toBe(204);
    const seine = await SELF.fetch(`${BASE}/v1/staff/${zweitId}/webhooks`, { headers: bearer(owner) });
    expect(seine.status).toBe(200);
    expect(((await seine.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([whId]);

    await SELF.fetch(`${BASE}/v1/webhooks/${whId}`, { method: "DELETE", headers: bearer(owner) });
    expect(((await (await SELF.fetch(`${BASE}/v1/staff/${zweitId}/webhooks`, { headers: bearer(owner) })).json()) as { items: unknown[] }).items).toEqual([]);
    expect((await SELF.fetch(`${BASE}/v1/staff/stf_gibtsnicht/webhooks`, { headers: bearer(owner) })).status).toBe(404);
    await env.DB.prepare("DELETE FROM webhook_subscriptions").run();
  });

  it("höchstens 5 Codes je Mitarbeiter in 15 Minuten", async () => {
    await addViaAdmin("chef@firma.example");
    const { requestStaffCode: req } = await import("../../src/auth/staff");
    const results = [];
    for (let i = 0; i < 7; i++) results.push((await req(env as never, t.tenant_id, "chef@firma.example")).code);
    expect(results.filter(Boolean)).toHaveLength(5);
  });
});

describe("Dashboard-Verträge (#34)", () => {
  it("Einlösen liefert tenant_id und roles", async () => {
    await addViaAdmin("chef@firma.example");
    await post("/v1/auth/staff/code/request", { email: "chef@firma.example" });
    const code = /Anmelde-Code: (\w{8})/.exec(mails.at(-1)?.text ?? "")?.[1];
    const body = (await (await post("/v1/auth/staff/code/verify", { email: "chef@firma.example", code })).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ tenant_id: t.tenant_id, role: "owner", roles: ["owner"], token_type: "Bearer" });
  });

  it("Bestandsübersicht: leer ist 200, danach seitenweise mit Cursor, ohne Anmeldung 401", async () => {
    await addViaAdmin("chef@firma.example");
    const tok = await login("chef@firma.example");
    const leer = await SELF.fetch(`${BASE}/v1/stock/overview`, { headers: bearer(tok) });
    expect(leer.status).toBe(200);
    expect(await leer.json()).toEqual({ items: [], next_cursor: null });
    expect((await SELF.fetch(`${BASE}/v1/stock/overview`)).status).toBe(401);

    const E = env as never;
    for (const sku of ["sku_a", "sku_b", "sku_c"]) {
      await stockSvc.adjust(E, { tenant_id: t.tenant_id, warehouse_id: "wh_1", sku_id: sku, qty_delta: 5, reason: "test" });
    }
    const s1 = (await (await SELF.fetch(`${BASE}/v1/stock/overview?limit=2`, { headers: bearer(tok) })).json()) as { items: Array<Record<string, unknown>>; next_cursor: string | null };
    expect(s1.items).toEqual([
      { warehouse_id: "wh_1", sku_id: "sku_a", available: 5, reserved: 0 },
      { warehouse_id: "wh_1", sku_id: "sku_b", available: 5, reserved: 0 },
    ]);
    expect(s1.next_cursor).toBeTruthy();
    const s2 = (await (await SELF.fetch(`${BASE}/v1/stock/overview?limit=2&cursor=${s1.next_cursor}`, { headers: bearer(tok) })).json()) as { items: Array<Record<string, unknown>>; next_cursor: string | null };
    expect(s2.items.map((i) => i.sku_id)).toEqual(["sku_c"]);
    expect(s2.next_cursor).toBeNull();
    expect((await SELF.fetch(`${BASE}/v1/stock/overview?limit=51`, { headers: bearer(tok) })).status).toBe(400);
    await env.DB.prepare("DELETE FROM stock_movements").run();
  });
});
