-- CircuitSnips on D1: initial schema.
--
-- Ported from the Supabase schema (supabase/setup.sql and its migrations,
-- removed with this change; see git history). Differences:
--
-- * Ids are lowercase uuid strings; existing profile and circuit ids are kept
--   on import so URLs, favourites and ownership survive.
-- * Timestamps are ISO 8601 UTC strings (strftime('%Y-%m-%dT%H:%M:%fZ')), so
--   they sort as text and parse with new Date().
-- * circuits.tags is a JSON array of strings.
-- * circuits.status replaces is_public: 'public' | 'private' | 'delisted'.
--   Delisted circuits keep their metadata but are hidden everywhere and their
--   schematic is never served (HTTP 410).
-- * The original schematic (raw_sexpr) is not stored here: it lives in R2 at
--   sources/<id>.kicad_sch (D1 statements are capped at 100 KB and rows at
--   2 MB; schematics may be 1 MB). The processed, KiCanvas-ready file stays at
--   schematics/<id>.kicad_sch.
-- * Row Level Security becomes explicit checks in the API worker
--   (worker/authz.ts); the counter, updated_at and search triggers are SQLite
--   triggers below; global_stats is computed on read (GET /api/stats).
-- * Sign-in is WorkOS AuthKit, handled by the worker: users_auth links a
--   profile to its WorkOS user, email and role; sessions holds our own
--   sessions (hashed ids).
--
-- D1 enforces foreign keys. Recursive triggers are off, so the updated_at
-- triggers' own UPDATEs don't fire them again.

-- ---------------------------------------------------------------------------
-- Profiles: public profile and root identity. Everything a user owns
-- references profiles(id).
-- ---------------------------------------------------------------------------
CREATE TABLE profiles (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE,
  avatar_url TEXT,
  bio TEXT,
  website TEXT,
  github_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT username_length CHECK (length(username) BETWEEN 3 AND 30),
  CONSTRAINT username_format CHECK (username NOT GLOB '*[^A-Za-z0-9_-]*')
);

CREATE TRIGGER profiles_updated_at
AFTER UPDATE OF username, avatar_url, bio, website, github_url ON profiles
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE profiles SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.id;
END;

-- ---------------------------------------------------------------------------
-- Sign-in identity (private: never returned by public endpoints)
-- ---------------------------------------------------------------------------
CREATE TABLE users_auth (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- WorkOS User Management user id (user_...), set on first WorkOS sign-in
  -- or by the WorkOS import
  workos_user_id TEXT UNIQUE,
  -- Lowercase. Used to link a first WorkOS sign-in to an existing profile
  -- when both sides have verified it.
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_sign_in_at TEXT
);

CREATE INDEX users_auth_email_idx ON users_auth(email);

-- Our sessions. The cookie holds a random token; only its SHA-256 is stored.
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- WorkOS session id (`sid` of the access token), to end it on logout
  workos_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX sessions_user_id_idx ON sessions(user_id);
CREATE INDEX sessions_expires_at_idx ON sessions(expires_at);

-- ---------------------------------------------------------------------------
-- Batch imports (audit trail of scraper imports)
-- ---------------------------------------------------------------------------
CREATE TABLE import_batches (
  id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL DEFAULT 'github_scraper',
  imported_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  bot_user_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  total_records INTEGER NOT NULL DEFAULT 0,
  successful_imports INTEGER NOT NULL DEFAULT 0,
  failed_imports INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'failed', 'partial')),
  error_log TEXT,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- Circuits
