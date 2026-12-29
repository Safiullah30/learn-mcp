import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) { console.error('Missing DATABASE_URL'); process.exit(1); }

const orgId = process.env.SEED_ORG_ID || 'org-demo';
const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
client.on('error', (err) => console.error('pg client error:', err));

await client.connect();
try {
  await client.query('BEGIN');
  await client.query(
    'INSERT INTO app.categories (org_id, category_id, name) VALUES ($1,$2,$3),($1,$4,$5),($1,$6,$7) ON CONFLICT (org_id, category_id) DO NOTHING',
    [orgId, 'cat-hw', 'Hardware', 'cat-sup', 'Supplies', 'cat-sto', 'Storage']
  );
  await client.query(
    'INSERT INTO app.products (org_id, product_id, category_id, name, catalog_price_cents) VALUES ($1,$2,$3,$4,$5),($1,$6,$7,$8,$9),($1,$10,$11,$12,$13),($1,$14,$15,$16,$17) ON CONFLICT (org_id, product_id) DO NOTHING',
    [orgId, 'prod-scan', 'cat-hw', 'Barcode Scanner', 15000, 'prod-print', 'cat-hw', 'Thermal Printer', 22000, 'prod-lbl', 'cat-sup', 'Label Rolls', 2500, 'prod-bin', 'cat-sto', 'Shelf Bins', 4000]
  );
  await client.query(
    'INSERT INTO app.customers (org_id, customer_id, name, email, city, phone) VALUES ($1,$2,$3,$4,$5,$6),($1,$7,$8,$9,$10,$11),($1,$12,$13,$14,$15,$16) ON CONFLICT (org_id, customer_id) DO NOTHING',
    [orgId, 'cust-1', 'Bilal Ahmed', 'bilal@example.com', 'Peshawar', '0300-1111111', 'cust-2', 'Ayesha Khan', 'ayesha@example.com', 'Islamabad', '0321-2222222', 'cust-3', 'Usman Tariq', 'usman@example.com', 'Lahore', '0333-3333333']
  );
  await client.query(
    'INSERT INTO app.orders (org_id, order_id, customer_id, order_date) VALUES ($1,$2,$3,$4),($1,$5,$6,$7),($1,$8,$9,$10),($1,$11,$12,$13) ON CONFLICT (org_id, order_id) DO NOTHING',
    [orgId, 'ORD-101', 'cust-1', '2026-01-12', 'ORD-102', 'cust-1', '2026-02-05', 'ORD-103', 'cust-2', '2026-03-18', 'ORD-104', 'cust-3', '2026-04-22']
  );
  await client.query(
    'INSERT INTO app.order_items (org_id, order_id, product_id, quantity, unit_price_cents) VALUES ($1,$2,$3,$4,$5),($1,$6,$7,$8,$9),($1,$10,$11,$12,$13),($1,$14,$15,$16,$17),($1,$18,$19,$20,$21) ON CONFLICT (org_id, order_id, product_id) DO NOTHING',
    [orgId, 'ORD-101', 'prod-scan', 2, 15000, 'ORD-102', 'prod-scan', 1, 14500, 'ORD-102', 'prod-print', 1, 22000, 'ORD-103', 'prod-lbl', 5, 2500, 'ORD-104', 'prod-bin', 3, 4000]
  );
  await client.query('COMMIT');
  console.log('seeded app.* for', orgId);
} catch (err) {
  await client.query('ROLLBACK');
  throw err;
} finally {
  await client.end();
}
