-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Dealscope initial schema (design §5).
-- Until the first tagged release this file may still be edited; after that, add new migrations only.
-- Conventions: timestamps are ISO-8601 UTC TEXT written by the application; booleans are INTEGER 0/1;
-- JSON is TEXT. Every personal table carries user_id (design §4.5).

-- People -----------------------------------------------------------------------------------------

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE,
  display_name  TEXT    NOT NULL,
  password_hash TEXT,                                   -- NULL until sign-in is set up
  role          TEXT    NOT NULL CHECK (role IN ('owner', 'member')),
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at    TEXT    NOT NULL,
  last_login_at TEXT
) STRICT;

-- At most one owner.
CREATE UNIQUE INDEX users_one_owner ON users (role) WHERE role = 'owner';

CREATE TABLE invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT    NOT NULL UNIQUE,
  role       TEXT    NOT NULL CHECK (role IN ('member')),
  created_by INTEGER NOT NULL REFERENCES users (id),
  expires_at TEXT    NOT NULL,
  used_by    INTEGER REFERENCES users (id),
  used_at    TEXT,
  revoked_at TEXT
) STRICT;

CREATE TABLE sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  expires_at   TEXT    NOT NULL,
  last_seen_at TEXT
) STRICT;
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  token_hash   TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
) STRICT;
CREATE INDEX api_tokens_user ON api_tokens (user_id);

-- Password-reset links the owner issues (design §4.5): one use, short-lived.
CREATE TABLE password_resets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT    NOT NULL UNIQUE,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_by INTEGER NOT NULL REFERENCES users (id),
  created_at TEXT    NOT NULL,
  expires_at TEXT    NOT NULL,
  used_at    TEXT,
  revoked_at TEXT
) STRICT;
CREATE INDEX password_resets_user ON password_resets (user_id);

-- OAuth for /mcp (design §4.2), as the MCP authorization spec and claude.ai's connector client
-- need: clients register themselves (RFC 7591), sign-in gives a one-use code (PKCE), and a grant
-- holds the current access and refresh tokens, rotated on each refresh. A grant is a "connected
-- app" on the Account page.
CREATE TABLE oauth_clients (
  id                 TEXT    PRIMARY KEY,               -- the client_id we issued
  name               TEXT    NOT NULL,
  redirect_uris_json TEXT    NOT NULL,
  created_at         TEXT    NOT NULL,
  last_used_at       TEXT
) STRICT;

CREATE TABLE oauth_codes (
  code_hash      TEXT    PRIMARY KEY,
  client_id      TEXT    NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  redirect_uri   TEXT    NOT NULL,
  code_challenge TEXT    NOT NULL,
  scope          TEXT    NOT NULL,
  resource       TEXT    NOT NULL,
  expires_at     TEXT    NOT NULL,
  used_at        TEXT
) STRICT;

CREATE TABLE oauth_grants (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id            INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id          TEXT    NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  scope              TEXT    NOT NULL,
  resource           TEXT    NOT NULL,
  access_hash        TEXT    NOT NULL UNIQUE,
  access_expires_at  TEXT    NOT NULL,
  refresh_hash       TEXT    NOT NULL UNIQUE,
  refresh_expires_at TEXT    NOT NULL,
  created_at         TEXT    NOT NULL,
  last_used_at       TEXT,
  revoked_at         TEXT
) STRICT;
CREATE INDEX oauth_grants_user ON oauth_grants (user_id);

-- Requests to each marketplace, per hour and user (design §12): the shared request budget and the
-- owner's usage page. user_id is 0 for the instance's own background work (users are disabled,
-- never deleted).
CREATE TABLE source_requests (
  hour     TEXT    NOT NULL,                           -- YYYY-MM-DDTHH (UTC)
  source   TEXT    NOT NULL,
  user_id  INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (hour, source, user_id)
) STRICT;

CREATE TABLE user_settings (
  user_id                  INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  home_json                TEXT,                        -- resolved place (design §6.3); NULL until set, no default location
  radius_miles             REAL,                        -- miles everywhere; sources convert
  default_schedule_minutes INTEGER,
  default_max_pages        INTEGER CHECK (default_max_pages >= 1),  -- pages per run for every source; NULL = the owner's limit
  updated_at               TEXT    NOT NULL
) STRICT;