-- ---------------------------------------------------------------------------
CREATE TABLE circuits (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,

  -- From the schematic, computed by the uploader's browser
  component_count INTEGER NOT NULL DEFAULT 0,
  wire_count INTEGER NOT NULL DEFAULT 0,
  net_count INTEGER NOT NULL DEFAULT 0,

  category TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  license TEXT NOT NULL DEFAULT 'CERN-OHL-S-2.0',

  -- Counters: written only by triggers and the increment endpoints
  view_count INTEGER NOT NULL DEFAULT 0,
  copy_count INTEGER NOT NULL DEFAULT 0,
  favorite_count INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,

  status TEXT NOT NULL DEFAULT 'public'
    CHECK (status IN ('public', 'private', 'delisted')),

  -- Owner's paper size choice (NULL = auto-detect)
  sheet_size TEXT CHECK (sheet_size IS NULL OR sheet_size IN ('A4', 'A3', 'A2')),
  -- Paper size the processed R2 schematic uses: sheet_size, or the size the
  -- uploader's browser detected. Lets the worker rebuild the R2 file without
  -- parsing the schematic. NULL for circuits without a stored source.
  paper_size TEXT CHECK (paper_size IS NULL OR paper_size IN ('A4', 'A3', 'A2')),

  -- Processed, KiCanvas-ready schematic: <R2>/schematics/<id>.kicad_sch[?v=N]
  schematic_r2_url TEXT,
  thumbnail_light_url TEXT,
  thumbnail_dark_url TEXT,
  -- Thumbnail version allocation counter (see thumbnail-versions-core.ts)
  thumbnail_version INTEGER DEFAULT 0,

  -- Import provenance
  github_owner TEXT,
  github_repo TEXT,
  batch_import_id TEXT REFERENCES import_batches(id) ON DELETE SET NULL,

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

  CONSTRAINT slug_format CHECK (length(slug) > 0 AND slug NOT GLOB '*[^a-z0-9-]*'),
  CONSTRAINT tags_array CHECK (json_valid(tags) AND json_type(tags) = 'array')
);

CREATE INDEX circuits_user_id_idx ON circuits(user_id, created_at);
CREATE INDEX circuits_status_created_idx ON circuits(status, created_at);
CREATE INDEX circuits_status_copies_idx ON circuits(status, copy_count);
CREATE INDEX circuits_category_idx ON circuits(category);
CREATE INDEX circuits_batch_import_id_idx ON circuits(batch_import_id);

-- Edits that change what a page shows bump updated_at (sitemap lastmod);
-- counters don't
CREATE TRIGGER circuits_updated_at
AFTER UPDATE OF slug, title, description, category, tags, license, status,
  sheet_size, schematic_r2_url, thumbnail_light_url, thumbnail_dark_url
ON circuits
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE circuits SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.id;
END;

