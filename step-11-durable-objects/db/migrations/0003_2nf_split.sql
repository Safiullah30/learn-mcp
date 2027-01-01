CREATE SCHEMA IF NOT EXISTS nf2;
CREATE TABLE IF NOT EXISTS nf2.orders (order_id text PRIMARY KEY, org_slug text NOT NULL, order_date date NOT NULL, customer_email text NOT NULL, customer_name text NOT NULL, customer_city text NOT NULL, customer_phone text NOT NULL);
CREATE TABLE IF NOT EXISTS nf2.products (product_name text PRIMARY KEY, category_name text NOT NULL, catalog_price_cents integer NOT NULL CHECK (catalog_price_cents >= 0));
CREATE TABLE IF NOT EXISTS nf2.order_items (order_id text NOT NULL REFERENCES nf2.orders(order_id), product_name text NOT NULL REFERENCES nf2.products(product_name), quantity integer NOT NULL CHECK (quantity > 0), unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0), PRIMARY KEY (order_id, product_name));
INSERT INTO nf2.orders SELECT DISTINCT order_id, org_slug, order_date, customer_email, customer_name, customer_city, customer_phone FROM nf1.order_lines ON CONFLICT (order_id) DO NOTHING;
INSERT INTO nf2.products SELECT DISTINCT product_name, category_name, catalog_price_cents FROM nf1.order_lines ON CONFLICT (product_name) DO NOTHING;
INSERT INTO nf2.order_items SELECT order_id, product_name, SUM(quantity)::integer, MIN(unit_price_cents)::integer FROM nf1.order_lines GROUP BY order_id, product_name ON CONFLICT (order_id, product_name) DO NOTHING;
