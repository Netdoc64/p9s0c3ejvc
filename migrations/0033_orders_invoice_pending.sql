-- Offene und in Arbeit befindliche Rechnungen (services/invoice-async.ts → requeuePendingInvoices, Cron alle 5 min):
-- seit 2026-11-29 entsteht die Rechnung nach der Kunden-Bestätigung im Hintergrund.
-- Der Sweeper sucht Aufträge, deren Queue-Nachricht verloren ging. Teilindex, damit
-- das nicht alle 5 min die ganze orders-Tabelle liest; der Ausdruck muss exakt der
-- WHERE-Bedingung der Abfrage entsprechen.
CREATE INDEX IF NOT EXISTS idx_orders_invoice_pending ON orders(updated_at) WHERE json_extract(external_refs, '$.invoice_status') IN ('pending', 'issuing');