-- ---------------------------------------------------------------------------
-- Full-text search (port of search_vector / search_circuits_weighted).
-- Delisted circuits are not indexed. Ranking weights are applied at query
-- time with bm25() (worker/search.ts).
-- ---------------------------------------------------------------------------
CREATE VIRTUAL TABLE circuits_fts USING fts5(
  circuit_id UNINDEXED,
  title,
  tags,
  description,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER circuits_fts_insert AFTER INSERT ON circuits
WHEN NEW.status <> 'delisted'
BEGIN
  INSERT INTO circuits_fts (circuit_id, title, tags, description)
  VALUES (
    NEW.id,
    NEW.title,
    (SELECT group_concat(value, ' ') FROM json_each(NEW.tags)),
    NEW.description
  );
END;

CREATE TRIGGER circuits_fts_update
AFTER UPDATE OF title, tags, description, status ON circuits
BEGIN
  DELETE FROM circuits_fts WHERE circuit_id = OLD.id;
  INSERT INTO circuits_fts (circuit_id, title, tags, description)
  SELECT
    NEW.id,
    NEW.title,
    (SELECT group_concat(value, ' ') FROM json_each(NEW.tags)),
    NEW.description
  WHERE NEW.status <> 'delisted';
END;

CREATE TRIGGER circuits_fts_delete AFTER DELETE ON circuits
BEGIN
  DELETE FROM circuits_fts WHERE circuit_id = OLD.id;
END;

-- ---------------------------------------------------------------------------
-- Favourites
-- ---------------------------------------------------------------------------
CREATE TABLE favorites (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  circuit_id TEXT NOT NULL REFERENCES circuits(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, circuit_id)
);

CREATE INDEX favorites_circuit_id_idx ON favorites(circuit_id);

CREATE TRIGGER favorites_count_insert AFTER INSERT ON favorites
BEGIN
  UPDATE circuits SET favorite_count = favorite_count + 1
  WHERE id = NEW.circuit_id;
END;

CREATE TRIGGER favorites_count_delete AFTER DELETE ON favorites
BEGIN
  UPDATE circuits SET favorite_count = max(favorite_count - 1, 0)
  WHERE id = OLD.circuit_id;
END;

-- ---------------------------------------------------------------------------
-- Comments (threaded via parent_comment_id) and likes
-- ---------------------------------------------------------------------------
CREATE TABLE circuit_comments (
  id TEXT PRIMARY KEY NOT NULL,
  circuit_id TEXT NOT NULL REFERENCES circuits(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  parent_comment_id TEXT REFERENCES circuit_comments(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  likes_count INTEGER NOT NULL DEFAULT 0,
  is_edited INTEGER NOT NULL DEFAULT 0 CHECK (is_edited IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT content_length CHECK (length(content) BETWEEN 1 AND 10000)
);

CREATE INDEX circuit_comments_circuit_id_idx ON circuit_comments(circuit_id, created_at);
CREATE INDEX circuit_comments_user_id_idx ON circuit_comments(user_id);
CREATE INDEX circuit_comments_parent_id_idx ON circuit_comments(parent_comment_id);

CREATE TRIGGER circuit_comments_edited
AFTER UPDATE OF content ON circuit_comments
WHEN NEW.content IS NOT OLD.content
BEGIN
  UPDATE circuit_comments
  SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), is_edited = 1
  WHERE id = NEW.id;
END;

CREATE TRIGGER circuit_comments_count_insert AFTER INSERT ON circuit_comments
BEGIN
  UPDATE circuits SET comment_count = comment_count + 1
  WHERE id = NEW.circuit_id;
END;

CREATE TRIGGER circuit_comments_count_delete AFTER DELETE ON circuit_comments
BEGIN
  UPDATE circuits SET comment_count = max(comment_count - 1, 0)
  WHERE id = OLD.circuit_id;
END;

CREATE TABLE comment_likes (
  id TEXT PRIMARY KEY NOT NULL,
  comment_id TEXT NOT NULL REFERENCES circuit_comments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (comment_id, user_id)
);

CREATE INDEX comment_likes_user_id_idx ON comment_likes(user_id);

CREATE TRIGGER comment_likes_count_insert AFTER INSERT ON comment_likes
BEGIN
  UPDATE circuit_comments SET likes_count = likes_count + 1
  WHERE id = NEW.comment_id;
END;

CREATE TRIGGER comment_likes_count_delete AFTER DELETE ON comment_likes
BEGIN
  UPDATE circuit_comments SET likes_count = max(likes_count - 1, 0)
  WHERE id = OLD.comment_id;
END;

-- ---------------------------------------------------------------------------
-- Moderation flags. Not public: reporters see nothing back, admins see all.
-- ---------------------------------------------------------------------------
CREATE TABLE circuit_flags (
  id TEXT PRIMARY KEY NOT NULL,
  circuit_id TEXT NOT NULL REFERENCES circuits(id) ON DELETE CASCADE,
  flagged_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  reason TEXT NOT NULL CHECK (reason IN (
    'inappropriate_content', 'copyright_violation', 'spam', 'inaccurate_data',
    'broken_circuit', 'duplicate', 'other'
  )),
  details TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'reviewed', 'resolved', 'dismissed', 'actioned'
  )),
  reviewed_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  reviewed_at TEXT,
  admin_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX circuit_flags_circuit_id_idx ON circuit_flags(circuit_id);
CREATE INDEX circuit_flags_created_at_idx ON circuit_flags(created_at);
CREATE INDEX circuit_flags_flagged_by_idx ON circuit_flags(flagged_by);
CREATE INDEX circuit_flags_reviewed_by_idx ON circuit_flags(reviewed_by);

CREATE TRIGGER circuit_flags_updated_at
AFTER UPDATE OF status, admin_notes, reviewed_by, reviewed_at ON circuit_flags
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE circuit_flags SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.id;
END;

-- ---------------------------------------------------------------------------
-- Thumbnail history: every version ever uploaded, for audit and rollback
-- ---------------------------------------------------------------------------
CREATE TABLE thumbnail_history (
  id TEXT PRIMARY KEY NOT NULL,
  circuit_id TEXT NOT NULL REFERENCES circuits(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  thumbnail_light_url TEXT NOT NULL,
  thumbnail_dark_url TEXT NOT NULL,
  regenerated_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  regenerated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  is_current INTEGER NOT NULL DEFAULT 0 CHECK (is_current IN (0, 1)),
  notes TEXT,
  UNIQUE (circuit_id, version)
);

CREATE INDEX thumbnail_history_regenerated_by_idx ON thumbnail_history(regenerated_by);
