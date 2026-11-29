import type { Env, QueueMessage } from "../env";
import type { OrderDoc } from "../schemas/order";
import * as ordersRepo from "../repos/orders";
import { getDb } from "../db/client";
import { HANDLERS, type ChainMemo } from "./handlers";

import { isInternalStep } from "./state-machine";

const MAX_AUTO_CHAIN_STEPS = 20;

/**
 * Schritte, vor denen der bisherige Stand gespeichert sein MUSS: sie lesen den
 * Auftrag selbst aus D1 (generate_invoice → services/invoice.ts) oder lösen
 * etwas aus, das sich nicht still zurücknehmen lässt (Rechnungsnummer).
 * Die aufgeschobene Rechnung (args.defer) liest nichts und braucht das nicht.
 */
function needsFlushBefore(step: { type: string; args: Record<string, unknown> }): boolean {
  return step.type === "generate_invoice" && step.args.defer !== true;
}

export interface ChainStart {
  doc: OrderDoc;
  /** Version des gespeicherten Stands; `null` = Auftrag ist noch nicht angelegt. */
  etag: string | null;
  /** `doc` weicht vom gespeicherten Stand ab (z. B. frisch eingeplante Schritte). */
  dirty?: boolean;
}

/**
 * Führt die Schritte aus `plan.next_steps` aus und SPEICHERT EINMAL am Ende
 * (vorher: nach jedem Schritt Lesen + Batch, beim Anlegen 4×, beim Bestätigen
 * 3×; docs/lasttest-2026-11.md). Interne Schritte verketten sich im Speicher;
 * die Kette bricht bei externen Schritten und bei `blocked`.
 *
 * Gespeichert wird mit Versionsprüfung über den GANZEN Batch
 * (ordersRepo.save): hat jemand anderes den Auftrag inzwischen geändert,
 * schreibt diese Kette nichts und es fliegt GH-ORDER-002.
 *
 * Wirft ein Schritt, bleibt wie bisher gespeichert, was bis dahin gelang (der
 * Stand nach dem letzten erfolgreichen Schritt), dann geht der Fehler weiter.
 *
 * Outbox-Tx (M12): emit_event legt Events in `doc.external_refs._pending_emits`
 * ab; ordersRepo.save/create fügt sie im selben D1-Batch ein. Nach dem
 * Speichern: Queue-Push (best-effort; der Sweeper holt nach), ebenso für
 * Nachrichten, die Schritte erst nach dem Speichern abschicken (`after_commit`).
 */
/**
 * `background`: ctx.waitUntil der Anfrage. Ist er da, läuft eine vorgemerkte
 * Rechnung direkt nach der Antwort an (die App öffnet sie oft sofort, die Queue
 * sammelt bis zu 30 s); die Queue-Nachricht geht dann verzögert als Rückfall.
 */
export type Background = (p: Promise<unknown>) => void;
const INVOICE_FALLBACK_DELAY_SEC = 120;

export async function runChain(
  env: Env, start: ChainStart, opts: { max_steps?: number; memo?: ChainMemo; background?: Background } = {},
): Promise<{ doc: OrderDoc; etag: string; steps_executed: number }> {
  const db = getDb(env.DB);
  const { tenant_id, id: order_id } = start.doc.meta;
  const memo: ChainMemo = opts.memo ?? {};
  const max_steps = opts.max_steps ?? MAX_AUTO_CHAIN_STEPS;

  let savedEtag = start.etag;
  let doc = start.doc;
  let dirty = start.etag === null || start.dirty === true;
  const emitted: string[] = [];
  const afterCommit: QueueMessage[] = [];

  const flush = async () => {
    if (!dirty && savedEtag !== null) return;
    const r = savedEtag === null
      ? await ordersRepo.create(db, doc)
      : await ordersRepo.save(db, tenant_id, order_id, savedEtag, doc);
    doc = r.doc;
    savedEtag = r.etag;
    emitted.push(...r.emitted_event_ids);
    dirty = false;
  };

  let chained = 0;
  let pendingAfter: QueueMessage[] = [];
  try {
    while (chained < max_steps) {
      const next = doc.plan.next_steps[0];
      if (!next) break;
      const handler = HANDLERS[next.type];
      if (!handler) break;
      if (needsFlushBefore(next)) {
        await flush();
        afterCommit.push(...pendingAfter);
        pendingAfter = [];
      }

      const handlerResult = await handler(doc, { env, step: next, now: new Date().toISOString(), memo });
      doc = handlerResult.doc;
      dirty = true;
      chained += 1;
      if (handlerResult.after_commit) pendingAfter.push(...handlerResult.after_commit);

      if (handlerResult.blocked) break;
      if (!isInternalStep(next.type)) break;
    }
  } catch (err) {
    // Wie vorher: was bis zum Fehler gelang, bleibt gespeichert. Scheitert auch
    // das, gewinnt der ursprüngliche Fehler.
    let flushed = false;
    try { await flush(); flushed = true; } catch { /* ursprünglicher Fehler zählt */ }
    await pushAll(env, emitted, flushed ? [...afterCommit, ...pendingAfter] : afterCommit, opts.background);
    throw err;
  }
  await flush();
  afterCommit.push(...pendingAfter);
  await pushAll(env, emitted, afterCommit, opts.background);

  return { doc, etag: savedEtag as string, steps_executed: chained };
}

async function pushAll(env: Env, event_ids: string[], messages: QueueMessage[], background?: Background): Promise<void> {
  // Post-commit-Queue-Push (best-effort). Sweeper-Cron holt zurückgebliebene Events
  // (outbox-sweep) bzw. offene Rechnungen (invoice_status = pending) nach.
  const all: QueueMessage[] = [...event_ids.map((event_id) => ({ event_id }) as QueueMessage), ...messages];
  await Promise.all(all.map(async (m) => {
    const invoiceNow = background && "kind" in m && m.kind === "invoice";
    if (invoiceNow) {
      const { issueDeferredInvoice } = await import("../services/invoice-async");
      background(issueDeferredInvoice(env, m.tenant_id, m.order_id).catch((err) => {
        console.error(JSON.stringify({ event: "invoice.background_error", order_id: m.order_id, error: err instanceof Error ? err.message : String(err) }));
      }));
    }
    try {
      await env.OUTBOX_QUEUE.send(m, invoiceNow ? { delaySeconds: INVOICE_FALLBACK_DELAY_SEC } : undefined);
    } catch { /* sweeper picks up */ }
  }));
}

/**
 * Stateless Step-Runner: liest den Auftrag (oder nimmt den bekannten,
 * GESPEICHERTEN Stand) und führt `runChain` aus.
 */
export async function runNextStep(env: Env, tenant_id: string, order_id: string, max_steps = MAX_AUTO_CHAIN_STEPS, known?: { doc: OrderDoc; etag: string }): Promise<{ doc: OrderDoc; etag: string; steps_executed: number }> {
  const db = getDb(env.DB);
  const start = known && known.doc.meta.id === order_id && known.doc.meta.tenant_id === tenant_id
    ? known : await ordersRepo.requireById(db, tenant_id, order_id);
  return runChain(env, start, { max_steps });
}
