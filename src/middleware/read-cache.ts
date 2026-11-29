import type { MiddlewareHandler } from "hono";
import type { AppContext } from "../env";
import { bumpGeneration } from "../lib/read-cache";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Alles, was Katalog, Bilder, Preise, Preislisten-Zuordnung oder Lieferanten-
// menge eines Tenants ändert. Bestand (stock) fehlt bewusst: Er hat im Cache
// eine eigene TTL von wenigen Sekunden, und Wareneingänge kommen in Schüben.
const AFFECTS_CATALOG = /^\/v1\/(products|pricing|customers|suppliers|sourcing|modules)(\/|$)/;

/** Nach einer erfolgreichen Änderung im Händlerbereich die Lesecache-Generation des Tenants erneuern. */
export const invalidateReadCache = (): MiddlewareHandler<AppContext> => async (c, next) => {
  await next();
  const tenant = c.var.tenant_id;
  if (!tenant || !MUTATING.has(c.req.method) || c.res.status >= 400 || !AFFECTS_CATALOG.test(c.req.path)) return;
  await bumpGeneration(c.env, tenant);
};
