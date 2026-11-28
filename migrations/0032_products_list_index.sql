-- Katalogliste (repos/products.list): WHERE tenant_id = ? AND deleted_at IS NULL
-- ORDER BY created_at DESC LIMIT n. Ohne diesen Index las D1 alle Artikel des
-- Tenants und sortierte sie — im Lasttest 1001 gelesene Zeilen für 20 Treffer,
-- und das Lesevolumen löste „D1 DB is overloaded“ aus (docs/lasttest-2026-11.md).
CREATE INDEX IF NOT EXISTS idx_products_tenant_created ON products(tenant_id, created_at) WHERE deleted_at IS NULL;