-- Per-source defaults (design §6.3). No row means: on, if the owner enabled the source.
CREATE TABLE user_source_settings (
  user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  source        TEXT    NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  settings_json TEXT    NOT NULL DEFAULT '{}',         -- location/radius override and the source's own options
  updated_at    TEXT    NOT NULL,
  PRIMARY KEY (user_id, source)
) STRICT;

-- Sources and their health -----------------------------------------------------------------------

CREATE TABLE source_health (
  source               TEXT    PRIMARY KEY,
  status               TEXT    NOT NULL CHECK (status IN ('ok', 'degraded', 'blocked', 'disabled')),
  last_ok_at           TEXT,
  last_error_at        TEXT,
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Shared reference data from sources, e.g. Craigslist's region list (design §6.3).
CREATE TABLE source_reference (
  source     TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (source, key)
) STRICT;

-- Listings (shared facts) ------------------------------------------------------------------------

CREATE TABLE listings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source            TEXT    NOT NULL,
  source_listing_id TEXT    NOT NULL,
  url               TEXT    NOT NULL,
  title             TEXT    NOT NULL,
  image_url         TEXT,
  location          TEXT,
  condition         TEXT,
  seller            TEXT,                               -- never stored for eBay (design §7.7)
  mpn               TEXT,
  category          TEXT,
  -- The price and shipping at the latest sighting: a copy of its newest listing_prices row.
  price             REAL,
  shipping          REAL,
  -- The newest run that saw it, from any search. No foreign key: run ids are never reused, so the
  -- number keeps ordering availability checks against sightings after its run is gone (design §5.2).
  last_run_id       INTEGER,
  first_seen_at     TEXT    NOT NULL,
  last_seen_at      TEXT    NOT NULL,
  raw_json          TEXT,
  UNIQUE (source, source_listing_id),
  CHECK (source <> 'ebay' OR seller IS NULL)
) STRICT;
CREATE INDEX listings_last_seen ON listings (last_seen_at);

-- A listing's price history (design §5.1): a row when it's first seen and each time its price or
-- shipping changes, from whichever search saw it. Goes only with the listing.
CREATE TABLE listing_prices (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  run_id     INTEGER NOT NULL,                         -- no foreign key, as listings.last_run_id
  price      REAL,
  shipping   REAL,
  seen_at    TEXT    NOT NULL
) STRICT;
CREATE INDEX listing_prices_listing ON listing_prices (listing_id, id);

CREATE TABLE listing_details (
  listing_id  INTEGER PRIMARY KEY REFERENCES listings (id) ON DELETE CASCADE,
  description TEXT,
  photos_json TEXT,
  seller_json TEXT,                                     -- never for eBay
  posted_at   TEXT,
  fetched_at  TEXT    NOT NULL
) STRICT;

-- Wants and searches (personal) ------------------------------------------------------------------

CREATE TABLE wants (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  -- A whole product line ("any Fenix 8"), by key; the want's specific products are in want_products.
  line_key         TEXT,
  text_filter      TEXT,
  target_price     REAL,
  max_price        REAL,
  condition        TEXT,
  params_json      TEXT    NOT NULL DEFAULT '{}',       -- source-settings overrides for its generated searches
  status           TEXT    NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'paused', 'found', 'archived')),
  schedule_minutes INTEGER,
  created_by       TEXT    NOT NULL CHECK (created_by IN ('user', 'agent')),
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL,
  -- When you or your assistant last used it (design §5.3); scheduled runs don't count.
  last_used_at     TEXT    NOT NULL,
  -- Archived after 90 days unused: its searches are deleted, and what it had found is kept here.
  archived_at      TEXT,
  snapshot_json    TEXT,
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
) STRICT;

-- The specific products a want targets (design §7.1). A want with none is a line want (line_key)
-- or a temporary one (text_filter alone).
CREATE TABLE want_products (
  want_id  INTEGER NOT NULL REFERENCES wants (id) ON DELETE CASCADE,
  model_id INTEGER NOT NULL REFERENCES catalog_models (id),
  PRIMARY KEY (want_id, model_id)
) STRICT;
CREATE INDEX want_products_model ON want_products (model_id);
CREATE INDEX wants_user ON wants (user_id);

