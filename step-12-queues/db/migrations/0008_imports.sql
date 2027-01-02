CREATE TABLE IF NOT EXISTS imports (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  requested_by_user_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  total_rows integer NOT NULL DEFAULT 0,
  rows_done integer NOT NULL DEFAULT 0,
  rows_failed integer NOT NULL DEFAULT 0,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS import_rows (
  import_id text NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  status text NOT NULL,
  error_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (import_id, row_number)
);
