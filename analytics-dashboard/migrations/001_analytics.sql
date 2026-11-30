-- Analytics-only tables. These tables are independent of the bot's Redis data.
create table if not exists public.analytics_players (
    user_id text primary key,
    username text not null,
    display_name text not null,
    avatar_url text,
    is_bot boolean not null default false,
    first_seen_at timestamptz not null default now(),
    last_seen_at timestamptz not null default now(),
    profile_updated_at timestamptz not null default now()
);

create table if not exists public.analytics_event_attempts (
    attempt_id text primary key,
    event_type text not null check (event_type in ('mystery', 'world_pass')),
    event_name text not null,
    user_id text not null references public.analytics_players(user_id) on delete cascade,
    category text,
    question_id text,
    question text,
    options jsonb not null default '[]'::jsonb,
    correct_answer text,
    selected_answer text,
    is_correct boolean,
    reward numeric(14, 2) not null default 0,
    tier text,
    pass_cost integer,
    started_at timestamptz not null default now(),
    answered_at timestamptz,
    transaction_id text,
    metadata jsonb not null default '{}'::jsonb
);

create table if not exists public.analytics_activity (
    id bigserial primary key,
    event_type text not null check (event_type in ('mystery', 'world_pass', 'system')),
    activity text not null,
    user_id text references public.analytics_players(user_id) on delete set null,
    username text,
    display_name text,
    avatar_url text,
    occurred_at timestamptz not null default now(),
    details jsonb not null default '{}'::jsonb
);

create table if not exists public.analytics_payments (
    transaction_id text primary key,
    winner_id text not null references public.analytics_players(user_id) on delete restrict,
    username text not null,
    display_name text not null,
    event_name text not null,
    event_type text not null,
    reward numeric(14, 2) not null,
    status text not null default 'unpaid' check (status in ('unpaid', 'processing', 'paid')),
    paid_by text,
    paid_at timestamptz,
    source_channel_id text,
    source_message_id text,
    created_at timestamptz not null,
    updated_at timestamptz not null,
    metadata jsonb not null default '{}'::jsonb
);

create table if not exists public.analytics_staff (
    user_id text primary key references public.analytics_players(user_id) on delete cascade,
    monthly_salary numeric(14, 2) not null default 0 check (monthly_salary >= 0),
    currency text not null default 'INR',
    notes text not null default '',
    active boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create table if not exists public.analytics_staff_payments (
    id bigserial primary key,
    staff_id text not null references public.analytics_staff(user_id) on delete cascade,
    period_month date not null,
    amount numeric(14, 2) not null check (amount >= 0),
    currency text not null default 'INR',
    status text not null default 'paid' check (status in ('pending', 'paid')),
    paid_at timestamptz,
    paid_by text,
    notes text not null default '',
    created_at timestamptz not null default now(),
    unique (staff_id, period_month)
);

create index if not exists analytics_attempts_started_idx
    on public.analytics_event_attempts (event_type, started_at desc);
create index if not exists analytics_attempts_player_idx
    on public.analytics_event_attempts (user_id, started_at desc);
create index if not exists analytics_activity_time_idx
    on public.analytics_activity (occurred_at desc);
create index if not exists analytics_activity_event_time_idx
    on public.analytics_activity (event_type, occurred_at desc);
create index if not exists analytics_payments_time_status_idx
    on public.analytics_payments (created_at desc, status);
create index if not exists analytics_staff_payments_period_idx
    on public.analytics_staff_payments (period_month desc);