CREATE TABLE searches (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind             TEXT    NOT NULL CHECK (kind IN ('saved', 'scratch', 'want')),
  want_id          INTEGER REFERENCES wants (id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  query            TEXT    NOT NULL,
  params_json      TEXT    NOT NULL DEFAULT '{}',       -- price range, source-settings overrides
  schedule_minutes INTEGER,
  expires_at       TEXT,
  created_by       TEXT    NOT NULL CHECK (created_by IN ('user', 'agent')),
  created_at       TEXT    NOT NULL,
  archived_at      TEXT,
  -- When you or your assistant last used it (design §5.3); scheduled runs don't count.
  last_used_at     TEXT    NOT NULL,
  CHECK ((kind = 'want') = (want_id IS NOT NULL))
) STRICT;
CREATE INDEX searches_user ON searches (user_id);
CREATE INDEX searches_want ON searches (want_id);

CREATE TABLE runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  search_id           INTEGER NOT NULL REFERENCES searches (id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  trigger             TEXT    NOT NULL CHECK (trigger IN ('schedule', 'ui', 'agent')),
  started_at          TEXT    NOT NULL,
  finished_at         TEXT,
  status              TEXT    NOT NULL CHECK (status IN ('running', 'ok', 'partial', 'failed')),
  source_results_json TEXT,
  UNIQUE (search_id, seq)
) STRICT;

-- Which searches found which listings (design §5.1): links only, no prices. A link not seen for
-- 30 days lapses; deleting a search deletes its links and nothing else.
CREATE TABLE search_listings (
  search_id      INTEGER NOT NULL REFERENCES searches (id) ON DELETE CASCADE,
  listing_id     INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  first_seq      INTEGER NOT NULL,                     -- the search's runs, by seq
  last_seq       INTEGER NOT NULL,
  last_run_id    INTEGER NOT NULL,
  -- Miles from the search's location to the listing's place (local sites); NULL when unknown.
  distance_miles REAL,
  first_seen_at  TEXT    NOT NULL,
  last_seen_at   TEXT    NOT NULL,
  PRIMARY KEY (search_id, listing_id)
) STRICT;
CREATE INDEX search_listings_listing ON search_listings (listing_id);
CREATE INDEX search_listings_last_seen ON search_listings (last_seen_at);

-- Facts ------------------------------------------------------------------------------------------

CREATE TABLE availability_checks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  checked_at TEXT    NOT NULL,
  result     TEXT    NOT NULL CHECK (result IN ('live', 'gone', 'unknown')),
  method     TEXT    NOT NULL,
  detail     TEXT,
  -- The newest run id when the check was recorded. Orders checks against sightings without
  -- timestamps (design §5.2): a listing seen in a later run (listings.last_run_id) is back.
  after_run_id INTEGER
) STRICT;
CREATE INDEX availability_checks_listing ON availability_checks (listing_id, id);

-- Product catalog (shared, mined; design §7.2). No eBay-derived counts or prices are stored. ----

-- Specific products (design §7.2): one item you could buy new by its part number. Grouped into
-- lines ("Milwaukee M18", "Garmin Fenix 8") for browsing and line wants.
CREATE TABLE catalog_models (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical_key TEXT    NOT NULL UNIQUE,
  brand         TEXT    NOT NULL,
  line_key      TEXT,
  line_name     TEXT,
  display_name  TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('provisional', 'established', 'rejected')),
  merged_into   INTEGER REFERENCES catalog_models (id),
  first_seen_at TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
) STRICT;

CREATE TABLE catalog_aliases (
  model_id INTEGER NOT NULL REFERENCES catalog_models (id) ON DELETE CASCADE,
  alias    TEXT    NOT NULL,
  PRIMARY KEY (model_id, alias)
) STRICT;
CREATE INDEX catalog_aliases_alias ON catalog_aliases (alias);
-- A product's part numbers ("48111865") and barcodes ("G45242533381", leading zeros dropped).
CREATE TABLE catalog_codes (
  code     TEXT    PRIMARY KEY,
  model_id INTEGER NOT NULL REFERENCES catalog_models (id) ON DELETE CASCADE
) STRICT;

-- One row: the catalog's version, bumped on every catalog change so classifications made against
-- an older catalog get re-run (design §7.2 "Reclassification").
CREATE TABLE catalog_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  version    INTEGER NOT NULL,
  updated_at TEXT    NOT NULL
) STRICT;
INSERT INTO catalog_state (id, version, updated_at) VALUES (1, 1, '1970-01-01T00:00:00.000Z');

CREATE TABLE catalog_samples (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  query      TEXT    NOT NULL,
  fetched_at TEXT    NOT NULL,
  items      INTEGER NOT NULL,
  details    INTEGER NOT NULL
) STRICT;

-- Classification and claims (shared, with per-user overrides; design §7.3–7.4) -------------------

