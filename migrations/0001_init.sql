-- 0001_init: the whole data model of spec §4. Invariants live in constraints, not only in code:
-- one open incident per monitor, subscriptions only to own channels, idempotent fan-out.

create extension if not exists citext;

-- ---------------------------------------------------------------- catalog

create table users (
  id           uuid primary key default gen_random_uuid(),
  email        citext not null unique,
  api_key_hash text not null unique,
  created_at   timestamptz not null default now()
);

create table monitors (
  id                  uuid primary key default gen_random_uuid(),
  owner_id            uuid not null references users (id),
  name                text not null check (length(name) between 1 and 100),
  url                 text not null check (url ~ '^https?://'),
  method              text not null check (method in ('GET', 'HEAD', 'POST')),
  expected_status     int[] not null check (cardinality(expected_status) between 1 and 20),
  timeout_ms          int not null check (timeout_ms between 100 and 30000),
  interval_seconds    int not null check (interval_seconds between 30 and 3600),
  degraded_latency_ms int not null,
  failure_threshold   smallint not null check (failure_threshold between 1 and 10),
  recovery_threshold  smallint not null check (recovery_threshold between 1 and 10),
  paused              boolean not null default false,
  version             int not null default 1,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  deleted_at          timestamptz,
  check (degraded_latency_ms > 0 and degraded_latency_ms < timeout_ms),
  -- target of the composite FK from monitor_channels
  unique (id, owner_id)
);
create unique index monitors_owner_name_uq on monitors (owner_id, name) where deleted_at is null;
create index monitors_owner_idx on monitors (owner_id) where deleted_at is null;

create table alert_channels (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references users (id),
  name       text not null check (length(name) between 1 and 100),
  kind       text not null check (kind in ('telegram', 'email', 'webhook')),
  config     jsonb not null check (config ->> 'kind' = kind),
  enabled    boolean not null default true,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (id, owner_id)
);
create unique index alert_channels_owner_name_uq on alert_channels (owner_id, name) where deleted_at is null;

create table monitor_channels (
  monitor_id   uuid not null,
  channel_id   uuid not null,
  owner_id     uuid not null,
  min_severity text not null check (min_severity in ('degraded', 'down')),
  primary key (monitor_id, channel_id),
  -- FR-07: the database itself refuses a subscription to someone else's channel
  foreign key (monitor_id, owner_id) references monitors (id, owner_id),
  foreign key (channel_id, owner_id) references alert_channels (id, owner_id)
);
create index monitor_channels_channel_idx on monitor_channels (channel_id);

-- ---------------------------------------------------------------- probes (adr/0004)

create table check_results (
  id          bigint generated always as identity,
  monitor_id  uuid not null references monitors (id),
  checked_at  timestamptz not null,
  outcome     text not null check (outcome in ('up', 'slow', 'fail')),
  latency_ms  int,
  http_status smallint,
  error_code  text,
  primary key (id, checked_at)
) partition by range (checked_at);
create index check_results_monitor_time_idx on check_results (monitor_id, checked_at desc);

create table check_rollups_hourly (
  monitor_id     uuid not null references monitors (id),
  bucket         timestamptz not null,
  total          int not null,
  up             int not null,
  slow           int not null,
  fail           int not null,
  latency_p50_ms int,
  latency_p95_ms int,
  primary key (monitor_id, bucket)
) partition by range (bucket);

-- ---------------------------------------------------------------- incident-engine

create table monitor_health (
  monitor_id            uuid primary key references monitors (id),
  state                 text not null check (state in ('UNKNOWN', 'OK', 'DEGRADED', 'DOWN')),
  consecutive_failures  int not null default 0,
  consecutive_successes int not null default 0,
  last_check_at         timestamptz,
  version               bigint not null default 0
);

create table incidents (
  id              uuid primary key default gen_random_uuid(),
  monitor_id      uuid not null references monitors (id),
  status          text not null check (status in ('open', 'resolved')),
  severity        text not null check (severity in ('degraded', 'down')),
  cause           text,
  opened_at       timestamptz not null,
  resolved_at     timestamptz,
  acknowledged_at timestamptz,
  acknowledged_by uuid references users (id),
  check ((status = 'resolved') = (resolved_at is not null))
);
-- FR-06: at most one open incident per monitor, enforced by the database
create unique index incidents_one_open_per_monitor on incidents (monitor_id) where status = 'open';
create index incidents_monitor_opened_idx on incidents (monitor_id, opened_at desc);

