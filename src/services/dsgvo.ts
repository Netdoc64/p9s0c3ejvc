/**
 * DSGVO-Pseudonymisierungs-Service.
 *
 * Realisiert das M04-OQ-Decision: "Soft-Delete als Default + Pseudonymisierung
 * für DSGVO-Anträge". 10-Jahre-Aufbewahrungspflicht für Bestelldaten vs. Recht
 * auf Vergessenwerden.
 *
 * Strategie:
 *  - PII-Felder (email, phone, name, addresses) werden durch deterministische
 *    Hash-Tags ersetzt (`<sha256:abc12345>`).
 *  - Customer-ID, tenant-Beziehungen und Bestellungen bleiben referenziert.
 *  - `pseudonymized_at` wird gesetzt — markiert den Customer als anonymisiert.
 *  - Audit-Log-Eintrag in customer.metadata.dsgvo[].
 *  - Mitbehandelt: Anmelde-Kennungen werden getaggt und widerrufen, Anmelde- und
 *    Autorisierungscodes gelöscht, Sitzungen widerrufen, Geräte (Push-Token) gelöscht.
 *  - Bewusst NICHT: `orders.customer_snapshot` (Rechnungsempfänger, § 147 AO),
 *    Einkaufsanforderungen (tragen keine PII, nur SKU/Menge/Lieferant).
 */
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Env } from "../env";
import { getDb, type DB } from "../db/client";
import { customers } from "../db/schema/customers";
import { orders } from "../db/schema/orders";
import { invoices } from "../db/schema/invoices";
import { devices } from "../db/schema/devices";
import { auth_authenticators, auth_authorization_codes, auth_magic_link_tokens, auth_refresh_tokens } from "../db/schema/auth";
import * as ordersRepo from "../repos/orders";
import * as customerOrders from "./customer-orders";
import { callReturns } from "./returns";
import { sha256Hex } from "../lib/crypto";
import { CodedError } from "../errors/catalog";

export interface PseudonymizeOptions {
  tenant_id: string;
  customer_id: string;
  /** Begründung (DSGVO-Antrag-ID, Datum, Bearbeiter). */
  reason: string;
  actor_id?: string;
}

export interface PseudonymizeResult {
  customer_id: string;
  pseudonymized_at: string;
  fields_replaced: string[];
  /** Was außerhalb der Kundenzeile mitbehandelt wurde (Anzahlen). */
  related: {
    authenticators_revoked: number;
    login_codes_deleted: number;
    sessions_revoked: number;
    authorization_codes_deleted: number;
    devices_removed: number;
  };
}

async function tag(value: string): Promise<string> {
  const h = await sha256Hex(value);
  return `<sha256:${h.slice(0, 12)}>`;
}

/**
 * DSGVO Art. 15 + 20 — Auskunft und Datenübertragbarkeit.
 *
 * Liefert alles, was zu EINEM Kunden EINES Mandanten gespeichert ist, als
 * selbst-konsistentes JSON. Jede Tabelle wird über eine POSITIVLISTE gelesen:
 * ein neues Feld (Hash, Token, interner Plan) gelangt erst in den Export, wenn
 * es hier ausdrücklich steht. Nie im Export: `secret_hash`, `code_hash`,
 * `token_hash`, `push_token`, `code_challenge`, Rechnungs-PDF-Schlüssel und
 * die internen Teile des Order-Dokuments (plan, audit, gates_log, Lager).
 */
export interface ExportOptions {
  tenant_id: string;
  customer_id: string;
}

export const EXPORT_SCHEMA_VERSION = "dsgvo-export/2.0";

/** Retouren-Fälle je Bestellung, über alle Seiten (der DO liefert 20 je Seite). */
async function returnsFor(env: Env, tenant_id: string, customer_id: string, order_id: string): Promise<unknown[]> {
  const out: unknown[] = [];
  let after: string | undefined;
  for (let page = 0; page < 50; page++) {
    const r = (await callReturns(env, tenant_id, order_id, { action: "list", actor: { role: "customer", id: customer_id }, after })) as { items: unknown[]; next: string | null };
    out.push(...r.items);
    if (!r.next) break;
    after = r.next;
  }
  return out;
}

