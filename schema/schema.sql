-- The store's database: one SQLite file (data/store.db). Applied on every start; every statement
-- is idempotent. Times are ISO-8601 UTC text; booleans are 0/1 with a CHECK.
-- Rules that must hold whoever writes (server, script, a second process) are triggers here.

pragma foreign_keys = on;

create table if not exists apps (
  id            integer primary key autoincrement,
  slug          text not null unique check (slug <> '' and slug not glob '*[^a-z0-9-]*'),
  name          text not null check (name <> ''),
  package_name  text,                          -- Android id; learned from the first build
  source_type   text not null default 'git' check (source_type in ('git','local','upload')),
  repo_url      text,
  source_path   text,
  default_ref   text not null default 'main',
  builder       text not null default 'gradle' check (builder in ('gradle','gradle-jdk21','flutter')),
  gradle_module text not null default 'app',
  gradle_task   text not null default 'assembleRelease',
  build_args    text,                          -- extra words for "flutter build apk"
  -- store page
  tagline       text,
  category      text,
  description   text,
  screenshots   text,                          -- JSON array of file names under data/media/<slug>/
  shareable     integer not null default 1 check (shareable in (0,1)),   -- 0 = no share links, ever
  archived      integer not null default 0 check (archived in (0,1)),
  -- where else it is published (optional, see docs/configuration.md)
  play_package  text,
  ios_bundle_id text,
  app_store_url text,
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  check (source_type <> 'git' or repo_url is not null),
  check (source_type <> 'local' or source_path is not null)
);

create table if not exists builds (
  id              integer primary key autoincrement,
  app_id          integer not null references apps(id) on delete cascade,
  channel         text not null default 'stable' check (channel in ('stable','beta')),
  status          text not null default 'queued' check (status in ('queued','running','success','failed','canceled')),
  origin          text not null default 'farm' check (origin in ('farm','api')),   -- built here, or uploaded
  platform        text not null default 'android' check (platform in ('android','ios','macos','windows','linux')),
  artifact_type   text not null default 'apk',  -- apk aab ipa dmg pkg zip exe msix msi appimage deb
  git_ref         text,
  git_sha         text,
  version_name    text,
  version_code    integer,
  package_name    text,
  min_os          text,
  artifact_path   text,
  artifact_sha256 text,
  size_bytes      integer,
  signed          integer not null default 0 check (signed in (0,1)),
  signer          text,                         -- 'apk-cert-sha256:<hex>', 'apk-debug:<hex>' or 'apple-team:<id>'
  distribution    text,                         -- iOS: ad-hoc | development | enterprise | app-store
  release_notes   text,
  log_path        text,
  error           text,
  triggered_by    text not null default 'admin',
  external_id     text,                         -- the uploader's idempotency key
  artifact_name   text,
  queued_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at      text,
  finished_at     text
);
create index if not exists builds_app_idx     on builds(app_id);
create index if not exists builds_status_idx  on builds(status);
create index if not exists builds_app_ver_idx on builds(app_id, version_code desc);
-- The same upload (app + key + file name) is taken once, however often a CI job retries.
create unique index if not exists builds_external_uq on builds(app_id, external_id, artifact_name) where external_id is not null;

-- What the store offers: the newest successful build per app, channel and platform.
-- An .aab is kept but never offered: no phone can install one.
drop view if exists v_latest_build;
create view v_latest_build as
select * from (
  select b.id as build_id, b.*, row_number() over (
           partition by b.app_id, b.channel, b.platform
           order by (b.version_code is null), b.version_code desc, b.finished_at desc, b.id desc) as rn
  from builds b where b.status = 'success' and b.artifact_type <> 'aab'
) where rn = 1;

