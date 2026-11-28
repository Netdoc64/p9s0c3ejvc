-- Wer hat den Webhook angelegt? `staff:<id>` fuer Mitarbeiter, sonst die API-Key-Id.
-- Beim Sperren eines Mitarbeiters zeigt das Dashboard dessen noch aktive Webhooks (#65).
ALTER TABLE webhook_subscriptions ADD COLUMN created_by TEXT;
CREATE INDEX IF NOT EXISTS idx_webhook_created_by ON webhook_subscriptions(tenant_id, created_by) WHERE deleted_at IS NULL;
