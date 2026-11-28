/**
 * Last-Tenant für den Lasttest der heißen Wege (scripts/load-hot-paths.ts).
 *
 * Legt einen Tenant in realistischer Größe an: 500 Artikel, 50 Kunden, ein
 * Datei-Lieferant mit 500 Angeboten (jeder Artikel ist verknüpft), Preisliste
 * mit Mengenstaffel, Kundensonderpreise, Quellenmix-Regel. Eigenbestand bucht
 * erst `load-hot-paths.ts prepare` über die API (das Bestandsobjekt kennt nur,
 * was durch die API kommt).
 *
 * Nur für Staging oder lokal — Production verweigert das Skript.
 *
 *   pnpm tsx scripts/seed-load.ts --remote --env staging --out <datei.json>
 *   pnpm tsx scripts/seed-load.ts --remote --env staging --drop
 *
 * Die Zugangsdaten (API-Key, HMAC, JWT-Secret des Test-Tenants) gehen NUR in
 * die --out-Datei, nie auf die Konsole; die Datei gehört außerhalb des Repos.
 * Das Lastskript liest sie aus der Umgebung: LOAD_TENANT_JSON = Inhalt der Datei.
 * --drop löscht alle Zeilen des Tenants wieder (D1); Rechnungs-PDFs in R2
 * liegen unter `<tenant>/invoices/` und werden getrennt entfernt.
 */
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createHash, randomBytes } from "node:crypto";

const { values } = parseArgs({
  options: {
    remote: { type: "boolean", default: false },
    env: { type: "string" },
    out: { type: "string" },
    drop: { type: "boolean", default: false },
    products: { type: "string", default: "500" },
    customers: { type: "string", default: "50" },
  },
  strict: true,
});
if (values.env === "production" || (values.remote && values.env !== "staging")) {
  console.error("seed-load läuft nur lokal oder mit --remote --env staging.");
  process.exit(1);
}
const TARGET = `${values.remote ? "--remote" : "--local"} ${values.env ? `--env ${values.env}` : ""}`;

export const LOAD_TENANT = "t_loadtest";
const T = LOAD_TENANT;
const WH = "wh_load_main";
const PL = "pl_load_default";
const CONN = "lasttest-lieferant";
const NP = Number(values.products);
const NC = Number(values.customers);

const statements: string[] = [];
const exec = (sql: string) => statements.push(sql.replace(/\s+/g, " ").trim());
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const pad = (n: number, w: number) => String(n).padStart(w, "0");

