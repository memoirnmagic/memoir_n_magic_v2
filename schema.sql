-- Run once in Supabase: SQL Editor -> New query -> paste -> Run
create table if not exists settings(k text primary key, v jsonb);
create table if not exists samples(id bigint generated always as identity primary key, title text, description text, category text, date text, featured int default 0, cover text, pages jsonb default '[]', pdf text);
create table if not exists messages(id bigint generated always as identity primary key, created text, name text, email text, body text);
create table if not exists orders(id text primary key, created text, data jsonb, pricing jsonb, payment_status text, order_status text, est_delivery text, tracking_no text default '', notes text default '', txn_id text, screenshot text, photos jsonb default '[]', notify_log jsonb default '[]');
-- Lock the tables: only the server (using the secret service key) can read or write them.
alter table settings enable row level security;
alter table samples enable row level security;
alter table messages enable row level security;
alter table orders enable row level security;

-- v2: Art Corner and art enquiries (run this block in the SQL Editor if you already ran the earlier schema)
create table if not exists artworks(id bigint generated always as identity primary key, title text, description text, category text, price numeric, status text, dimensions text, image text, created text);
create table if not exists enquiries(id bigint generated always as identity primary key, created text, data jsonb, ref_file text);
alter table artworks enable row level security;
alter table enquiries enable row level security;

-- v3: Digital Arts, protected flipbook reader (run this block once in the SQL Editor)
alter table artworks add column if not exists section text default 'Art';
alter table samples add column if not exists published boolean default true;
alter table samples add column if not exists pdf_private text;
alter table samples add column if not exists reader_pages jsonb default '[]'::jsonb;