export async function exportCustomerData(env: Env, opts: ExportOptions): Promise<Record<string, unknown>> {
  const db = getDb(env.DB);
  const { tenant_id, customer_id } = opts;
  const c = (await db.select().from(customers).where(and(eq(customers.id, customer_id), eq(customers.tenant_id, tenant_id))).limit(1))[0];
  if (!c) throw new CodedError("GH-CUST-001");

  const orderIds = (await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.tenant_id, tenant_id), eq(orders.customer_id, customer_id)))
    .orderBy(asc(orders.created_at))).map((o) => o.id);

  const orderEntries: unknown[] = [];
  const returnEntries: unknown[] = [];
  for (const id of orderIds) {
    const r = await ordersRepo.findById(db, tenant_id, id);
    if (!r) continue;
    orderEntries.push({ ...(await customerOrders.view(env, { tenant_id, customer_id }, r.doc)), customer_snapshot: r.doc.customer_snapshot });
    returnEntries.push(...(await returnsFor(env, tenant_id, customer_id, id)));
  }

  const invoiceRows = orderIds.length === 0 ? [] : await db.select({
    invoice_number: invoices.invoice_number, order_id: invoices.order_id, total_cents: invoices.total_cents,
    currency: invoices.currency, country: invoices.country, generated_at: invoices.generated_at, created_at: invoices.created_at,
  }).from(invoices).where(and(eq(invoices.tenant_id, tenant_id), inArray(invoices.order_id, orderIds)));

  const deviceRows = await db.select({
    id: devices.id, platform: devices.platform, app_version: devices.app_version, language: devices.language,
    timezone: devices.timezone, active: devices.active, last_seen_at: devices.last_seen_at, created_at: devices.created_at,
  }).from(devices).where(and(eq(devices.tenant_id, tenant_id), eq(devices.customer_id, customer_id)));

  const authenticators = await db.select({
    id: auth_authenticators.id, type: auth_authenticators.type, identifier: auth_authenticators.identifier,
    created_at: auth_authenticators.created_at, last_used_at: auth_authenticators.last_used_at, revoked_at: auth_authenticators.revoked_at,
  }).from(auth_authenticators).where(and(eq(auth_authenticators.tenant_id, tenant_id), eq(auth_authenticators.customer_id, customer_id)));

  const loginCodes = await db.select({
    id: auth_magic_link_tokens.id, email: auth_magic_link_tokens.email, created_at: auth_magic_link_tokens.created_at,
    expires_at: auth_magic_link_tokens.expires_at, consumed_at: auth_magic_link_tokens.consumed_at, attempts: auth_magic_link_tokens.attempts,
  }).from(auth_magic_link_tokens).where(and(eq(auth_magic_link_tokens.tenant_id, tenant_id), eq(auth_magic_link_tokens.customer_id, customer_id)));

  const sessions = await db.select({
    id: auth_refresh_tokens.id, client_id: auth_refresh_tokens.client_id, scope: auth_refresh_tokens.scope,
    issued_at: auth_refresh_tokens.issued_at, expires_at: auth_refresh_tokens.expires_at, rotated_at: auth_refresh_tokens.rotated_at,
    revoked_at: auth_refresh_tokens.revoked_at, revoke_reason: auth_refresh_tokens.revoke_reason,
  }).from(auth_refresh_tokens).where(and(eq(auth_refresh_tokens.tenant_id, tenant_id), eq(auth_refresh_tokens.customer_id, customer_id)));

  const authorizations = await db.select({
    client_id: auth_authorization_codes.client_id, redirect_uri: auth_authorization_codes.redirect_uri, scope: auth_authorization_codes.scope,
    created_at: auth_authorization_codes.created_at, expires_at: auth_authorization_codes.expires_at, consumed_at: auth_authorization_codes.consumed_at,
  }).from(auth_authorization_codes).where(and(eq(auth_authorization_codes.tenant_id, tenant_id), eq(auth_authorization_codes.customer_id, customer_id)));

  return {
    schema_version: EXPORT_SCHEMA_VERSION,
    exported_at: new Date().toISOString(),
    customer: {
      id: c.id, external_id: c.external_id, name: c.name, email: c.email, phone: c.phone,
      country: c.country, b2b_b2c: c.b2b_b2c, vat_id: c.vat_id, vat_status: c.vat_status, vies_checked_at: c.vies_checked_at,
      language: c.language, credit_limit_cents: c.credit_limit_cents, blocked: c.blocked === 1,
      metadata: safeJson(c.metadata), created_at: c.created_at, updated_at: c.updated_at, deleted_at: c.deleted_at,
    },
    addresses: safeJson(c.addresses),
    orders: orderEntries,
    invoices: invoiceRows,
    returns: returnEntries,
    devices: deviceRows.map((d) => ({ ...d, active: d.active === 1 })),
    sign_in: { authenticators, login_codes: loginCodes, sessions, authorizations },
    notes: [
      "Bestellungen und Rechnungen unterliegen der handels- und steuerrechtlichen Aufbewahrung (§ 147 AO, § 257 HGB) und werden bei einer Pseudonymisierung nicht gelöscht.",
      "Anmelde-Codes, Sitzungs- und Autorisierungscodes sind ohne den Code bzw. Token selbst aufgeführt; abgelaufene Einträge werden nach den Fristen in docs/datenschutz-fristen.md gelöscht.",
    ],
  };
}