CREATE TABLE classifications (
  listing_id      INTEGER PRIMARY KEY REFERENCES listings (id) ON DELETE CASCADE,
  model_id        INTEGER REFERENCES catalog_models (id),
  line_key        TEXT,
  confidence      REAL    NOT NULL,
  -- {"flags": [...], "candidates": [...], "matched": "..."}: doubts, the products it could be
  -- when it isn't clear which ("one of these"), and what identified it.
  flags_json      TEXT    NOT NULL DEFAULT '{}',
  catalog_version INTEGER NOT NULL,
  classified_at   TEXT    NOT NULL
) STRICT;
CREATE INDEX classifications_model ON classifications (model_id);

CREATE TABLE claims (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id   INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  attr         TEXT    NOT NULL,
  value        TEXT    NOT NULL,
  -- owner: a resolution by the owner (resolve_attribute), which settles a dispute for everyone
  -- who hasn't made their own claim.
  source       TEXT    NOT NULL CHECK (source IN ('rules', 'agent', 'user', 'owner')),
  user_id      INTEGER REFERENCES users (id) ON DELETE SET NULL,
  evidence     TEXT,
  confidence   REAL    NOT NULL,
  withdrawn_at TEXT,
  created_at   TEXT    NOT NULL
) STRICT;
CREATE INDEX claims_listing ON claims (listing_id, attr);

CREATE TABLE condition_signals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  signal     TEXT    NOT NULL CHECK (signal IN
               ('for_parts', 'damaged', 'bad_condition', 'shutter_count', 'battery', 'bundle', 'scam')),
  value      TEXT,
  source     TEXT    NOT NULL,
  user_id    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  confidence REAL    NOT NULL,
  created_at TEXT    NOT NULL
) STRICT;
CREATE INDEX condition_signals_listing ON condition_signals (listing_id);

-- Market knowledge (design §7.9); shared unless marked private -----------------------------------

CREATE TABLE market_observations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  reported_by      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind             TEXT    NOT NULL CHECK (kind IN ('sold', 'offer_accepted', 'retail', 'asking_elsewhere',
                     'trade_in', 'bound', 'velocity', 'supply', 'event', 'regional')),
  model_id         INTEGER REFERENCES catalog_models (id),
  scope            TEXT,
  listing_id       INTEGER REFERENCES listings (id) ON DELETE SET NULL,
  price            REAL,
  price_low        REAL,
  price_high       REAL,
  count            INTEGER,
  condition        TEXT,
  period_start     TEXT,
  period_end       TEXT,
  expires_at       TEXT,
  source_label     TEXT,
  evidence         TEXT,
  confidence       REAL    NOT NULL,
  visibility       TEXT    NOT NULL CHECK (visibility IN ('shared', 'private')),
  created_at       TEXT    NOT NULL,
  retired_at       TEXT
) STRICT;
CREATE INDEX market_observations_model ON market_observations (model_id);

CREATE TABLE model_notes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reported_by     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  model_id        INTEGER NOT NULL REFERENCES catalog_models (id),
  scope           TEXT,
  kind            TEXT    NOT NULL CHECK (kind IN ('identify', 'issue', 'value_factor', 'scam_pattern')),
  body            TEXT    NOT NULL,
  structured_json TEXT,
  source_label    TEXT,
  evidence        TEXT,
  confidence      REAL    NOT NULL,
  visibility      TEXT    NOT NULL CHECK (visibility IN ('shared', 'private')),
  created_at      TEXT    NOT NULL,
  retired_at      TEXT
) STRICT;
CREATE INDEX model_notes_model ON model_notes (model_id);


-- Comparable cache (eBay asking: max 6 h, summaries only) and calibration ------------------------

CREATE TABLE comps_cache (
  model_id        INTEGER NOT NULL REFERENCES catalog_models (id) ON DELETE CASCADE,
  condition       TEXT    NOT NULL,
  source          TEXT    NOT NULL,
  summary_json    TEXT    NOT NULL,
  fetched_at      TEXT    NOT NULL,
  expires_at      TEXT    NOT NULL,
  PRIMARY KEY (model_id, condition, source)
) STRICT;

CREATE TABLE calibration (
  category   TEXT    NOT NULL,
  condition  TEXT    NOT NULL,
  factor     REAL    NOT NULL,
  points     INTEGER NOT NULL,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (category, condition)
) STRICT;

-- Personal marks ---------------------------------------------------------------------------------

