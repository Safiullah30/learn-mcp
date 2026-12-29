import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Missing DATABASE_URL');
  process.exit(1);
}

const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
client.on('error', (err) => console.error('pg client error:', err));

await client.connect();
try {
  await client.query('CREATE SCHEMA IF NOT EXISTS app');
  await client.query('CREATE TABLE IF NOT EXISTS app.schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');

  const dir = path.resolve('db/migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

  for (const file of files) {
    const seen = await client.query('SELECT 1 FROM app.schema_migrations WHERE filename = $1', [file]);
    if (seen.rowCount) {
      console.log('skip', file);
      continue;
    }
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO app.schema_migrations (filename) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log('applied', file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
} finally {
  await client.end();
}
