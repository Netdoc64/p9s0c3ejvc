import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/db/client";
import { customers } from "../../src/db/schema/customers";
import { newId } from "../../src/lib/ids";
import { RETENTION_DAYS, purgeExpired } from "../../src/services/dsgvo-retention";
import { getJobsByCron } from "../../src/cron";
import { clearTenants, seedTenant, type SeededTenant } from "../_setup/seed";

const docs = import.meta.glob("/docs/datenschutz-fristen.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-28T03:30:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

let t: SeededTenant;
let cust: string;
let staff: string;

const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
const ids = async (sql: string) => ((await env.DB.prepare(sql).all<{ id: string }>()).results ?? []).map((r) => r.id).sort();

beforeEach(async () => {
  t = await seedTenant();
  cust = newId("customer");
  const ts = new Date().toISOString();
  await getDb(env.DB).insert(customers).values({ id: cust, tenant_id: t.tenant_id, name: "Anna", country: "DE", b2b_b2c: "b2b", vat_status: "valid", addresses: "{}", metadata: "{}", created_at: ts, updated_at: ts });
  staff = newId("event");
  await run("INSERT INTO staff_users (id, tenant_id, email, role, created_at) VALUES (?, ?, 'chef@firma.example', 'owner', ?)", staff, t.tenant_id, ts);
});

afterEach(async () => {
  for (const table of ["webhook_deliveries", "outbox_events", "webhook_subscriptions", "cron_runs", "auth_authorization_codes", "auth_refresh_tokens", "auth_magic_link_tokens", "orders", "invoices", "customers"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await clearTenants();
});

describe("purgeExpired", () => {
  it("Anmelde-Codes: löscht nur, was länger als die Frist abgelaufen ist", async () => {
    const f = RETENTION_DAYS.customer_login_codes;
    for (const [id, exp, consumed] of [["ml_alt", ago(f + 1), null], ["ml_alt_verbraucht", ago(f + 2), ago(f + 2)], ["ml_frisch", ago(f - 1), ago(f - 1)], ["ml_gueltig", ago(-1), null]] as const) {
      await run("INSERT INTO auth_magic_link_tokens (id, tenant_id, customer_id, email, code_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, 'a@kunde.example', 'h', ?, ?, ?)", id, t.tenant_id, cust, exp, consumed, exp);
    }
    for (const [id, exp] of [["sc_alt", ago(RETENTION_DAYS.staff_login_codes + 1)], ["sc_frisch", ago(1)]] as const) {
      await run("INSERT INTO staff_login_codes (id, tenant_id, staff_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, 'h', ?, ?)", id, t.tenant_id, staff, exp, exp);
    }
    const counts = await purgeExpired(env.DB, NOW);
    expect(counts.customer_login_codes).toBe(2);
    expect(counts.staff_login_codes).toBe(1);
    expect(await ids("SELECT id FROM auth_magic_link_tokens")).toEqual(["ml_frisch", "ml_gueltig"]);
    expect(await ids("SELECT id FROM staff_login_codes")).toEqual(["sc_frisch"]);
  });

  it("Autorisierungscodes: nur abgelaufene jenseits der Frist", async () => {
    for (const [code, exp] of [["ac_alt", ago(RETENTION_DAYS.authorization_codes + 1)], ["ac_frisch", ago(0.5)], ["ac_gueltig", ago(-0.01)]] as const) {
      await run("INSERT INTO auth_authorization_codes (code_hash, tenant_id, customer_id, client_id, code_challenge, code_challenge_method, scope, expires_at, created_at) VALUES (?, ?, ?, 'app', 'c', 'S256', 's', ?, ?)", code, t.tenant_id, cust, exp, exp);
    }
    await purgeExpired(env.DB, NOW);
    expect(await ids("SELECT code_hash AS id FROM auth_authorization_codes")).toEqual(["ac_frisch", "ac_gueltig"]);
  });

  it("Refresh-Tokens: Familie fällt erst, wenn ihr jüngstes Token lange genug abgelaufen ist", async () => {
    const f = RETENTION_DAYS.refresh_token_families;
    const rows: Array<[string, string, string]> = [
      ["rt_tot_1", "fam_tot", ago(f + 60)], ["rt_tot_2", "fam_tot", ago(f + 1)],
      // altes, rotiertes Glied einer lebenden Familie bleibt für die Replay-Erkennung
      ["rt_lebt_alt", "fam_lebt", ago(f + 60)], ["rt_lebt_neu", "fam_lebt", ago(-30)],
    ];
    for (const [id, fam, exp] of rows) {
      await run("INSERT INTO auth_refresh_tokens (id, tenant_id, customer_id, token_hash, scope, family_id, issued_at, expires_at) VALUES (?, ?, ?, ?, 's', ?, ?, ?)", id, t.tenant_id, cust, `h_${id}`, fam, exp, exp);
    }
    const counts = await purgeExpired(env.DB, NOW);
    expect(counts.refresh_token_families).toBe(2);
    expect(await ids("SELECT id FROM auth_refresh_tokens")).toEqual(["rt_lebt_alt", "rt_lebt_neu"]);
  });

  it("cron_runs: alte abgeschlossene weg, laufende und junge bleiben", async () => {
    const f = RETENTION_DAYS.cron_runs;
    for (const [id, start, status] of [["cr_alt", ago(f + 1), "success"], ["cr_alt_laeuft", ago(f + 1), "running"], ["cr_jung", ago(1), "failed"]] as const) {
      await run("INSERT INTO cron_runs (id, job_id, started_at, status) VALUES (?, 'x', ?, ?)", id, start, status);
    }
    await purgeExpired(env.DB, NOW);
    expect(await ids("SELECT id FROM cron_runs")).toEqual(["cr_alt_laeuft", "cr_jung"]);
  });

  it("Outbox: nur zugestellte nach Frist, samt Zustellprotokoll; offene und junge dead_letter bleiben", async () => {
    const f = RETENTION_DAYS.delivered_outbox_events;
    const ts = new Date().toISOString();
    await run("INSERT INTO webhook_subscriptions (id, tenant_id, url, signing_secret, created_at, updated_at) VALUES ('ws_1', ?, 'https://hooks.example.com/x', 's', ?, ?)", t.tenant_id, ts, ts);
    const events: Array<[string, string, string | null, string]> = [
      ["ev_alt", "delivered", ago(f + 1), ago(f + 2)],
      ["ev_jung", "delivered", ago(1), ago(1)],
      ["ev_dead", "dead_letter", null, ago(f + 2)], // jünger als die dead_letter-Frist
      ["ev_offen", "pending", null, ago(f + 100)],
    ];
    for (const [id, status, delivered, created] of events) {
      await run("INSERT INTO outbox_events (id, tenant_id, topic, aggregate_id, payload, status, created_at, delivered_at) VALUES (?, ?, 'order.confirmed.v1', 'o', '{}', ?, ?, ?)", id, t.tenant_id, status, created, delivered);
      await run("INSERT INTO webhook_deliveries (id, event_id, subscription_id, status, attempt, created_at) VALUES (?, ?, 'ws_1', 'delivered', 1, ?)", `wd_${id}`, id, created);
    }
    const counts = await purgeExpired(env.DB, NOW);
    expect(counts.delivered_outbox_events).toBe(1);
    expect(counts.dead_letter_outbox_events).toBe(0);
    expect(await ids("SELECT id FROM outbox_events")).toEqual(["ev_dead", "ev_jung", "ev_offen"]);
    expect(await ids("SELECT id FROM webhook_deliveries")).toEqual(["wd_ev_dead", "wd_ev_jung", "wd_ev_offen"]);
  });

  it("dead_letter: nach 90 Tagen ab Anlage weg, samt Zustellprotokoll; jüngere bleiben", async () => {
    const f = RETENTION_DAYS.dead_letter_outbox_events;
    const ts = new Date().toISOString();
    await run("INSERT INTO webhook_subscriptions (id, tenant_id, url, signing_secret, created_at, updated_at) VALUES ('ws_d', ?, 'https://hooks.example.com/x', 's', ?, ?)", t.tenant_id, ts, ts);
    for (const [id, created] of [["dl_alt", ago(f + 1)], ["dl_jung", ago(f - 1)]] as const) {
      await run("INSERT INTO outbox_events (id, tenant_id, topic, aggregate_id, payload, status, created_at) VALUES (?, ?, 'order.confirmed.v1', 'o', '{}', 'dead_letter', ?)", id, t.tenant_id, created);
      await run("INSERT INTO webhook_deliveries (id, event_id, subscription_id, status, attempt, created_at) VALUES (?, ?, 'ws_d', 'failed', 8, ?)", `wd_${id}`, id, created);
    }
    const counts = await purgeExpired(env.DB, NOW);
    expect(counts.dead_letter_outbox_events).toBe(1);
    expect(await ids("SELECT id FROM outbox_events")).toEqual(["dl_jung"]);
    expect(await ids("SELECT id FROM webhook_deliveries")).toEqual(["wd_dl_jung"]);
  });

  it("Rechnungen und Bestellungen bleiben unberührt, egal wie alt", async () => {
    const old = ago(20 * 365);
    await run("INSERT INTO orders (id, tenant_id, customer_id, state_current, currency, etag, created_at, updated_at) VALUES ('ord_alt', ?, ?, 'paid', 'EUR', 'e', ?, ?)", t.tenant_id, cust, old, old);
    await run("INSERT INTO invoices (id, tenant_id, order_id, invoice_number, total_cents, currency, country, created_at, updated_at) VALUES ('inv_alt', ?, 'ord_alt', 'RE-1', 100, 'EUR', 'DE', ?, ?)", t.tenant_id, old, old);
    await purgeExpired(env.DB, NOW);
    expect(await ids("SELECT id FROM orders")).toEqual(["ord_alt"]);
    expect(await ids("SELECT id FROM invoices")).toEqual(["inv_alt"]);
  });
});

describe("Job und Doku", () => {
  it("dsgvo-retention läuft täglich zusammen mit secret-rotation-cleanup", () => {
    expect(getJobsByCron("30 3 * * *").map((j) => j.id)).toEqual(["secret-rotation-cleanup", "dsgvo-retention"]);
  });

  it("Fristen-Tabelle in docs/datenschutz-fristen.md stimmt mit RETENTION_DAYS überein", () => {
    const md = Object.values(docs)[0] ?? "";
    const block = md.split("<!-- fristen:start -->")[1]?.split("<!-- fristen:end -->")[0] ?? "";
    const rows = block.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Daten") && !l.startsWith("|---"));
    const fromDocs = Object.fromEntries(rows.map((l) => {
      const cells = l.split("|").map((c) => c.trim());
      return [cells[3]?.replace(/`/g, ""), Number(cells[4])];
    }));
    expect(fromDocs).toEqual({ ...RETENTION_DAYS });
  });
});