-- ── identity pin ─────────────────────────────────────────────────────────────
-- The first properly signed build of an app on a platform pins its package id and signer; a later
-- build that differs is refused here, whatever wrote it. Android checks the signer on update but
-- not on a fresh install, so without this a leaked upload token could ship a look-alike.
-- Every app built here has the same signer, so a package id also belongs to one app only: otherwise one
-- project could replace another on people's phones.
-- A debug-signed APK never sets the pin, and is refused once a real key is pinned.
create table if not exists app_identity (
  app_id         integer not null references apps(id) on delete cascade,
  platform       text not null,
  package_name   text,
  signer         text not null,
  first_build_id integer,
  created_at     text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  primary key (app_id, platform)
);
drop trigger if exists builds_identity_check_ins;
create trigger builds_identity_check_ins before insert on builds
for each row when new.status = 'success'
begin
  select raise(abort, 'identity: signed with a different key than this app''s earlier builds')
  from app_identity i where i.app_id = new.app_id and i.platform = new.platform and new.signer is not i.signer
    and new.artifact_type <> 'aab';
  select raise(abort, 'identity: the package id differs from this app''s earlier builds')
  from app_identity i where i.app_id = new.app_id and i.platform = new.platform
    and i.package_name is not null and new.package_name is not null and new.package_name <> i.package_name;
  select raise(abort, 'identity: another app in this store already has this package id')
  from app_identity i where i.app_id <> new.app_id and i.platform = new.platform and i.package_name = new.package_name;
end;
drop trigger if exists builds_identity_pin_ins;
create trigger builds_identity_pin_ins after insert on builds
for each row when new.status = 'success' and new.signer is not null and new.signer not like 'apk-debug:%'
begin
  insert or ignore into app_identity (app_id, platform, package_name, signer, first_build_id)
  values (new.app_id, new.platform, new.package_name, new.signer, new.id);
end;
drop trigger if exists builds_identity_check_upd;
create trigger builds_identity_check_upd before update of status on builds
for each row when new.status = 'success'
begin
  select raise(abort, 'identity: signed with a different key than this app''s earlier builds')
  from app_identity i where i.app_id = new.app_id and i.platform = new.platform and new.signer is not i.signer
    and new.artifact_type <> 'aab';
  select raise(abort, 'identity: the package id differs from this app''s earlier builds')
  from app_identity i where i.app_id = new.app_id and i.platform = new.platform
    and i.package_name is not null and new.package_name is not null and new.package_name <> i.package_name;
  select raise(abort, 'identity: another app in this store already has this package id')
  from app_identity i where i.app_id <> new.app_id and i.platform = new.platform and i.package_name = new.package_name;
end;
drop trigger if exists builds_identity_pin_upd;
create trigger builds_identity_pin_upd after update of status on builds
for each row when new.status = 'success' and new.signer is not null and new.signer not like 'apk-debug:%'
begin
  insert or ignore into app_identity (app_id, platform, package_name, signer, first_build_id)
  values (new.app_id, new.platform, new.package_name, new.signer, new.id);
end;

-- ── upload tokens for CI ─────────────────────────────────────────────────────
-- Only the SHA-256 of a token is stored; the token is shown once.
create table if not exists api_tokens (
  id           integer primary key autoincrement,
  name         text not null unique,
  token_hash   text not null unique,
  apps         text not null default '*',       -- '*' or comma-separated slugs
  can_upload   integer not null default 1 check (can_upload in (0,1)),
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at text,
  revoked_at   text
);
create table if not exists api_audit (
  id integer primary key autoincrement,
  at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  token_name text, method text, path text, status integer, ip text, detail text
);

create trigger if not exists apps_touch after update on apps
for each row when new.updated_at = old.updated_at
begin
  update apps set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = new.id;
end;

-- What Google Play says about each app, refreshed daily by server/play.js.
-- track = the most public one with a live release: production > beta (open testing) > alpha (closed) > internal.
create table if not exists play_status (
  app_id        integer primary key references apps(id) on delete cascade,
  package_name  text not null,
  track         text,
  version_name  text,
  checked_at    text not null
);

-- What App Store Connect says, refreshed daily by server/asc.js.
create table if not exists asc_status (
  app_id        integer primary key references apps(id) on delete cascade,
  bundle_id     text not null,
  apple_id      text,
  live_version  text,
  state         text,
  checked_at    text not null
);

