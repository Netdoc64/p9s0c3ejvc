import { Hono } from "hono";
import { ownerOnly } from "../middleware/tenant-auth";
import { z } from "zod";
import type { AppContext } from "../env";
import { CodedError } from "../errors/catalog";
import { getDb } from "../db/client";
import { pseudonymizeCustomer, exportCustomerData } from "../services/dsgvo";
import { rateLimit } from "../middleware/rate-limit";

export const dsgvoRoutes = new Hono<AppContext>();

// #P-010: Rate-Limit auf DSGVO-Mutations.
dsgvoRoutes.use("/pseudonymize-customer", rateLimit({ class: "write_critical" }));

const PseudonymizeSchema = z.object({
  customer_id: z.string().startsWith("cust_"),
  // #V-011: längere reason für DSGVO-Audit-Compliance.
  reason: z.string().min(20).max(500),
}).strict();

// Unumkehrbar — nur ein Inhaber.
dsgvoRoutes.post("/pseudonymize-customer", ownerOnly(), async (c) => {
  const tenant_id = c.var.tenant_id;
  if (!tenant_id) throw new CodedError("GH-AUTH-001");
  const body = await c.req.json();
  const parsed = PseudonymizeSchema.safeParse(body);
  if (!parsed.success) throw new CodedError("GH-INPUT-001", { issues: parsed.error.flatten() });

  const db = getDb(c.env.DB);
  const result = await pseudonymizeCustomer(db, {
    tenant_id,
    customer_id: parsed.data.customer_id,
    reason: parsed.data.reason,
    actor_id: c.var.api_key_id,
  });
  return c.json(result, 200);
});

/**
 * DSGVO Art. 15 + 20: alles, was zu einem Kunden gespeichert ist, als JSON.
 *
 * Nur ein Inhaber (Mitarbeiter-Rolle owner) oder ein API-Key mit vollem Scope:
 * der Export bündelt sämtliche personenbezogenen Daten eines Kunden — mehr als
 * jede einzelne Leseansicht. Ein Kunde eines anderen Mandanten ist „nicht
 * gefunden“ (GH-CUST-001), nicht „verboten“.
 *
 * Löst `GET /customer-export/:id` ab: der lieferte das rohe Order-Dokument
 * (plan, audit, Lager) und Rechnungs-PDF-Schlüssel mit.
 */
dsgvoRoutes.use("/customers/:id/export", rateLimit({ class: "write_critical" }));
dsgvoRoutes.get("/customers/:id/export", ownerOnly(), async (c) => {
  const tenant_id = c.var.tenant_id;
  if (!tenant_id) throw new CodedError("GH-AUTH-001");
  if ((c.var.api_key_scope ?? "full") !== "full") throw new CodedError("GH-AUTH-004");
  const id = c.req.param("id");
  if (!/^cust_[A-Za-z0-9_-]{1,64}$/.test(id)) throw new CodedError("GH-INPUT-001", { reason: "id must start with cust_" });
  const result = await exportCustomerData(c.env, { tenant_id, customer_id: id });
  return c.json(result, 200, {
    "Content-Disposition": `attachment; filename="customer-export-${id}.json"`,
    "Cache-Control": "no-store",
  });
});
