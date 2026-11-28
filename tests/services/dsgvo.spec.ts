import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "../../src/db/client";
import { customers } from "../../src/db/schema/customers";
import { pseudonymizeCustomer } from "../../src/services/dsgvo";
import { clearTenants, seedTenant, type SeededTenant } from "../_setup/seed";
import { newId } from "../../src/lib/ids";
import { CodedError } from "../../src/errors/catalog";

let tenant: SeededTenant;

beforeEach(async () => {
  tenant = await seedTenant({ slug: "dsgvo-test" });
});

afterEach(async () => {
  for (const table of ["auth_authorization_codes", "auth_refresh_tokens", "auth_magic_link_tokens", "auth_authenticators", "devices"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.prepare("DELETE FROM customers").run();
  await clearTenants();
});

async function seedCustomer(): Promise<string> {
  const id = newId("customer");
  const now = new Date().toISOString();
  await getDb(env.DB).insert(customers).values({
    id,
    tenant_id: tenant.tenant_id,
    name: "Hannes Mustermann",
    email: "hannes@example.com",
    phone: "+49 30 12345678",
    country: "DE",
    b2b_b2c: "b2b",
    vat_id: "DE123456789",
    vat_status: "valid",
    addresses: JSON.stringify({
      billing: { line1: "Friedrichstrasse 1", postal_code: "10117", city: "Berlin", country: "DE" },
    }),
    metadata: "{}",
    created_at: now,
    updated_at: now,
  });
  return id;
}

describe("DSGVO Pseudonymisierung", () => {
  it("ersetzt name/email/phone durch sha256-Tags", async () => {
    const id = await seedCustomer();
    const r = await pseudonymizeCustomer(getDb(env.DB), {
      tenant_id: tenant.tenant_id,
      customer_id: id,
      reason: "DSGVO-Antrag-2026-001",
      actor_id: "k_admin",
    });
    expect(r.fields_replaced).toContain("name");
    expect(r.fields_replaced).toContain("email");
    expect(r.fields_replaced).toContain("phone");
    expect(r.fields_replaced).toContain("addresses");

    const after = (await getDb(env.DB).select().from(customers).where(eq(customers.id, id)).limit(1))[0];
    expect(after?.name).toMatch(/^<sha256:[0-9a-f]+>$/);
    expect(after?.email).toMatch(/^<sha256:[0-9a-f]+>$/);
    expect(after?.phone).toMatch(/^<sha256:[0-9a-f]+>$/);
    expect(after?.deleted_at).toBeTruthy();
  });

  it("behält country + postal_code in addresses (Steuer-Audit)", async () => {
    const id = await seedCustomer();
    await pseudonymizeCustomer(getDb(env.DB), { tenant_id: tenant.tenant_id, customer_id: id, reason: "test" });
    const after = (await getDb(env.DB).select().from(customers).where(eq(customers.id, id)).limit(1))[0];
    const addr = JSON.parse(after?.addresses ?? "{}") as { billing?: Record<string, unknown> };
    expect(addr.billing?.country).toBe("DE");
    expect(addr.billing?.postal_code).toBe("10117");
    expect(addr.billing?.line1).toMatch(/^<sha256:/);
    expect(addr.billing?.city).toMatch(/^<sha256:/);
  });

  it("Audit-Log in metadata.dsgvo[]", async () => {
    const id = await seedCustomer();
    await pseudonymizeCustomer(getDb(env.DB), {
      tenant_id: tenant.tenant_id, customer_id: id, reason: "request-001", actor_id: "k_admin",
    });
    const after = (await getDb(env.DB).select().from(customers).where(eq(customers.id, id)).limit(1))[0];
    const meta = JSON.parse(after?.metadata ?? "{}") as { dsgvo?: Array<Record<string, unknown>>; pseudonymized_at?: string };
    expect(meta.dsgvo?.[0]?.reason).toBe("request-001");
    expect(meta.dsgvo?.[0]?.actor_id).toBe("k_admin");
    expect(meta.pseudonymized_at).toBeTruthy();
  });

  it("hash ist deterministic — gleicher input → gleicher tag", async () => {
    const id1 = await seedCustomer();
    const id2 = newId("customer");
    const now = new Date().toISOString();
    // Zweiter Customer mit identischer Email
    await getDb(env.DB).insert(customers).values({
      id: id2, tenant_id: tenant.tenant_id, name: "Jemand Anderes",
      email: "hannes@example.com", country: "DE", b2b_b2c: "b2b",
      vat_status: "not_required",
      addresses: '{"billing":{"line1":"x","postal_code":"1","city":"x","country":"DE"}}',
      metadata: "{}", created_at: now, updated_at: now,
    });

    await pseudonymizeCustomer(getDb(env.DB), { tenant_id: tenant.tenant_id, customer_id: id1, reason: "x" });
    await pseudonymizeCustomer(getDb(env.DB), { tenant_id: tenant.tenant_id, customer_id: id2, reason: "y" });
    const a = (await getDb(env.DB).select().from(customers).where(eq(customers.id, id1)).limit(1))[0];
    const b = (await getDb(env.DB).select().from(customers).where(eq(customers.id, id2)).limit(1))[0];
    expect(a?.email).toBe(b?.email); // gleicher Hash → Korrelation möglich
    expect(a?.name).not.toBe(b?.name); // verschiedene Namen → verschiedene Hashes
  });

  it("Cross-Tenant: Customer von Tenant-A kann von Tenant-B aus nicht pseudonymisiert werden", async () => {
    const id = await seedCustomer();
    const otherTenant = await seedTenant({ slug: "dsgvo-other" });
    await expect(pseudonymizeCustomer(getDb(env.DB), {
      tenant_id: otherTenant.tenant_id, customer_id: id, reason: "x",
    })).rejects.toMatchObject({ code: "GH-CUST-001" });
  });

  it("behandelt Anmeldedaten und Geräte mit — nur des einen Kunden", async () => {
    const id = await seedCustomer();
    const other = newId("customer");
    const ts = new Date().toISOString();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await getDb(env.DB).insert(customers).values({ id: other, tenant_id: tenant.tenant_id, name: "Bleibt", country: "DE", b2b_b2c: "b2b", vat_status: "valid", addresses: "{}", metadata: "{}", created_at: ts, updated_at: ts });
    const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
    for (const c of [id, other]) {
      await run("INSERT INTO auth_authenticators (id, customer_id, tenant_id, type, identifier, created_at) VALUES (?, ?, ?, 'magic_link', ?, ?)", `aa_${c}`, c, tenant.tenant_id, `${c}@kunde.example`, ts);
      await run("INSERT INTO auth_magic_link_tokens (id, tenant_id, customer_id, email, code_hash, expires_at, created_at) VALUES (?, ?, ?, 'x@kunde.example', 'h', ?, ?)", `ml_${c}`, tenant.tenant_id, c, later, ts);
      await run("INSERT INTO auth_refresh_tokens (id, tenant_id, customer_id, token_hash, scope, family_id, issued_at, expires_at) VALUES (?, ?, ?, ?, 's', 'f', ?, ?)", `rt_${c}`, tenant.tenant_id, c, `h_${c}`, ts, later);
      await run("INSERT INTO auth_authorization_codes (code_hash, tenant_id, customer_id, client_id, code_challenge, code_challenge_method, scope, expires_at, created_at) VALUES (?, ?, ?, 'app', 'c', 'S256', 's', ?, ?)", `ac_${c}`, tenant.tenant_id, c, later, ts);
      await run("INSERT INTO devices (id, tenant_id, customer_id, platform, push_token, last_seen_at, created_at) VALUES (?, ?, ?, 'ios', ?, ?, ?)", `dv_${c}`, tenant.tenant_id, c, `push_${c}`, ts, ts);
    }
    const r = await pseudonymizeCustomer(getDb(env.DB), { tenant_id: tenant.tenant_id, customer_id: id, reason: "DSGVO-Antrag-2026-002 Mitbehandlung" });
    expect(r.related).toEqual({ authenticators_revoked: 1, login_codes_deleted: 1, sessions_revoked: 1, authorization_codes_deleted: 1, devices_removed: 1 });

    const one = <T>(sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).first<T>();
    const auth = await one<{ identifier: string; revoked_at: string | null }>("SELECT identifier, revoked_at FROM auth_authenticators WHERE id = ?", `aa_${id}`);
    expect(auth?.identifier).toMatch(/^<sha256:[0-9a-f]+>$/);
    expect(auth?.revoked_at).toBeTruthy();
    expect((await one<{ revoke_reason: string }>("SELECT revoke_reason FROM auth_refresh_tokens WHERE id = ?", `rt_${id}`))?.revoke_reason).toBe("dsgvo_pseudonymized");
    for (const [table, col] of [["auth_magic_link_tokens", "id"], ["auth_authorization_codes", "code_hash"], ["devices", "id"]] as const) {
      const prefix = { auth_magic_link_tokens: "ml", auth_authorization_codes: "ac", devices: "dv" }[table];
      expect(await one(`SELECT 1 AS x FROM ${table} WHERE ${col} = ?`, `${prefix}_${id}`), table).toBeNull();
      expect(await one(`SELECT 1 AS x FROM ${table} WHERE ${col} = ?`, `${prefix}_${other}`), `${table} (anderer Kunde)`).not.toBeNull();
    }
    const otherAuth = await one<{ identifier: string; revoked_at: string | null }>("SELECT identifier, revoked_at FROM auth_authenticators WHERE id = ?", `aa_${other}`);
    expect(otherAuth).toEqual({ identifier: `${other}@kunde.example`, revoked_at: null });
    expect((await one<{ revoked_at: string | null }>("SELECT revoked_at FROM auth_refresh_tokens WHERE id = ?", `rt_${other}`))?.revoked_at).toBeNull();
  });

  it("Customer existiert nicht → GH-CUST-001", async () => {
    const e = await pseudonymizeCustomer(getDb(env.DB), {
      tenant_id: tenant.tenant_id, customer_id: "cust_doesnotexist", reason: "x",
    }).catch((err) => err);
    expect(e).toBeInstanceOf(CodedError);
    expect((e as CodedError).code).toBe("GH-CUST-001");
  });
});