-- ── Versioned app media ─────────────────────────────────────────────
-- Everything in an app's fastlane folders that a store shows: App Store screenshots
-- (iPhone/iPad), preview videos, the iOS 27 product-page art (header / search / universal),
-- and Google Play's phone screenshots + feature graphic. Each import that finds DIFFERENT
-- content becomes a new numbered set; an identical import is a no-op. Sets are history:
-- they are never edited, and the files they name (content-hash names under
-- data/media/<slug>/) are never deleted.
create table if not exists media_sets (
  id         integer primary key autoincrement,
  app_id     integer not null references apps(id) on delete cascade,
  version    integer not null check (version >= 1),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source     text,              -- 'build #<id>' | 'admin' | 'cli' | 'api'
  changes    text,              -- JSON {"added":[...],"removed":[...],"changed":[...]}
  signature  text not null,     -- sha256 of the set's canonical item list
  unique (app_id, version)
);
create table if not exists media_items (
  id          integer primary key autoincrement,
  set_id      integer not null references media_sets(id) on delete cascade,
  kind        text not null check (kind in ('screenshot','preview','header','search','universal','feature_graphic')),
  store       text not null check (store in ('app_store','google_play')),
  device      text not null check (device in ('iphone','ipad','phone','any')),
  locale      text not null,    -- 'en-US', 'ro', … or '*' = every locale (art kept outside a locale folder)
  position    integer not null check (position >= 1),
  file        text not null,    -- name under data/media/<slug>/
  web_file    text,             -- smaller JPEG for the web page (large images only)
  poster_file text,             -- previews: the poster frame as a JPEG
  sha256      text not null,
  width       integer,
  height      integer,
  duration_s  real,
  poster_s    real,
  bytes       integer not null,
  unique (set_id, store, kind, device, locale, position),
  -- which kinds belong to which store and device, so a bad import cannot file an iPad shot
  -- under Google Play or a video without a length
  check ((kind = 'screenshot' and ((store = 'app_store' and device in ('iphone','ipad')) or (store = 'google_play' and device = 'phone')))
      or (kind = 'preview' and store = 'app_store' and device in ('iphone','ipad') and duration_s > 0)
      or (kind in ('header','search','universal') and store = 'app_store' and device = 'any')
      or (kind = 'feature_graphic' and store = 'google_play' and device = 'any'))
);
create index if not exists media_items_set_idx on media_items(set_id);
create index if not exists media_items_file_idx on media_items(file);
-- Versions count up by one per app, and a new version must actually differ from the last.
drop trigger if exists media_sets_version_check;
create trigger media_sets_version_check before insert on media_sets
for each row
begin
  select raise(abort, 'media: version must be the previous version + 1')
  where new.version <> coalesce((select max(version) from media_sets where app_id = new.app_id), 0) + 1;
  select raise(abort, 'media: identical to the latest set')
  where new.signature = (select signature from media_sets where app_id = new.app_id order by version desc limit 1);
end;
-- History is immutable.
drop trigger if exists media_sets_no_update;
create trigger media_sets_no_update before update on media_sets
begin select raise(abort, 'media: sets are history and cannot be changed'); end;
drop trigger if exists media_items_no_update;
create trigger media_items_no_update before update on media_items
begin select raise(abort, 'media: items are history and cannot be changed'); end;
-- Items are added only to the newest set (the one being written in the same transaction).
drop trigger if exists media_items_latest_only;
create trigger media_items_latest_only before insert on media_items
for each row
begin
  select raise(abort, 'media: items can only be added to the newest set')
  where new.set_id <> (select s2.id from media_sets s1 join media_sets s2 on s2.app_id = s1.app_id
                       where s1.id = new.set_id order by s2.version desc limit 1);
end;

