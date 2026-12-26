CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id integer PRIMARY KEY,
  order_id text NOT NULL,
  order_date date NOT NULL,
  org_slug text NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  customer_phone text NOT NULL,
  products_raw text NOT NULL,
  category_name text NOT NULL,
  catalog_price_cents integer NOT NULL,
  unit_price_cents integer NOT NULL,
  quantity integer NOT NULL
);

INSERT INTO staging.flat_sales VALUES
  (1, 'ORD-101', '2026-01-12', 'demo-stockroom', 'Bilal Ahmed', 'bilal@example.com', 'Mardan', '0300-1111111', 'Barcode Scanner', 'Hardware', 15000, 15000, 2),
  (2, 'ORD-102', '2026-02-05', 'demo-stockroom', 'Bilal Ahmed', 'bilal@example.com', 'Peshawar', '0300-1111111', 'Barcode Scanner, Thermal Printer', 'Hardware', 15000, 14500, 1),
  (3, 'ORD-103', '2026-03-18', 'demo-stockroom', 'Ayesha Khan', 'ayesha@example.com', 'Islamabad', '0321-2222222', 'Label Rolls', 'Supplies', 2500, 2500, 5),
  (4, 'ORD-104', '2026-04-22', 'demo-stockroom', 'Usman Tariq', 'usman@example.com', 'Lahore', '0333-3333333', 'Shelf Bins', 'Storage', 4000, 4000, 3)
ON CONFLICT (row_id) DO NOTHING;