-- Hides are per search; the search carries the user_id.
CREATE TABLE search_hides (
  search_id  INTEGER NOT NULL REFERENCES searches (id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  hidden_at  TEXT    NOT NULL,
  by         TEXT    NOT NULL CHECK (by IN ('user', 'agent')),
  PRIMARY KEY (search_id, listing_id)
) STRICT;

-- "Wrong product for this search": the listing isn't what this search looks for. It sinks in this
-- search only; it says nothing about the listing anywhere else.
CREATE TABLE search_wrong_products (
  search_id  INTEGER NOT NULL REFERENCES searches (id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  marked_at  TEXT    NOT NULL,
  by         TEXT    NOT NULL CHECK (by IN ('user', 'agent')),
  PRIMARY KEY (search_id, listing_id)
) STRICT;

CREATE TABLE listing_marks (
  user_id          INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  listing_id       INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  verdict          TEXT    CHECK (verdict IN ('saved', 'passed', 'bought')),
  target_price     REAL,
  price_at_too_much REAL,
  too_much_at      TEXT,
  updated_by       TEXT    NOT NULL CHECK (updated_by IN ('user', 'agent')),
  updated_at       TEXT    NOT NULL,
  PRIMARY KEY (user_id, listing_id)
) STRICT;

CREATE TABLE notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  author     TEXT    NOT NULL CHECK (author IN ('user', 'agent')),
  topic      TEXT    NOT NULL DEFAULT 'general' CHECK (topic IN ('general', 'seller')),
  body       TEXT    NOT NULL,
  created_at TEXT    NOT NULL
) STRICT;
CREATE INDEX notes_user_listing ON notes (user_id, listing_id);

CREATE TABLE preferences (
  user_id    INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  body       TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  updated_by TEXT    NOT NULL CHECK (updated_by IN ('user', 'agent'))
) STRICT;

CREATE TABLE preference_suggestions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body        TEXT    NOT NULL,
  rationale   TEXT,
  -- The explicit ranking rule it proposes, e.g. {"kind":"signal","signal":"for_parts","adjust":-25}.
  -- Once accepted, it applies to ranking as stated (design §7.5, §11); never silently.
  rule_json   TEXT,
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed')),
  created_at  TEXT    NOT NULL,
  resolved_at TEXT
) STRICT;
CREATE INDEX preference_suggestions_user ON preference_suggestions (user_id);

CREATE TABLE comparisons (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  created_at TEXT    NOT NULL
) STRICT;
CREATE INDEX comparisons_user ON comparisons (user_id);

-- Items belong to a comparison, which carries the user_id.
CREATE TABLE comparison_items (
  comparison_id INTEGER NOT NULL REFERENCES comparisons (id) ON DELETE CASCADE,
  listing_id    INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  note          TEXT,
  PRIMARY KEY (comparison_id, listing_id)
) STRICT;

-- Feedback (design §7.5) -------------------------------------------------------------------------

CREATE TABLE feedback (
  user_id           INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  listing_id        INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  author            TEXT    NOT NULL CHECK (author IN ('user', 'agent')),
  vote              INTEGER CHECK (vote IN (1, -1)),
  reasons_json      TEXT    NOT NULL DEFAULT '[]',
  note              TEXT,
  price_at_feedback REAL,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL,
  PRIMARY KEY (user_id, listing_id, author)
) STRICT;
CREATE INDEX feedback_listing ON feedback (listing_id);

-- Agent state, activity and the change log -------------------------------------------------------

CREATE TABLE agent_state (
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (user_id, key)
) STRICT;

CREATE TABLE activity (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  actor       TEXT    NOT NULL CHECK (actor IN ('user', 'agent')),
  via         TEXT,
  op          TEXT    NOT NULL,
  target      TEXT,
  before_json TEXT,
  after_json  TEXT,
  undone_at   TEXT,
  created_at  TEXT    NOT NULL
) STRICT;
CREATE INDEX activity_user ON activity (user_id, id);

CREATE TABLE changes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,         -- doubles as the "since" cursor
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  search_id  INTEGER REFERENCES searches (id) ON DELETE CASCADE,
  want_id    INTEGER REFERENCES wants (id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL CHECK (kind IN ('new', 'price_drop', 'price_rise', 'target_met', 'want_match', 'gone', 'back')),
  old_value  REAL,
  new_value  REAL,
  run_id     INTEGER REFERENCES runs (id) ON DELETE SET NULL,
  created_at TEXT    NOT NULL
) STRICT;
CREATE INDEX changes_user ON changes (user_id, id);
