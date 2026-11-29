/**
 * Rechnung NACH der Bestätigung (seit 2026-11-29).
 *
 * Die Kunden-Bestätigung bucht Bestand, schreibt das Event und merkt die
 * Rechnung als offen vor (`external_refs.invoice_status = "pending"`, Schritt
 * generate_invoice mit `defer`). PDF-Erzeugung und R2-Upload (~240 ms) liefen
 * vorher im Bestätigungsaufruf; jetzt hier, angestoßen über die Queue
 * (`{ kind: "invoice" }`) direkt nach dem Speichern. Geht die Nachricht
 * verloren, holt `requeuePendingInvoices` (Cron outbox-sweep) sie nach.
 *
 * Inhaltlich dieselbe Rechnung wie vorher: `generateForOrder` ist unverändert
 * und je Auftrag idempotent (eine vorhandene Rechnung gewinnt, keine zweite
 * Nummer). Scheitert sie, steht das wie vorher als ausgeführter Schritt mit
 * GH-PDF-001 im Plan und die Bestellung hat keine Rechnung.
 */
import type { Env } from "../env";
import { getDb } from "../db/client";
import * as ordersRepo from "../repos/orders";
import { isCodedError } from "../errors/catalog";
import type { ExecutedStep, OrderDoc } from "../schemas/order";

const MAX_CONFLICT_RETRIES = 5;
/** Ab diesem Alter gilt eine offene Rechnung als liegen geblieben (Queue-Nachricht verloren). */
const STALE_PENDING_MS = 5 * 60_000;
/** Ab diesem Alter gilt ein Anspruch als verwaist (Ausführung abgebrochen). */
const STALE_CLAIM_MS = 10 * 60_000;

type Refs = Record<string, unknown>;

function claimable(refs: Refs, nowMs: number): boolean {
  if (refs.invoice_status === "pending") return true;
  if (refs.invoice_status !== "issuing") return false;
  const at = typeof refs.invoice_claimed_at === "string" ? Date.parse(refs.invoice_claimed_at) : NaN;
  return !Number.isFinite(at) || nowMs - at > STALE_CLAIM_MS;
}

/**
 * Stellt die vorgemerkte Rechnung aus. Zwei Zustellungen derselben Nachricht
 * (Queue-Wiederholung, Sweeper) dürfen KEINE zweite Rechnung erzeugen:
 * `generateForOrder` prüft nur „gibt es schon eine?“ und schreibt dann — das
 * ist bei Gleichzeitigkeit nicht dicht. Deshalb erst ein Anspruch am Auftrag
 * (`pending → issuing`, versionsgeprüft über ordersRepo.save); nur wer ihn
 * bekommt, erzeugt die Rechnung.
 */
/**
 * Fehler, an denen eine Wiederholung nichts ändert: dann ist die Rechnung
 * endgültig gescheitert (wie vorher: GH-PDF-001 im Plan, keine Rechnung).
 * Alles andere — vor allem „D1 DB is overloaded“ unter Last (Lasttest
 * 29.11.: 14 von 200 Rechnungen) — gibt den Anspruch zurück (`pending`);
 * Queue-Rückfall bzw. Sweeper versuchen es erneut. generateForOrder bleibt je
 * Auftrag idempotent.
 */
const PERMANENT_INVOICE_ERRORS = new Set(["GH-PDF-002", "GH-ORDER-001", "GH-TENANT-001", "GH-CUST-001"]);
const MAX_TRANSIENT_ATTEMPTS = 5;