function safeJson(raw: string | null): unknown {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

export async function pseudonymizeCustomer(db: DB, opts: PseudonymizeOptions): Promise<PseudonymizeResult> {
  const rows = await db.select().from(customers).where(and(eq(customers.id, opts.customer_id), eq(customers.tenant_id, opts.tenant_id))).limit(1);
  const c = rows[0];
  if (!c) throw new CodedError("GH-CUST-001");

  const now = new Date().toISOString();
  const metadata = JSON.parse(c.metadata) as Record<string, unknown>;
  const dsgvoLog = (metadata.dsgvo as Array<Record<string, unknown>> | undefined) ?? [];
  dsgvoLog.push({
    pseudonymized_at: now,
    reason: opts.reason,
    actor_id: opts.actor_id,
  });

  const replaced: string[] = [];
  const newName = await tag(c.name);
  replaced.push("name");
  let newEmail: string | null = null;
  if (c.email) { newEmail = await tag(c.email); replaced.push("email"); }
  let newPhone: string | null = null;
  if (c.phone) { newPhone = await tag(c.phone); replaced.push("phone"); }

  // Adressen: alle Strings durch tag-Hashes ersetzen, country/postal_code beibehalten
  // (für Steuer-/Audit-Zwecke wichtig).
  const addresses = JSON.parse(c.addresses) as Record<string, unknown>;
  const pseudonymizedAddresses: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(addresses)) {
    if (val && typeof val === "object") {
      const a = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(a)) {
        if (k === "country" || k === "postal_code") out[k] = v;
        else if (typeof v === "string") out[k] = await tag(v);
        else out[k] = v;
      }
      pseudonymizedAddresses[key] = out;
    } else {
      pseudonymizedAddresses[key] = val;
    }
  }
  replaced.push("addresses");

  // Anmeldedaten des Kunden: Kennungen (E-Mail/Telefon) tragen PII, Codes und
  // Sitzungen haben ohne den Kunden keinen Zweck mehr. Alles in EINEM Batch mit
  // dem Customer-Update — halb pseudonymisiert darf kein Kunde zurückbleiben.
  const own = (t: { tenant_id: AnySQLiteColumn; customer_id: AnySQLiteColumn }) =>
    and(eq(t.tenant_id, opts.tenant_id), eq(t.customer_id, opts.customer_id));
  const authenticators = await db.select({ id: auth_authenticators.id, identifier: auth_authenticators.identifier })
    .from(auth_authenticators).where(own(auth_authenticators));
  const counts = await Promise.all([
    db.select({ id: auth_magic_link_tokens.id }).from(auth_magic_link_tokens).where(own(auth_magic_link_tokens)),
    db.select({ id: auth_refresh_tokens.id }).from(auth_refresh_tokens).where(and(own(auth_refresh_tokens), isNull(auth_refresh_tokens.revoked_at))),
    db.select({ code_hash: auth_authorization_codes.code_hash }).from(auth_authorization_codes).where(own(auth_authorization_codes)),
    db.select({ id: devices.id }).from(devices).where(own(devices)),
  ]);
  // Erst taggen, dann bauen: ein awaiteter Drizzle-Query würde sofort laufen.
  const tagged = await Promise.all(authenticators.map(async (a) => ({ id: a.id, identifier: await tag(a.identifier) })));
  const authenticatorUpdates = tagged.map((a) =>
    db.update(auth_authenticators).set({ identifier: a.identifier, revoked_at: now })
      .where(and(eq(auth_authenticators.id, a.id), eq(auth_authenticators.tenant_id, opts.tenant_id))));

  // Defense-in-Depth: Tenant-Filter im UPDATE (#T-009).
  await db.batch([db.update(customers).set({
    name: newName,
    email: newEmail,
    phone: newPhone,
    addresses: JSON.stringify(pseudonymizedAddresses),
    metadata: JSON.stringify({ ...metadata, dsgvo: dsgvoLog, pseudonymized_at: now }),
    updated_at: now,
    deleted_at: now, // soft-delete + pseudonymize gemeinsam
  }).where(and(eq(customers.id, opts.customer_id), eq(customers.tenant_id, opts.tenant_id))),
  ...authenticatorUpdates,
  db.delete(auth_magic_link_tokens).where(own(auth_magic_link_tokens)),
  db.update(auth_refresh_tokens).set({ revoked_at: now, revoke_reason: "dsgvo_pseudonymized" })
    .where(and(own(auth_refresh_tokens), isNull(auth_refresh_tokens.revoked_at))),
  db.delete(auth_authorization_codes).where(own(auth_authorization_codes)),
  db.delete(devices).where(own(devices)),
  ]);

  return {
    customer_id: opts.customer_id,
    pseudonymized_at: now,
    fields_replaced: replaced,
    related: {
      authenticators_revoked: authenticators.length,
      login_codes_deleted: counts[0].length,
      sessions_revoked: counts[1].length,
      authorization_codes_deleted: counts[2].length,
      devices_removed: counts[3].length,
    },
  };
}
