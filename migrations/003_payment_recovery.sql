alter table public.orders
  add column if not exists idempotency_key text,
  add column if not exists authorization_url text,
  add column if not exists request_fingerprint text;

create unique index if not exists orders_user_idempotency_key_idx
  on public.orders(user_id, idempotency_key)
  where user_id is not null and idempotency_key is not null;