function flush(): void {
  const dir = mkdtempSync(join(tmpdir(), "seed-load-"));
  const file = join(dir, "seed.sql");
  writeFileSync(file, statements.map((s) => `${s};`).join("\n"), "utf-8");
  try {
    execSync(`wrangler d1 execute DB ${TARGET} --file ${JSON.stringify(file)}`, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" });
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string };
    console.error(`D1 fehlgeschlagen:\n${e.stderr ?? ""}\n${e.stdout ?? ""}`);
    process.exit(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (values.drop) {
  // Kinder vor Eltern; Tabellen ohne tenant_id über ihren Elternschlüssel.
  const byTenant = [
    "supplier_purchase_requests", "product_sourcing_state", "product_sources", "sourcing_rules",
    "tenant_module_credentials", "tenant_modules", "staff_login_codes", "staff_users", "api_key_issuances",
    "customer_order_operations", "supplier_dispatches", "supplier_purchase_orders",
    "supplier_records", "supplier_sync_state", "customer_price_list_assignments", "idempotency_locks", "devices",
    "outbox_events", "feed_runs", "tenant_pricing_feeds", "invoice_number_seq", "invoices",
  ];
  for (const t of byTenant) exec(`DELETE FROM ${t} WHERE tenant_id = ${q(T)}`);
  exec(`DELETE FROM supplier_return_handoffs WHERE supplier_tenant_id = ${q(T)}`);
  exec(`DELETE FROM webhook_deliveries WHERE subscription_id IN (SELECT id FROM webhook_subscriptions WHERE tenant_id = ${q(T)})`);
  exec(`DELETE FROM webhook_subscriptions WHERE tenant_id = ${q(T)}`);
  exec(`DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ${q(T)})`);
  exec(`DELETE FROM orders WHERE tenant_id = ${q(T)}`);
  for (const t of ["stock_batches", "stock_movements", "customer_special_prices"]) exec(`DELETE FROM ${t} WHERE tenant_id = ${q(T)}`);
  exec(`DELETE FROM qty_breaks WHERE price_list_id IN (SELECT id FROM price_lists WHERE tenant_id = ${q(T)})`);
  exec(`DELETE FROM price_list_items WHERE price_list_id IN (SELECT id FROM price_lists WHERE tenant_id = ${q(T)})`);
  for (const t of ["price_lists", "tax_rules", "warehouses", "auth_refresh_tokens", "auth_authorization_codes", "auth_magic_link_tokens",
    "auth_authenticators", "product_images", "products", "customers", "api_keys"]) exec(`DELETE FROM ${t} WHERE tenant_id = ${q(T)}`);
  exec(`DELETE FROM tenants WHERE id = ${q(T)}`);
  flush();
  console.log(`✓ ${T} entfernt (D1). R2-Präfix ${T}/ getrennt löschen.`);
  process.exit(0);
}

if (!values.out) { console.error("--out <datei.json> fehlt (Zugangsdaten des Test-Tenants)."); process.exit(1); }

const now = new Date().toISOString();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
// Zufälliges 192-Bit-Token (kein Passwort): SHA-256 reicht, der Worker vergleicht ebenso.
const bearerToken = `gh_${randomBytes(24).toString("base64url")}`;
const tokenDigest = sha(bearerToken);
const hmacSecret = randomBytes(32).toString("base64url");
const jwtSecret = randomBytes(32).toString("base64url");

exec(`INSERT INTO tenants (id, slug, name, country, currency, customer_jwt_secret, status, min_shelf_life_days, vat_id, address, created_at, updated_at)
  VALUES (${q(T)}, 'lasttest', 'Lasttest-Tenant', 'NL', 'EUR', ${q(jwtSecret)}, 'active', 3, 'NL000000000B01',
  ${q(JSON.stringify({ line1: "Musterstraat 1", postal_code: "1000 AA", city: "Musterstad", country: "NL" }))}, ${q(now)}, ${q(now)})`);
exec(`INSERT INTO api_keys (id, tenant_id, key_hash, hmac_secret, name, scope, created_at) VALUES ('k_load', ${q(T)}, ${q(tokenDigest)}, ${q(hmacSecret)}, 'lasttest', 'full', ${q(now)})`);
exec(`INSERT INTO warehouses (id, tenant_id, name, country, is_default, created_at) VALUES (${q(WH)}, ${q(T)}, 'Hauptlager', 'NL', 1, ${q(now)})`);

const countries = ["NL", "DE", "BE"];
for (let i = 1; i <= NC; i++) {
  const id = `cust_load_${pad(i, 3)}`;
  const country = countries[i % countries.length] as string;
  const addr = JSON.stringify({ billing: { line1: `Musterweg ${i}`, postal_code: "10000", city: "Musterstadt", country } });
  exec(`INSERT INTO customers (id, tenant_id, name, email, country, b2b_b2c, vat_id, vat_status, addresses, metadata, created_at, updated_at)
    VALUES (${q(id)}, ${q(T)}, ${q(`Lastkunde ${i}`)}, ${q(`kunde${i}@lasttest.example`)}, ${q(country)}, 'b2b', ${q(`${country}00000000${pad(i, 3)}`)}, 'valid', ${q(addr)}, '{}', ${q(now)}, ${q(now)})`);
}

// Artikel: Namen so gestreut, dass die Suche realistische Trefferzahlen hat.
const kinds = ["Rose", "Tulpe", "Gerbera", "Chrysantheme", "Lilie", "Nelke", "Freesie", "Hortensie", "Pfingstrose", "Eukalyptus"];
const colors = ["Rot", "Weiss", "Gelb", "Rosa", "Orange", "Lila", "Creme", "Bicolor", "Pink", "Gruen"];
const lengths = [40, 50, 60, 70, 80];
const offers: Array<Record<string, unknown>> = [];
exec(`INSERT INTO price_lists (id, tenant_id, name, currency, is_default, valid_from, created_at) VALUES (${q(PL)}, ${q(T)}, 'Standard', 'EUR', 1, '2026-01-01', ${q(now)})`);
for (let i = 0; i < NP; i++) {
  const kind = kinds[i % kinds.length] as string;
  const color = colors[Math.floor(i / kinds.length) % colors.length] as string;
  const len = lengths[Math.floor(i / 100) % lengths.length] as number;
  const id = `sku_load_${pad(i, 4)}`;
  const name = `${kind} ${color} ${len}cm`;
  // created_at gestaffelt: die Katalog-Seiten (created_at, id) bleiben stabil.
  const created = new Date(Date.parse(now) - (NP - i) * 1000).toISOString();
  exec(`INSERT INTO products (id, tenant_id, sku_code, name, tax_class, is_perishable, default_shelf_life_days, min_order_qty, packaging_units, attributes, status, created_at, updated_at)
    VALUES (${q(id)}, ${q(T)}, ${q(`LOAD-${pad(i, 4)}`)}, ${q(name)}, 'reduced', 1, 7, 1, '[{"name":"bund","contains":10,"unit_of_inner":"stem"}]', '{}', 'active', ${q(created)}, ${q(now)})`);
  // Erste 60 % von Hand bepreist (bleiben beim Quellenmix stehen), der Rest aus dem Quellenmix.
  if (i < NP * 0.6) exec(`INSERT INTO price_list_items (id, price_list_id, sku_id, unit_price_cents, created_at) VALUES (${q(`pli_load_${i}`)}, ${q(PL)}, ${q(id)}, ${60 + (i % 50)}, ${q(now)})`);
  const ref = `LF-${pad(i, 4)}`;
  offers.push({ sku: ref, name, unit: "stem", unit_price: (0.3 + (i % 40) / 100).toFixed(2), currency: "EUR", available_quantity: 200 + (i % 7) * 100, minimum_quantity: 10 });
  exec(`INSERT INTO product_sources (tenant_id, sku_id, provider, connection, source_ref, pack_factor, created_at) VALUES (${q(T)}, ${q(id)}, 'file-import', ${q(CONN)}, ${q(ref)}, 1, ${q(now)})`);
}
for (const [n, b] of [{ min: 10, off: 5 }, { min: 50, off: 10 }, { min: 200, off: 15 }].entries()) {
  exec(`INSERT INTO qty_breaks (id, price_list_id, sku_id, min_qty, pct_off, created_at) VALUES ('qb_load_${n}', ${q(PL)}, NULL, ${b.min}, ${b.off}, ${q(now)})`);
}
for (let c = 1; c <= NC; c++) {
  for (let k = 0; k < 5; k++) {
    const sku = `sku_load_${pad((c * 7 + k * 31) % NP, 4)}`;
    exec(`INSERT OR IGNORE INTO customer_special_prices (id, tenant_id, customer_id, sku_id, unit_price_cents, valid_from, created_at)
      VALUES (${q(`csp_load_${c}_${k}`)}, ${q(T)}, ${q(`cust_load_${pad(c, 3)}`)}, ${q(sku)}, 55, '2026-01-01', ${q(now)})`);
  }
}
exec(`INSERT INTO sourcing_rules (tenant_id, strategy, priority, markup_pct, min_margin_cents, round_to_cents, updated_at) VALUES (${q(T)}, 'cheapest', '[]', 35, 5, 5, ${q(now)})`);
const expires = new Date(Date.now() + 14 * 86_400_000).toISOString();
exec(`INSERT INTO supplier_records (tenant_id, provider, connection, stream, external_id, sequence, deleted, data)
  VALUES (${q(T)}, 'file-import', ${q(CONN)}, 'offers', 'snapshot', 1, 0, ${q(JSON.stringify({ revision: 1, expires_at: expires, items: offers }))})`);

flush();
writeFileSync(values.out, JSON.stringify({ tenant_id: T, warehouse_id: WH, api_key: bearerToken, hmac_secret: hmacSecret, jwt_secret: jwtSecret, products: NP, customers: NC }, null, 2));
console.log(`✓ ${T}: ${NP} Artikel, ${NC} Kunden, ${offers.length} Lieferanten-Angebote. Zugangsdaten → ${values.out}`);
