-- Production uses the original tenant. Every other environment owns a separate cell.
create table environments (
 cell uuid primary key references tenants, workspace uuid not null references tenants,
 kind text not null check(kind in ('production','staging','preview')), branch text not null default '',
 url text, sealed_headers text, concurrency integer not null check(concurrency between 1 and 300),
 per_minute integer not null check(per_minute between 1 and 300),
 revision uuid not null, expires timestamptz, archived timestamptz,
 provisional boolean not null default false, retry_at timestamptz, deployed_at timestamptz,
 check ((kind='production')=(cell=workspace)),
 check ((kind='preview')=(branch<>'')), check ((kind='preview')=(expires is not null))
);
create unique index live_environment on environments(workspace,kind,branch) where archived is null;
create index pending_sync on environments(retry_at) where retry_at is not null;
create table preview_hooks (
 id uuid primary key, workspace uuid not null references tenants, provider text not null,
 project text not null, hostname text not null, config text not null,
 remaining integer not null check(remaining>=0), unique(workspace,provider)
);
-- A run keeps its original deployment URL across redeployments.
create table verified_deployments (
 cell uuid references environments, hook uuid references preview_hooks on delete cascade,
 url text not null, primary key(cell,hook,url)
);
alter table environments add column vercel_hook uuid references preview_hooks on delete set null;
create table deployment_receipts (
 hook uuid references preview_hooks on delete cascade, digest text, primary key(hook,digest)
);
create table webhook_sources (
 id uuid primary key, cell uuid not null references tenants, provider text not null,
 secret text not null, event_name text, key_id uuid not null references api_keys
);