export async function issueDeferredInvoice(env: Env, tenant_id: string, order_id: string): Promise<"issued" | "failed" | "retry" | "skipped"> {
  const db = getDb(env.DB);

  // 1. Anspruch nehmen.
  let claimedAt: string | null = null;
  let attemptsBefore = 0;
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES && !claimedAt; attempt++) {
    const current = await ordersRepo.findById(db, tenant_id, order_id);
    if (!current) return "skipped";
    const refs = current.doc.external_refs as Refs;
    if (!claimable(refs, Date.now())) return "skipped";
    const at = new Date().toISOString();
    try {
      await ordersRepo.save(db, tenant_id, order_id, current.etag,
        { ...current.doc, external_refs: { ...refs, invoice_status: "issuing", invoice_claimed_at: at } });
      claimedAt = at;
      attemptsBefore = typeof refs.invoice_attempts === "number" ? refs.invoice_attempts : 0;
    } catch (err) {
      if (isCodedError(err) && err.code === "GH-ORDER-002") continue; // anderer war schneller oder Auftrag geändert
      throw err;
    }
  }
  if (!claimedAt) return "skipped";

  // 2. Rechnung erzeugen (Inhalt, Nummer, PDF wie bisher).
  const { generateForOrder } = await import("./invoice");
  const started = new Date().toISOString();
  let patch: Refs;
  let step: ExecutedStep | null;
  let outcome: "issued" | "failed" | "retry";
  try {
    const inv = await generateForOrder(env, { tenant_id, order_id });
    patch = { invoice_status: "ready", invoice_id: inv.id, invoice_number: inv.invoice_number, invoice_pdf_r2_key: inv.r2_key };
    step = { step_id: "step_invoice_issued", type: "generate_invoice", started_at: started, ended_at: new Date().toISOString(),
      decision_reason: "invoice_generated", result_summary: { invoice_number: inv.invoice_number } } as ExecutedStep;
    outcome = "issued";
  } catch (err) {
    // Höchstens MAX_TRANSIENT_ATTEMPTS Versuche, damit ein Fehler, der nur wie
    // ein vorübergehender aussieht, nicht ewig alle 5 min wiederkehrt.
    const attempts = attemptsBefore + 1;
    const permanent = (isCodedError(err) && PERMANENT_INVOICE_ERRORS.has(err.code)) || attempts >= MAX_TRANSIENT_ATTEMPTS;
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: permanent ? "invoice.failed" : "invoice.retry_later", order_id, attempts, error: message.slice(0, 300) }));
    if (permanent) {
      patch = { invoice_status: "failed", invoice_attempts: attempts };
      step = { step_id: "step_invoice_issued", type: "generate_invoice", started_at: started, ended_at: new Date().toISOString(),
        decision_reason: "invoice_generation_failed", result_summary: { error: message }, error_code: "GH-PDF-001" } as ExecutedStep;
      outcome = "failed";
    } else {
      patch = { invoice_status: "pending", invoice_attempts: attempts };
      step = null;
      outcome = "retry";
    }
  }

  // 3. Ergebnis am Auftrag eintragen — nur solange der eigene Anspruch gilt.
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    const current = await ordersRepo.findById(db, tenant_id, order_id);
    if (!current) return "skipped";
    const refs = current.doc.external_refs as Refs;
    if (refs.invoice_status !== "issuing" || refs.invoice_claimed_at !== claimedAt) return "skipped";
    const { invoice_claimed_at: _claimed, ...rest } = refs;
    const next: OrderDoc = {
      ...current.doc,
      external_refs: { ...rest, ...patch },
      plan: step ? { ...current.doc.plan, executed_steps: [...current.doc.plan.executed_steps, step] } : current.doc.plan,
    };
    try {
      await ordersRepo.save(db, tenant_id, order_id, current.etag, next);
      return outcome;
    } catch (err) {
      if (isCodedError(err) && err.code === "GH-ORDER-002") continue;
      throw err;
    }
  }
  throw new Error(`invoice: order ${order_id} changed ${MAX_CONFLICT_RETRIES}x while attaching the invoice`);
}

/** Offene oder verwaiste Rechnungen erneut einreihen (Queue-Nachricht verloren, Ausführung abgebrochen). */
export async function requeuePendingInvoices(env: Env, limit = 50): Promise<number> {
  const pendingCutoff = new Date(Date.now() - STALE_PENDING_MS).toISOString();
  const claimCutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
  // Der Ausdruck entspricht dem Teilindex idx_orders_invoice_pending (Migration 0033).
  const { results } = await env.DB.prepare(`SELECT tenant_id, id, updated_at, json_extract(external_refs, '$.invoice_status') AS st FROM orders
      WHERE json_extract(external_refs, '$.invoice_status') IN ('pending', 'issuing') AND updated_at < ?
      ORDER BY updated_at LIMIT ?`).bind(pendingCutoff, limit).all<{ tenant_id: string; id: string; updated_at: string; st: string }>();
  let n = 0;
  for (const r of results) {
    // Ein Anspruch wird erst nach STALE_CLAIM_MS übernommen (issueDeferredInvoice prüft das ebenfalls).
    if (r.st === "issuing" && r.updated_at >= claimCutoff) continue;
    await env.OUTBOX_QUEUE.send({ kind: "invoice", tenant_id: r.tenant_id, order_id: r.id });
    n++;
  }
  return n;
}

/**
 * Für Lesewege der Kunden-App (`GET /orders/:id`, `/invoice`): ist die Rechnung
 * eben erst vorgemerkt, kurz auf sie warten bzw. sie selbst ausstellen. Die App
 * öffnet die Bestellung direkt nach dem Bestätigen und lädt sie nur einmal; ohne
 * das hinge es am Zufall, ob der Hintergrundjob schon fertig ist. Gibt den
 * `true`, wenn sich der Stand geändert haben kann (dann neu lesen).
 */
export async function awaitFreshInvoice(env: Env, tenant_id: string, order_id: string, refs: Record<string, unknown>, maxWaitMs = 3_000): Promise<boolean> {
  const status = refs.invoice_status;
  if (status !== "pending" && status !== "issuing") return false;
  const outcome = await issueDeferredInvoice(env, tenant_id, order_id);
  if (outcome !== "skipped") return true;
  // Ein anderer Lauf stellt sie gerade aus: kurz warten.
  const db = getDb(env.DB);
  const until = Date.now() + maxWaitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    const cur = await ordersRepo.findById(db, tenant_id, order_id);
    const st = (cur?.doc.external_refs as Record<string, unknown> | undefined)?.invoice_status;
    if (st !== "pending" && st !== "issuing") return true;
  }
  return true;
}