-- ── shares ──────────────────────────────────────────────────────
-- A share link lets someone with no account download ONE build. Only the SHA-256 of the
-- random token is stored; the link itself is shown once, when it is made. The rules live
-- here, not in the server, so a second writer (a script, the CLI) cannot get round them.
create table if not exists shares (
  id               integer primary key autoincrement,
  build_id         integer not null references builds(id) on delete cascade,
  token_hash       text not null unique check (length(token_hash) = 64 and token_hash not glob '*[^0-9a-f]*'),
  -- the exact file that was checked for credentials: served only while it is still that file
  file_sha256      text not null check (length(file_sha256) = 64 and file_sha256 not glob '*[^0-9a-f]*'),
  file_size        integer not null check (file_size > 0),
  file_id          text not null,            -- device:inode:mtime at share time; a replaced file no longer matches
  created_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
                     check (created_at glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
  expires_at       text check (expires_at is null or expires_at glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
  revoked_at       text check (revoked_at is null or revoked_at glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
  downloads        integer not null default 0,
  last_download_at text,
  one_time         integer not null default 0 check (one_time in (0,1)),
  opened_at        text                      -- one-time links: first download; switched off shortly after
);
create index if not exists shares_build_idx on shares(build_id);
-- Every token ever switched off, kept for good: a switched-off link can never come back,
-- not by un-setting revoked_at, nor by deleting the row and inserting it again.
create table if not exists shares_revoked (token_hash text primary key);

-- Only a finished, installable build of an app that may be shared, with a token never used before.
drop trigger if exists shares_check_ins;
create trigger shares_check_ins before insert on shares
for each row
begin
  select raise(abort, 'share: only a successful build can be shared')
  where not exists (select 1 from builds b where b.id = new.build_id and b.status = 'success'
                    and b.artifact_path is not null and b.artifact_type <> 'aab');
  select raise(abort, 'share: this app cannot be shared')
  where exists (select 1 from builds b join apps a on a.id = b.app_id
                where b.id = new.build_id and a.shareable = 0);
  select raise(abort, 'share: the file differs from the one recorded for this build')
  where exists (select 1 from builds b where b.id = new.build_id
                and ((b.artifact_sha256 is not null and lower(b.artifact_sha256) <> new.file_sha256)
                  or (b.size_bytes is not null and b.size_bytes <> new.file_size)));
  select raise(abort, 'share: a new link starts unrevoked and unused')
  where new.revoked_at is not null or new.downloads <> 0 or new.opened_at is not null;
  select raise(abort, 'share: this token was used before')
  where exists (select 1 from shares where token_hash = new.token_hash)
     or exists (select 1 from shares_revoked where token_hash = new.token_hash);
end;
-- A link keeps its build, token, file and expiry; switching off is final.
drop trigger if exists shares_immutable;
create trigger shares_immutable before update on shares
for each row
when new.id is not old.id or new.build_id is not old.build_id or new.token_hash is not old.token_hash
  or new.file_sha256 is not old.file_sha256 or new.file_size is not old.file_size or new.file_id is not old.file_id
  or new.created_at is not old.created_at or new.expires_at is not old.expires_at
  or (old.revoked_at is not null and new.revoked_at is not old.revoked_at)
  or new.downloads < old.downloads or new.one_time is not old.one_time
  or (old.opened_at is not null and new.opened_at is not old.opened_at)
begin
  select raise(abort, 'share: build, token, file and expiry cannot change, and switching off cannot be undone');
end;
drop trigger if exists shares_remember_revoked;
create trigger shares_remember_revoked after update of revoked_at on shares
for each row when old.revoked_at is null and new.revoked_at is not null
begin
  insert or ignore into shares_revoked (token_hash) values (new.token_hash);
end;
-- A live link cannot be deleted (switch it off first); this also stops deleting a build or app
-- that still has a live link.
drop trigger if exists shares_no_delete_live;
create trigger shares_no_delete_live before delete on shares
for each row when old.revoked_at is null
begin
  select raise(abort, 'share: switch the link off before deleting it (or its build or app)');
end;
drop trigger if exists shares_revoked_keep;
create trigger shares_revoked_keep before delete on shares_revoked
begin select raise(abort, 'share: the switched-off list is kept for good'); end;
drop trigger if exists shares_revoked_fixed;
create trigger shares_revoked_fixed before update on shares_revoked
begin select raise(abort, 'share: the switched-off list is kept for good'); end;
-- A build with a link that is not switched off keeps its file, status and app.
drop trigger if exists builds_shared_fixed;
create trigger builds_shared_fixed before update on builds
for each row
when (new.artifact_path is not old.artifact_path or new.artifact_sha256 is not old.artifact_sha256
      or new.size_bytes is not old.size_bytes or new.status is not old.status or new.app_id is not old.app_id
      or new.artifact_type is not old.artifact_type)
  and exists (select 1 from shares s where s.build_id = old.id and s.revoked_at is null)
begin
  select raise(abort, 'share: this build has a live share link; switch it off first');
end;

-- Files that a live link points at: any cleanup of old build files must keep these.
drop view if exists v_shared_files;
create view v_shared_files as
select b.artifact_path as artifact_path, count(*) as live_shares
from shares s join builds b on b.id = s.build_id
where s.revoked_at is null and (s.expires_at is null or s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
group by b.artifact_path;
