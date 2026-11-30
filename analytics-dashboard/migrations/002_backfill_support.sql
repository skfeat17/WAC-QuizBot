-- Idempotent keys and snapshots needed to import historical Redis data.
alter table public.analytics_activity
    add column if not exists source_key text;

create unique index if not exists analytics_activity_source_key_idx
    on public.analytics_activity (source_key)
    where source_key is not null;

create table if not exists public.analytics_worldpass_pass_inventory (
    user_id text primary key references public.analytics_players(user_id) on delete cascade,
    lifetime jsonb not null default '{}'::jsonb,
    total_lifetime integer not null default 0 check (total_lifetime >= 0),
    current_owned jsonb not null default '{}'::jsonb,
    current_available jsonb not null default '{}'::jsonb,
    current_reserved jsonb not null default '{}'::jsonb,
    lifetime_estimated boolean not null default false,
    snapshot_at timestamptz not null default now()
);

create table if not exists public.analytics_worldpass_winner_stats (
    user_id text primary key references public.analytics_players(user_id) on delete cascade,
    wins_total integer not null default 0 check (wins_total >= 0),
    snapshot_at timestamptz not null default now()
);

create index if not exists analytics_worldpass_inventory_rank_idx
    on public.analytics_worldpass_pass_inventory (total_lifetime desc);
create index if not exists analytics_worldpass_wins_rank_idx
    on public.analytics_worldpass_winner_stats (wins_total desc);
