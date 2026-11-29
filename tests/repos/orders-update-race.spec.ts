import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/db/client";
import { newId } from "../../src/lib/ids";
import * as ordersRepo from "../../src/repos/orders";
import type { OrderDoc } from "../../src/schemas/order";
import { customers } from "../../src/db/schema/customers";
import { clearTenants, seedTenant } from "../_setup/seed";

// Das Rennen aus docs/lasttest-2026-11.md: zwei Aufrufe lesen denselben Stand
// (gleiche Version), einer schreibt zuerst. Der Verlierer darf dann NICHTS
// schreiben — weder den Auftrag noch Positionen noch Outbox-Einträge.

let TENANT = "";
let CUST = "";

function draft(id: string): OrderDoc {
  const ts = new Date().toISOString();
  return {
    meta: { schema_version: "order-document/1.0", doc_type: "order", id, tenant_id: TENANT, parent_order_id: null },
    customer_id: CUST,
    customer_snapshot: {},
    source: { channel: "mobile_app" },
    actor: { type: "customer", id: CUST },
    lines: [{ line_no: 1, sku_id: "sku_start", qty: 1, unit_price_cents: null, tax_scheme: null, tax_rate_pct: null, tax_rule_id: null, line_total_cents: null, reservation_id: null, resolution: {} }],
    totals: { subtotal_cents: 0, tax_cents: 0, total_cents: 0, currency: "EUR" },
    state: { current: "draft", history: [{ from: null, to: "draft", ts }] },
    plan: { next_steps: [], executed_steps: [] },
    external_refs: {},
    issues: { blocking: [], warnings: [] },
    gates_log: {},
    audit: {},
  } as unknown as OrderDoc;
}

function withLine(doc: OrderDoc, sku_id: string, topic: string): OrderDoc {
  return {
    ...doc,
    lines: [{ ...doc.lines[0]!, sku_id, qty: 7 }],
    external_refs: { ...doc.external_refs, _pending_emits: [{ topic, payload: { by: sku_id } }] },
  };
}

async function lines(id: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT sku_id FROM order_lines WHERE order_id = ? ORDER BY line_no").bind(id).all<{ sku_id: string }>();
  return r.results.map((x) => x.sku_id);
}

async function topics(id: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT topic FROM outbox_events WHERE aggregate_id = ? ORDER BY topic").bind(id).all<{ topic: string }>();
  return r.results.map((x) => x.topic);
}

let id: string;
beforeEach(async () => {
  TENANT = (await seedTenant({ slug: `race-${Math.random().toString(36).slice(2, 8)}` })).tenant_id;
  CUST = newId("customer");
  const now = new Date().toISOString();
  await getDb(env.DB).insert(customers).values({ id: CUST, tenant_id: TENANT, name: "Rennen", email: "rennen@kunde.example", country: "DE", b2b_b2c: "b2b", vat_status: "valid", addresses: "{}", metadata: "{}", created_at: now, updated_at: now });
  id = newId("order");
  await ordersRepo.create(getDb(env.DB), draft(id));
});

afterEach(async () => {
  await env.DB.prepare("DELETE FROM outbox_events WHERE tenant_id = ?").bind(TENANT).run();
  await env.DB.prepare("DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ?)").bind(TENANT).run();
  await env.DB.prepare("DELETE FROM orders WHERE tenant_id = ?").bind(TENANT).run();
  await env.DB.prepare("DELETE FROM customers WHERE tenant_id = ?").bind(TENANT).run();
  await clearTenants();
});

describe("ordersRepo: Versionsprüfung gilt für den ganzen Batch", () => {
  it("update: der Verlierer überschreibt weder Positionen noch legt er Outbox-Events an", async () => {
    const db = getDb(env.DB);
    const start = await ordersRepo.requireById(db, TENANT, id);
    // A liest den Stand, hält im Mutator an; währenddessen schreibt B mit DERSELBEN Version.
    const a = ordersRepo.update(db, TENANT, id, start.etag, async (doc) => {
      await ordersRepo.update(db, TENANT, id, start.etag, (d) => withLine(d, "sku_winner", "race.winner.v1"));
      return withLine(doc, "sku_loser", "race.loser.v1");
    });
    await expect(a).rejects.toMatchObject({ code: "GH-ORDER-002" });
    expect(await lines(id)).toEqual(["sku_winner"]);
    expect(await topics(id)).toEqual(["race.winner.v1"]);
  });

  it("save ohne Vorab-Lesen: veraltete Version schreibt nichts", async () => {
    const db = getDb(env.DB);
    const start = await ordersRepo.requireById(db, TENANT, id);
    await ordersRepo.save(db, TENANT, id, start.etag, withLine(start.doc, "sku_winner", "race.winner.v1"));
    await expect(ordersRepo.save(db, TENANT, id, start.etag, withLine(start.doc, "sku_loser", "race.loser.v1")))
      .rejects.toMatchObject({ code: "GH-ORDER-002" });
    expect(await lines(id)).toEqual(["sku_winner"]);
    expect(await topics(id)).toEqual(["race.winner.v1"]);
  });

  it("save gleichzeitig: genau einer gewinnt, und nur seine Positionen und Events stehen", async () => {
    const db = getDb(env.DB);
    const start = await ordersRepo.requireById(db, TENANT, id);
    const results = await Promise.allSettled(["x", "y", "z"].map((k) =>
      ordersRepo.save(db, TENANT, id, start.etag, withLine(start.doc, `sku_${k}`, `race.${k}.v1`))));
    const won = results.flatMap((r, i) => r.status === "fulfilled" ? [["x", "y", "z"][i]!] : []);
    expect(won).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "GH-ORDER-002" });
    expect(await lines(id)).toEqual([`sku_${won[0]}`]);
    expect(await topics(id)).toEqual([`race.${won[0]}.v1`]);
  });

  it("save mit fremdem Tenant schreibt nichts", async () => {
    const db = getDb(env.DB);
    const start = await ordersRepo.requireById(db, TENANT, id);
    await expect(ordersRepo.save(db, "t_other", id, start.etag, withLine(start.doc, "sku_x", "race.x.v1")))
      .rejects.toMatchObject({ code: "GH-ORDER-002" });
    expect(await lines(id)).toEqual(["sku_start"]);
    expect(await topics(id)).toEqual([]);
  });
});
