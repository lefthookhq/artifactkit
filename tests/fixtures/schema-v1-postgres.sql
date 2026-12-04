-- Frozen copy of the Postgres schema before ADR 0005 step 5 (artifactkit at the previous version).
-- The upgrade test installs this, writes rows, then applies the current schema over it. Do not edit.

create table if not exists artifact_meta (
  id           text primary key,
  title        text not null,
  description  text not null default '',
  owner        text not null,
  version      integer not null,
  share_token  text,
  created_at   timestamptz not null,
  updated_at   timestamptz not null
);
create unique index if not exists artifact_meta_share_token on artifact_meta (share_token) where share_token is not null;
create index if not exists artifact_meta_owner on artifact_meta (owner, updated_at desc);

-- bodies live here; deliberately no foreign key so the BodyStore can own their lifecycle
create table if not exists artifact_version (
  artifact_id  text not null,
  version      integer not null,
  body         text not null,
  bytes        integer not null,
  created_by   text not null,
  created_at   timestamptz not null,
  primary key (artifact_id, version)
);

create table if not exists artifact_share (
  token        text primary key,
  artifact_id  text not null references artifact_meta(id) on delete cascade
);

create table if not exists comment_thread (
  id           text primary key,
  artifact_id  text not null,
  version      integer not null,
  anchor_id    text,
  anchor_text  text,
  status       text not null default 'open',
  created_at   timestamptz not null,
  resolved_at  timestamptz
);
create index if not exists comment_thread_artifact on comment_thread (artifact_id, created_at);

create table if not exists comment (
  id           text primary key,
  thread_id    text not null references comment_thread(id) on delete cascade,
  author_id    text,
  author_name  text not null,
  body         text not null,
  created_at   timestamptz not null
);
create index if not exists comment_thread_id on comment (thread_id, created_at);


create table if not exists artifact_state (
  artifact_id  text not null,
  scope        text not null,
  key          text not null,
  value        text not null,
  rev          integer not null,
  bytes        integer not null,
  updated_at   timestamptz not null,
  primary key (artifact_id, scope, key)
);
create index if not exists artifact_state_artifact on artifact_state (artifact_id);


create table if not exists artifact_events (
  seq          bigserial primary key,
  artifact_id  text not null,
  type         text not null,
  payload      jsonb not null,
  at           timestamptz not null
);
create index if not exists artifact_events_artifact_seq on artifact_events (artifact_id, seq);
