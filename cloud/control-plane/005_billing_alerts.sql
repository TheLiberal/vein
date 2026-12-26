-- Apply after 002. Existing prepaid organizations retain their current terms.
create table plans (
 owner text primary key references accounts,
 tier text not null default 'prepaid' check(tier in ('prepaid','free','pro','enterprise')),
 cells integer not null default 0 check(cells between 0 and 254),
 customer text unique, subscription text unique, paid_until timestamptz, paid_invoice text,
 soft integer check(soft>=0), hard integer check(hard>=0), check(soft<=hard),
 auto_topup boolean not null default false,
 check(not auto_topup or hard is not null)
);
create table subscriptions (
 owner text references plans, operation uuid, tier text not null, cells integer not null,
 session_id text unique, subscription text unique, closed boolean not null default false,
 primary key(owner,operation)
);
create unique index one_pending on subscriptions(owner) where not closed;
alter table tenants add column funding text not null default 'prepaid';
create table usage_ledger (
 tenant uuid references tenants, operation uuid, env text not null,
 runs bigint not null, steps bigint not null, storage_bytes bigint not null, egress_bytes bigint not null,
 dlq integer not null, recorded_at timestamptz not null default now(), primary key(tenant,operation)
);
create index usage_time on usage_ledger(tenant,env,recorded_at desc);
create table destinations (
 tenant uuid references tenants, env text, kind text, channel text, threshold integer not null check(threshold>0),
 ciphertext text not null, primary key(tenant,env,kind,channel)
);
create table notifications (
 id bigint generated always as identity primary key,
 tenant uuid, env text, kind text, channel text, occurrence text, payload text not null,
 retry_at timestamptz default now(), attempts int default 0,
 foreign key(tenant,env,kind,channel) references destinations on delete cascade,
 unique(tenant,env,kind,channel,occurrence)
);
create index pending_notifications on notifications(retry_at) where retry_at is not null;
create table replicas (tenant uuid primary key references tenants, ciphertext text not null);
alter table checkout add column automatic boolean not null default false,
 add column initiated timestamptz not null default now(),
 add column pending_intent text unique, add column failed boolean not null default false;
alter table cell_placement add column desired_version text,
 add column engine_version text, add column upgrade_ok boolean;

create table invoice_adjustments (
 invoice text, intent text, refunded boolean not null default false,
 disputed boolean not null default false, resolved boolean not null default false,
 primary key(invoice,intent)
);
create unique index outstanding_topup on checkout(owner) where automatic and intent is null and not failed;
alter table tenants add column alert_served timestamptz;
