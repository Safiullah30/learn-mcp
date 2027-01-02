CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policy_documents (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	title TEXT NOT NULL,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS policy_passages (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	document TEXT NOT NULL,
	line INT NOT NULL,
	text TEXT NOT NULL,
	embedding vector(1024) NOT NULL
);

ALTER TABLE products
	ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_documents_tenant_isolation ON policy_documents;
CREATE POLICY policy_documents_tenant_isolation ON policy_documents
	USING (org_id = current_setting('app.current_org_id', true))
	WITH CHECK (org_id = current_setting('app.current_org_id', true));

DROP POLICY IF EXISTS policy_passages_tenant_isolation ON policy_passages;
CREATE POLICY policy_passages_tenant_isolation ON policy_passages
	USING (org_id = current_setting('app.current_org_id', true))
	WITH CHECK (org_id = current_setting('app.current_org_id', true));

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
	ON policy_passages USING hnsw (embedding vector_cosine_ops);