create table incident_events (
  id            uuid primary key default gen_random_uuid(),
  incident_id   uuid not null references incidents (id),
  monitor_id    uuid not null references monitors (id),
  kind          text not null check (kind in ('opened', 'escalated', 'resolved')),
  severity      text not null check (severity in ('degraded', 'down')),
  occurred_at   timestamptz not null,
  dispatched_at timestamptz,
  bp_id         text,
  unique (incident_id, kind)
);
-- transactional outbox (adr/0003)
create index incident_events_outbox_idx on incident_events (occurred_at) where dispatched_at is null;

-- ---------------------------------------------------------------- notifications

create table deliveries (
  id                uuid primary key default gen_random_uuid(),
  incident_event_id uuid not null references incident_events (id),
  channel_id        uuid not null references alert_channels (id),
  idempotency_key   text not null unique,
  status            text not null check (status in ('pending', 'in_flight', 'retry_scheduled', 'delivered', 'dead')),
  attempts          smallint not null default 0,
  next_attempt_at   timestamptz,
  lease_until       timestamptz,
  last_error        text,
  created_at        timestamptz not null default now(),
  delivered_at      timestamptz
);
create index deliveries_due_idx on deliveries (next_attempt_at) where status in ('pending', 'retry_scheduled');
create index deliveries_lease_idx on deliveries (lease_until) where status = 'in_flight';
create index deliveries_event_idx on deliveries (incident_event_id);
create index deliveries_channel_created_idx on deliveries (channel_id, created_at desc);

create table delivery_attempts (
  id              bigint generated always as identity primary key,
  delivery_id     uuid not null references deliveries (id),
  attempt_no      smallint not null,
  started_at      timestamptz not null,
  duration_ms     int not null,
  outcome         text not null check (outcome in ('success', 'retryable', 'fatal')),
  response_status smallint,
  error           text,
  unique (delivery_id, attempt_no)
);

-- ---------------------------------------------------------------- platform (SC-10)

create table idempotency_keys (
  owner_id     uuid not null references users (id),
  key          text not null check (length(key) between 1 and 255),
  request_hash text not null,
  status       text not null check (status in ('in_progress', 'completed')),
  status_code  smallint,
  response     jsonb,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  primary key (owner_id, key)
);
create index idempotency_keys_expires_idx on idempotency_keys (expires_at);

-- ---------------------------------------------------------------- partition maintenance (SC-09)
-- Partition bounds are UTC midnights regardless of the session time zone.

create function uw_utc(d date) returns timestamptz
language sql immutable as $$ select d::timestamp at time zone 'UTC' $$;

-- Daily check_results partitions for [p_from, p_from + p_days] and the monthly rollup partitions
-- they need. Idempotent; returns the names of the tables it created.
create function uw_ensure_partitions(p_from date, p_days int) returns setof text
language plpgsql as $$
declare
  d    date;
  m    date;
  name text;
begin
  for i in 0..p_days loop
    d := p_from + i;
    name := 'check_results_' || to_char(d, 'YYYYMMDD');
    if to_regclass(name) is null then
      execute format('create table %I partition of check_results for values from (%L) to (%L)',
                     name, uw_utc(d), uw_utc(d + 1));
      return next name;
    end if;
  end loop;
  for m in select generate_series(date_trunc('month', p_from), date_trunc('month', p_from + p_days), interval '1 month')::date loop
    name := uw_ensure_rollup_partition(m);
    if name is not null then
      return next name;
    end if;
  end loop;
end $$;

create function uw_ensure_rollup_partition(p_day date) returns text
language plpgsql as $$
declare
  m    date := date_trunc('month', p_day)::date;
  name text := 'check_rollups_hourly_' || to_char(m, 'YYYYMM');
begin
  if to_regclass(name) is not null then
    return null;
  end if;
  execute format('create table %I partition of check_rollups_hourly for values from (%L) to (%L)',
                 name, uw_utc(m), uw_utc((m + interval '1 month')::date));
  return name;
end $$;

-- UTC days that currently have a raw partition.
create function uw_raw_partition_days() returns setof date
language sql stable as $$
  select to_date(substr(c.relname, length('check_results_') + 1), 'YYYYMMDD')
  from pg_inherits i
  join pg_class c on c.oid = i.inhrelid
  where i.inhparent = 'check_results'::regclass
  order by 1
$$;

-- O(1) retention (NFR-04): drop a whole day instead of DELETE-ing rows.
create function uw_drop_raw_partition(p_day date) returns text
language plpgsql as $$
declare
  name text := 'check_results_' || to_char(p_day, 'YYYYMMDD');
begin
  if to_regclass(name) is null then
    return null;
  end if;
  execute format('drop table %I', name);
  return name;
end $$;

-- Partitions for yesterday .. +7 days, so a fresh database accepts checks immediately.
select uw_ensure_partitions((now() at time zone 'UTC')::date - 1, 8);
