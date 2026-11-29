import { ReturnsSupplierInbox as Inbox } from "../../src/index";
import worker from "../../src/index";
export * from "../../src/index";

const lost = new Set<string>();

export class ReturnsSupplierInbox extends Inbox {
  override async fetch(request: Request): Promise<Response> {
    const body = await request.clone().json<{ handoff_id: string; purchase_line_ref: string }>();
    const response = await super.fetch(request);
    if (response.ok && body.purchase_line_ref === "lose-first-ack" && !lost.has(body.handoff_id)) {
      lost.add(body.handoff_id);
      await response.arrayBuffer();
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      return new Response(null, { status: 504 });
    }
    return response;
  }
}

// Kein echter Queue-Consumer im Testlauf: er arbeitete Nachrichten früherer Tests
// (Outbox, Rechnungen) im Hintergrund ab, während die isolierte Test-Datenbank
// schon wechselte („Failed to pop isolated storage“). Tests rufen queueHandler
// bzw. issueDeferredInvoice selbst auf.
export default {
  ...worker,
  async queue(batch: MessageBatch<unknown>): Promise<void> {
    for (const m of batch.messages) m.ack();
  },
};
