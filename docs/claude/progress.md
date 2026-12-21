# Working notes

Decisions made while coding, and what the next session needs to know. The milestone checklist lives in `build-plan.md` §2.

## Milestone 1: Skeleton (2026-12-12)

**State:** done. Release workflow run #1 (manual, 2026-12-12) built all six executables and smoke-tested each on its own platform: linux-x64, linux-arm64 (`ubuntu-24.04-arm`), darwin-arm64, darwin-x64 (`macos-15-intel`), windows-x64, and musl (Alpine via docker). The runner labels work as written. A manual run publishes nothing; only a version tag (1.2.3 or v1.2.3) creates a GitHub release, which the user wants only at beta.

### What exists
- `src/main.ts`: the executable: `--home`, `--version`, `--help`. Resolves the home, creates the layout, rotates logs, loads config, refuses non-loopback, migrates (backing up first if the DB already exists), creates the owner, and serves.
- `src/home.ts`: home resolution (`--home` > `DEALSCOPE_HOME` > the executable's folder in a release build > `dev-home/` under `bun run`). `Home.path()` refuses any path outside the home.
- `src/config.ts`: `config.toml` (written from the embedded `config.example.toml` on first run) + the home's `.env` + process env (highest). Zod-validated, `.strict()`, so unknown keys are errors. Secrets come only from env or `.env`, into a separate `secrets` object.
- `src/db/`: `bun:sqlite` with WAL and foreign keys; numbered SQL migrations embedded via `import … with { type: "text" }` and listed in `migrations/index.ts` (a test checks the list matches the folder).
- `src/app.ts`: Hono with the Host check (421), JSON-only writes (415), `GET /health`, and the placeholder page with the AGPL "Source" footer link.
- `scripts/smoke.ts`: points HOME, TMPDIR, TEMP, XDG_*, APPDATA, LOCALAPPDATA and the cwd at empty canary folders, starts the given command with `--home <tmp>`, checks `/health`, stops it, and requires every canary to stay empty. Used by `tests/home.test.ts` (dev mode) and by the release workflow (each real executable). Uses only built-ins, so it runs without `bun install`.
- `scripts/build.ts`: all targets or the named ones; archives plus `SHA256SUMS` in `dist/release/`. On a tag build, the tag must equal the `package.json` version.
- `scripts/check-repo.ts`: fails if tracked (or, with `--staged`, staged) files include `.env`, databases, `dev-home/`, `data/` and so on. Ready to use as a pre-commit hook (milestone 12).

### Decisions
- **Bun 1.4.5**, installed as the release binary in `~/.bun/bin` (no shell rc changes: add it to PATH yourself). Pinned via `packageManager` in `package.json`; CI reads it from there.
- **TypeScript 6.0.3, not 7.0.** dependency-cruiser can't use TS 7.0's API (it supports 7.1 and later, which isn't out yet), so with 7.0 it silently cruised 0 modules. `tests/repo.test.ts` now fails if fewer than 11 modules are cruised. Revisit when TS 7.1 ships.
- **`minimumReleaseAge` = 14 days** in `bunfig.toml`, plus `exact = true`: no freshly published package versions.
- **Migration 0001 holds the whole design §5 schema**, as STRICT tables, except the OAuth tables (milestone 11, shaped by the MCP auth spec). **0001 may still be edited until the first tagged release**; after that, add new migrations only.
- Timestamps are ISO-8601 UTC TEXT written by the app (testable clock), not SQL defaults.
- Schema-level guards: at most one owner (partial unique index); `listings` rejects a seller on eBay rows (CHECK); tests check every personal table has a non-null `user_id` and that the catalog tables have no price or count columns.
- **The owner** is created on first run as username `owner` with no password. Sign-in arrives in milestone 11; until then `assertSafeListenAddress(…, false)` refuses every non-loopback host.
- `user_settings.home_json` starts NULL: no default location anywhere.
- `@types/bun` types `*.html` imports as `HTMLBundle` even with `{ type: "text" }`, so `app.ts` casts it. The real UI build (milestone 8) will replace the placeholder.
- The compiled executable disables `.env` and `bunfig.toml` autoloading (`--no-compile-autoload-*`); only our own loader reads the home's `.env`.
- `--sourcemap` also writes a `.map` next to each built executable; it isn't shipped in the archives.
- `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` in the `dev`, `start` and `test` scripts stops Bun from caching transpiled files in `~/.bun/install/cache/@t@`. Running `bun some-file.ts` directly still uses that cache. It's Bun's tooling cache, not Dealscope, but it can be deleted.
- Cross-compile runtimes download into `.cache/bun/` (the build sets `BUN_INSTALL_CACHE_DIR`).
- Live tests: `tests/live/*.live.test.ts`, gated by `describe.skipIf(DEALSCOPE_LIVE !== "1")`, so plain `bun test` skips them.
- CI runs the tests on Ubuntu, Windows and macOS; the release workflow smoke-tests linux-x64, linux-arm64 (`ubuntu-24.04-arm`), darwin-arm64 (`macos-latest`), darwin-x64 (`macos-15-intel`), windows-x64 and musl (via `docker run oven/bun:<ver>-alpine`, because JavaScript actions don't run in Alpine containers).

### CI
- 2026-12-12: CI passes on Ubuntu, Windows and macOS (run #4). Two fixes got it there:
  - SQLite's `-wal`/`-shm` files may remain in the home folder after the stop, and the home test now accepts them
  - `.gitignore` and `check-repo` anchor the runtime folders to the repo root, because `data/` had also matched `src/domain/data/`

- Artifact actions: `upload-artifact@v6` and `download-artifact@v7` (the Node 24 versions); v5 warned about Node 20.

## Step 0: reference notes

`docs/claude/reference-notes.md`, written from the old repo (reference only: nothing copied). Reviewed by the user on 2026-12-12; the decisions are in its §13.

## Design change: locations and per-source settings (2026-12-12, approved by the user)

New design §6.3, plus edits to §3, §4.5, §4.6, §5, §6.1, §9.2, §13 and §16:
- Users type a city or ZIP, never coordinates. It's resolved offline from an embedded US Census Gazetteer list (places plus ZIP areas). Radius is in **miles everywhere**, and each source converts (Facebook takes km).
- Three settings layers: owner limits → user per-source defaults → per-search/want overrides (`params_json`). One pure merge function in `domain/`, clamped to owner limits. Each run records the effective settings it used.
- Each source declares a Zod settings schema; the Settings form and MCP schemas are generated from it. Options marked *(verify)* in §6.3 must be confirmed by milestone 2 live checks, or dropped.
- Craigslist: the user picks regions (nearest suggested, owner cap of 5 by default). The region list is cached in `source_reference`; milestone 2 finds where it comes from.
- Migration 0001 now has `user_source_settings`, `source_reference`, `wants.params_json`, and `user_settings.radius_miles` (was `radius_km`).

Milestone 2 work this adds: build the places list (a script that turns the Census files into a compact embedded data file; the source files aren't committed), the settings merge, `find_places` and `list_craigslist_regions`.

## Milestone 2: Sources (2026-12-12)

**State:** done and accepted. `bun run test:live` got real results from Facebook and Craigslist (and OfferUp) near Austin, and each first result's availability check came back live. eBay passed its live check too (search, asking comps, catalog sample with 18 to 22 item specifics per item, no seller data) once the user's production keys were in `dev-home/.env`, which the live tests read.

### What exists
- `src/domain/`
  - `query-syntax.ts`: the search operators
  - `text.ts`: price parsing, normalization, similarity, accessory and model-token checks (review decisions applied)
  - `location.ts`: miles to km, distance, round up to fixed radius steps, nearest
  - `places.ts` + `data/`: the embedded Census places list (rebuild with `bun scripts/build-places.ts`)
  - `source-settings.ts`: the three-layer merge
- `src/sources/`
  - `types.ts`, `errors.ts`: the interface and errors
  - `http.ts`: one request at a time per source, minimum gap, retries for 5xx/429/network errors, 403 and challenge pages reported as blocked
  - one file per source
  - `registry.ts`
  - `test-source.ts`: the one-query check behind the live tests (later the Sources page and `test_source`)
- `src/services/sources.ts`: builds the sources' env from config.
- `config.toml` gained `[sources.facebook] doc_id` and `[sources.ebay] marketplace_id`.
- Fixtures are synthetic, shaped like the live pages; each fixture folder has a README. No real captures are committed (raw probes stayed in the session scratchpad).

### Live probe findings (2026-12-12), now in design §6.2 and §6.3
- **Craigslist:** search moved to `www.craigslist.org/search/area/<region>`. Confirmed parameters: `srchType=T` (titles only, on by default; it halves the noise), `purveyor=owner|dealer`, `hasPic`, `postedToday`, `postal` + `search_distance` (redirects to `/search/city/...&radius=`), `condition` codes (30 = excellent seen on a live page; the others are the standard series). `searchNearby` no longer exists. The region list is at `reference.craigslist.org/Areas`. Posting pages have `ld_posting_data` JSON-LD and an attribute block (condition, make, model, size).
- **Facebook:** the `doc_id` from the old repo still works. Fields changed:
  - price is in `amount_with_offset_in_currency` (cents)
  - `delivery_types` replaced `is_shipping_offered`
  - new flags: `is_sold`, `is_live`, `strikethrough_price`
  - 15 to 24 results per page; paging works
  - `listedWithinDays` changes the results; the condition value is accepted but its effect is unconfirmed
  - **Item page, logged out:** only the title, a generated summary (price and city), the category and one photo. The desktop item page returns 400. Design §6.2 still says the item page gives the description and photos: a correction has been proposed to the user.
- **OfferUp:** works with the cookie. Confirmed parameters: `radius` (steps 5/10/20/30/50/80), `SORT`, `CONDITION`, `PRICE_MIN`, `PRICE_MAX`. No paging (one page of up to 50).

### Decisions
- A source's `search` returns one page. Cursors: Craigslist's is the next region index; Facebook's carries the lsd token, so later pages don't refetch it; eBay's is the next offset.
- Radius steps round **up** (OfferUp), so a search covers at least the requested radius.
- A failed availability check throws (after retries); the run executor (milestone 3) must count that as unknown, never gone.
- eBay:
  - listings and raw JSON are built from a whitelist, so seller fields never get in (a test checks)
  - sandbox client ids (`-SBX-`) are refused
  - `comps` returns buy-it-now asking prices only
  - `catalogSample` fetches item specifics for the first N items
- cheerio is imported as `cheerio/slim` (no network code, no parse5).
- The places data (about 2 MB) is committed: it's derived from public-domain data and must be bundled into the executable. The Census downloads stay in `.cache/`.
- **For milestone 4:** a live eBay item had the MPN "Varies by configuration": a real junk MPN for the mining's rejection rules (design §16).
- Not built yet, for later milestones: caching the region list in `source_reference` (services), the per-source summary line, the owner limits in config (pages per run, region cap: the merge function takes them as inputs).

## Milestone 3: Core (2026-12-13)

**State:** accepted by the user on 2026-12-14. The acceptance test, `tests/run-garmin-fenix.test.ts`, runs a "garmin fenix" search twice through the real Craigslist and Facebook parsers against synthetic fixtures (`tests/fixtures/runs/`) and checks new, missing, seen, the price drop and rise, and the change log rows.

### What exists
- `src/domain/derive.ts`: the derived states as pure functions: latest run, new, seen, missing, unchecked, gone, current and first price, dropped this run, price drop overall, target met, and price-change and target-crossing helpers.
- `src/domain/source-settings.ts`: Zod schemas for the stored layers: `PlaceSchema`, `SourceLayerSchema`, `UserSourceLayerSchema` (`user_source_settings.settings_json`), `SearchParamsSchema` (`params_json`), and `overrideFor(params, source)`.
- `src/db/repo/`: `searches`, `runs` (next seq, one running run per search, `failInterruptedRuns`), `listings` (upsert, observations, checks, `listingTrackers`), `marks`, `changes`, `settings`, `source-health`.
- `src/services/runs.ts`: `executeRun(deps, {userId, searchId, trigger})`, design §12 steps 1–5, 8 and 9. Sources run side by side, each paging up to its limit. Each source's failure is isolated and recorded in its result and in `source_health`.
- `src/services/availability.ts`: `checkWithSource`, where a throw becomes `unknown`, and `recordAvailabilityCheck`, which writes `gone` changes to followers. The pass after each run is milestone 6.
- `src/services/search-results.ts`: a search's listings with their derived states, for one user.
- `src/services/sources.ts`: `ownerLimits(config)` and `createSourceContexts(env)`, one HTTP client per source for the life of the process.
- `config.toml`: `[sources.<name>] enabled` and `max_pages` (Craigslist: `max_regions`).
- Startup marks runs left `running` as failed.

### Decisions (all written into the design)
- **Checks are ordered against observations by run id, not time.** New column `availability_checks.after_run_id` (the newest run id when the check was recorded), added to migration 0001, which is still editable.
- **Gone uses the newest conclusive check.** An `unknown` result changes nothing either way, so a flaky check can't undo a confirmed gone.
- **Unchecked, not missing:** if a source didn't complete in the latest run, its absent listings are "unchecked". Otherwise one Facebook outage would make every Facebook listing "missing".
- **Change fan-out:** price changes, gone and back go to everyone following the listing: an unarchived search that observed it, or a mark other than "passed". "New" stays per search. Someone who wasn't following a listing gets only "new", with no price change.
- **Run status:** `failed` when no source returned a page (nothing is written, and the previous run stays the latest); `partial` on any source error or block; a source turned off or not set up doesn't count.
- The price range is also applied after fetching; a listing without a price is kept, as in the old code.
- Source health: `blocked` after 3 consecutive failures when the latest is a block; `degraded` otherwise; `ok` resets the count. Not-configured sources don't touch health.
- Fixed a test bug on the way: `sources-registry.test.ts` sorted the shared `SOURCE_NAMES` array in place, which reordered it for later test files. `SOURCE_NAMES` is now frozen.

### Not built yet (later milestones)
- Step 6 (classification, condition signals, want matches): milestone 4. Step 7 (the availability pass): milestone 6. Image pre-warm: milestone 6.
- Nothing calls `executeRun` from the app yet. The operation registry wires it up in milestone 7, and the scheduler queue in milestone 10.
- The per-source summary line ("Facebook: Austin 25 mi, local only · …") is UI work: `source_results_json` records the effective settings it needs.
- Caching the Craigslist region list in `source_reference`.
- Deleting a search and its orphaned data (design §5.1).

## Milestone 4: Catalog, classification and wants (2026-12-14)

**State:** accepted by the user on 2026-12-15. The acceptance test, `tests/catalog-acceptance.test.ts`, goes through the real eBay source (synthetic Browse API responses) and the real run executor:
1. mining the Garmin, Sony and Canon samples gives the expected models and axes
2. the four design-review cases classify correctly
3. a "Fenix 8 51mm sapphire" want matches a listing found by a friend's broad "garmin" search, and the run writes the want_match row to the want owner's change log only

The opt-in live run (`DEALSCOPE_LIVE=1 bun test tests/live/catalog.live.test.ts`, query in `DEALSCOPE_LIVE_CATALOG_QUERY`) was run against eBay for "garmin fenix" and "sony a7":
- **"garmin fenix":** Fenix 6, 6 Pro, 6X, 6X Pro, 7, 7X, 8, 8 Pro, 9, 9 Pro. The Fenix 8 got sizes 43/47/51mm and `solar`; the 9 Pro got 47/51mm.
- **"sony a7":** a7, a7 II, a7 III, a7 IV, a7C, a7C II, a7R, a7R II, a7S, a7S II. The a7 and a7 III got `body`.

### What exists
- `src/domain/normalize.ts`: title tokens (accents, units joined as `51mm`, generation markers to digits), `findPhrase` (spacing-insensitive, whole tokens only), MPN cleanup.
- `src/domain/conditions.ts`: condition signals from titles and descriptions, with negations ("no cracks").
- `src/domain/classify.ts`: the catalog types and `classify()`: longest alias, leftovers, MPN, axes (title, then MPN, then description), accessory and family rules.
- `src/domain/claims.ts`: `resolveAttribute`: you > owner resolution > people > evidence-backed agents > rules; disagreement at the deciding level is disputed.
- `src/domain/matching.ts`: the per-user `viewFor`, `scopeModels`, `matchLevel`, `generateQueries`.
- `src/catalog/mining.ts`, `clusters.ts`: pure mining over a sample.
- `src/db/repo/`: `catalog`, `classifications`, `claims`, `conditions`, `wants`, plus search list/update and `getUser`.
- `src/services/`:
  - `catalog.ts`: `applyMining`, `lookupCatalog` (eBay, or the title fallback)
  - `catalog-admin.ts`: search, details, new models, reject/restore, merge/undo, split, report
  - `classification.ts`: classify, reclassify stale, leftover discovery
  - `listing-facts.ts`: facts and per-user views
  - `wants.ts`: create from words, a model or a listing; edit; set queries; matches; `noteWantMatches`
  - `claims.ts`: add, withdraw, owner resolve
  - `searches.ts`: saved and scratch searches, promote, scratch to want
- The run executor does step 6 inside the run's transaction and returns `wantMatches`, `discovered` and `catalogLookup`. It calls `deps.requestCatalogLookup` when a run is mostly unclassified.
- Tests:
  - fixtures: `tests/fixtures/catalog/samples.ts` (synthetic samples)
  - helpers: `tests/helpers/ebay-catalog.ts` (serves samples as Browse API responses), `fake-source.ts` (shared with the run tests), `live-env.ts` (shared by live tests)

### Decisions (written into the design; flagged for review)
- **The live probe changed the axis rules.** Real item specifics are sparse: only about half the sample has them, size is split across "Size" and "Case Size", and display and lens appear only in titles. Mining now:
  - counts field values from titles too, for items without specifics
  - finds sizes and price-moving words in titles
  - names a title word by the field it appears in elsewhere in the sample (else the word itself: `sapphire`)
  - ignores colors, package dimensions, list fields and eBay's generic fields

  The synthetic Garmin sample was reshaped to match. Design §7.2 step 4 has the rules.
- **Model-name words:** "Pro" is part of a name only when titles put it right after the model at least 90% of the time (live data: "Pro" 100%, "Sapphire" 67%, "AMOLED" 40%) and the price moves. A model code with a digit beats a plain word in the same title, so "Sony Alpha" is no longer a model.
- **Axis values keep their unit:** `51mm`, not `51` (design §7.2 said "becomes 51").
- **Maturity without stored counts:** established when the model existed before this sample and this sample's support plus local classified listings reach 15. One sample therefore leaves everything provisional, and provisional models only ever give "likely". A want on a provisional model returns a `lookup` phrase to sample again (design §7.2 already said wants trigger mining).
- **Want matches are derived, never stored;** the first `want_match` change row is the record that the user has been told.
- **Temporary wants** match on text only (every plain word required), as likely.
- **Owner resolution** is a claim with source `owner` (migration 0001 edited). `catalog_state` holds the catalog version. `classifications.flags_json` is `{flags, leftover, matched}`.
- **Reclassification runs in-process,** not in a Bun Worker yet. It's fast at this scale; move it when it isn't.

### Not built yet (later milestones)
- Nothing drains the lookup suggestions yet (from runs and provisional wants): the scheduler queue is milestone 10. Until then a caller runs `lookupCatalog` directly. The operation registry wires the services in milestone 7.
- `valid_combo` notes flagging impossible classifications, disputed listings left out of comps, and factual feedback writing claims and signals: milestone 5.
- Scratch cleanup: milestone 10. Activity logging for merge, split and reject (the services return what undo needs): milestone 7.
- **Mining needs tuning on more real samples** (build plan open question 8). Known oddities from the live runs:
  - "premium" was briefly a Fenix 8 Pro axis
  - the 7X Pro is too thin to be a model, and showed up as a "configuration" of the 7X
  - A7R listings that don't say their generation mix 36, 42 and 61 MP bodies

## Milestone 5: Comparables, market knowledge, feedback and ranking (2026-12-15)

**State:** done (committed 2026-12-15). Build plan §3 has no review stop here. The acceptance test, `tests/pricing-acceptance.test.ts`:
- creates a "Fenix 8 51mm sapphire" want
- fetches eBay asking prices through the real eBay source (fake HTTP), giving an uncalibrated estimate as the range
- records a pasted list of six sold prices as observations

After that, the want's range comes from reported sales (median $543), the suggested offer changes, and the calibration factor becomes 0.854 (sold median ÷ asking median, 6 sales).

### What exists
- `src/domain/`
  - `estimate.ts`: ageing, weighted quantiles, `chooseRange` (sources in order, fallback by dropping constraints, notes and confidence), asking summaries, the estimate, calibration, offer gap and suggested offers, outliers
  - `market.ts`: observation and note types, visibility, liveness, bounds, timing advice, "priced to go", valid_combo, scam patterns, seller questions
  - `feedback.ts`: reasons, friend warnings, feedback patterns and preference rules
  - `ranking.ts`: `rank()` with `RANKING_WEIGHTS` (version 1; version 2 since milestone 8's review)
- `src/db/repo/`: `feedback`, `market` (observations, model notes, purchases), `notes`, `preferences` (note and suggestions), `comps` (eBay summary cache and calibration); marks now record "too much".
- `src/services/`
  - `feedback.ts`: give, clear, with side effects
  - `market.ts`: observations, notes, purchases, listing notes; recalibrates on new sales
  - `comps.ts`: `comparables`, `refreshAsking`, `recalibrate`, `listingPricing`, `wantPricing`
  - `ranking.ts`: `scoreListings`
  - `preferences.ts`: note, suggest, resolve, feedback patterns
  - also `searchResults` (score, reasons, warnings; `sort: "score"`) and `wantResults`
- eBay asking comps now carry the category id (for calibration by category).

### Decisions (written into the design)
- **Uncalibrated estimates use a factor of 1, labeled "uncalibrated" at low confidence,** rather than an invented discount. Calibration is re-learned on every new sale, accepted offer or purchase, from shared data only, and needs fresh (6-hour) asking summaries for the same models.
- **Estimate numbers:**
  - the 32nd percentile of freshness-weighted asking prices, with a range from the 25th percentile to the median
  - stale after 240 days
  - outlier under 70% of the range's low end
  - default offer gap 10% until there are 3 examples
- **"Wrong product"** is a model claim of `none`, a mismatch for wants. It follows the claims rules, so a friend's "wrong product" is the shared value for people without their own claim.
- **Claude's factual feedback needs a note;** it counts at half weight in ranking.
- **Accepted preference suggestions carry a rule** (`preference_suggestions.rule_json`, migration 0001 edited) and apply as their own visible reason. Feedback patterns: 3 or more 👎 on a condition signal or on accessories propose a −25 rule.
- **Observation fields:** `offer_accepted` uses `price` (accepted) and `price_high` (asking); a velocity report's ceiling is `price_high`.
- **Ranking weights** live in `domain/ranking.ts` and are passed in; owner-editable config comes with the operations (milestone 7).

### Not built yet
- Running the availability check that "already sold" feedback asks for (`giveFeedback` returns `checkAvailability`), and confirmed-gone listings feeding comparables after each run's availability pass: milestone 6.
- When asking prices get refreshed (on a want's run, or `get_comparables`): the operations (milestone 7) and the scheduler (milestone 10) call `refreshAsking`. Expired summaries are purged with `purgeExpiredAsking`; the daily job is milestone 10.
- Distance-based feedback patterns ("more than 30 miles away"): listings don't carry coordinates.
- `value_factor` and `identify` notes are stored and listed, but nothing computes with them yet. Claude reads them.

## Milestone 6: Availability and images (2026-12-17)

**State:** built and tested. Build plan §3 has no review stop here, so the next milestone is 7. Milestone 6 has no acceptance line of its own; it's covered by `tests/availability-pass.test.ts`, `tests/images.test.ts` and the image proxy tests in `tests/app.test.ts`.

### What exists
- **The availability pass** (`services/availability.ts`, `availabilityPass`):
  - runs after every non-failed run (`RunResult.availability`; `RunDeps.availabilityPass: false` turns it off)
  - checks up to 10 missing listings, oldest-seen first, skipping hidden, already-gone, owner-disabled and unconfigured ones, and sources that can't check
  - a listing confirmed gone re-runs calibration
- **On-demand checks:** `checkListingNow`, and `giveFeedbackAndCheck` for "already sold" feedback.
- **"Still up"** in search results: missing, but a later check found the page live.
- **Images:**
  - `domain/images.ts`: the allowlist, URL rules, cache key
  - `services/images.ts`: `createImageCache` with `get` (cache, single download per photo, `.part` then rename, file time updated on each serve), `prewarm`, `prune`
  - `db/repo/images.ts`: photo URLs per listing, and kept listings
- **`GET /api/image?url=`** in `app.ts`, given an image cache: 400 for refused URLs, 502 for image-host failures, `nosniff` and a `default-src 'none'` content policy.
- **The executable** prunes images at startup and daily, and purges expired eBay summaries at startup and hourly.
- **The run executor** hands new listings' thumbnails to `RunDeps.prewarmImages`.

### Decisions (written into the design)
- **The pass runs after the run's transaction** (it needs the network), so its gone rows follow the run's other changes. A live result keeps the listing missing, shown as "still up" (design §5.2 wins over the old repo's "counts as seen").
- **The image proxy is mounted now,** ahead of the operation registry: it's REST-only in the design. Until sign-in (milestone 11), the app refuses non-loopback addresses.
- **The kept set for pruning:** marks of any kind, notes, feedback, comparison items and want-match change rows.

### Not built yet
- Nothing calls `executeRun` from the app yet. The operations (milestone 7) will pass `prewarmImages` (the cache's `prewarm`, not awaited) and the source contexts.
- Fetching listing details (and with them more photos) on demand is `get_listing_details` in milestone 7. Pruning already counts details' photos as the listing's own.
- A live test of the proxy against a real marketplace photo.

## Milestone 7: Operations and API (2026-12-18)

**State:** built and tested. Build plan §3 has no review stop here; milestone 8 (the UI) is next and ends with one. Covered by:
- `tests/ops-registry.test.ts`: every operation once, unique routes, writes declare undo
- `tests/ops.test.ts`: the runner, and a search from creation to ranked results
- `tests/undo.test.ts`, `tests/api.test.ts` (REST), `tests/settings-ops.test.ts`
- `tests/isolation.test.ts`, both ways

### What exists
- **`src/ops/`**, the registry (68 operations):
  - `op.ts`: `op()`, `callOp()` (permission, input validation, handler, activity row, output check, `fields` projection), `page()` cursors, `OpError`
  - one file per area: `searches`, `wants`, `listings`, `feedback` (and claims), `market`, `catalog` (and comparables), `personal` (context, changes, comparisons, preferences, settings, sources), `admin` (instance settings)
  - `registry.ts`: `OPS`, plus `list_activity` and `undo`, which dispatches to each operation's own undo
- **`src/api/rest.ts`**: one Hono route per operation. Query and path values are typed by the input schema; writes take a JSON object; refusals answer 400, 403, 404, 409 or 502; anything else is logged and answered with a plain 500.
- **`services/env.ts`**: the `Env` operations run against: database, clock, sources and contexts, the live instance config (`InstanceStore`), owner limits, ranking weights, eBay, and the pre-warm hook. `memoryInstanceStore` for tests; `config.ts` has `fileInstanceStore` and `updateConfigFile`.
- **New services:**
  - `activity`, `listings` (`get_listing`, details fetch, marks, hides, notes), `results` (filters, sorts, grouping)
  - `comparisons`, `context` (`get_context`, `whats_changed`), `settings` (yours, sources, `test_source`, places, Craigslist regions cached in `source_reference`), `comparables`
  - `service-error.ts` and `errors.ts` (which errors are the caller's to fix)
  - undo helpers in the existing services
- **New repos:** `activity`, `comparisons`, `source-reference`; listing details, price and check history, orphan cleanup, hides, want and search deletion, mark restore, claim reinstatement.
- **`domain/instance-config.ts`**: the config schema (moved from `config.ts`), the `[ranking]` overrides, the owner's patch and its undo.
- **The executable** mounts the operations at `/api`, acting as the local owner (`via: "local"`) until sign-in; it refuses once a second user exists.

### Decisions (written into the design)
- **Undo:**
  - one activity row per write, naming its target
  - refused while a later write to the same target stands
  - deleting a search or want, splitting a model, runs, lookups and undo itself can't be undone, and say so
- **Claude's guardrails (design §10.4):** Claude deletes a saved search or a want only with `userAsked: true`; otherwise it archives or pauses.
- **Instance settings at runtime:** sources, limits, trusted hosts and ranking weights apply at once; host and port stay file-only; `config.toml`'s comments aren't kept after an edit.
- **Isolation exceptions:** shared market knowledge is the owner's to moderate, and change-log rows produced by shared facts may reach B. Nothing else of B's may change.
- **`get_results` leaves out hidden and gone listings unless asked.** It takes a search or a want.
- **`test_source`:** a success clears a blocked source; a failure isn't counted.
- **Added operations:** `want_from_search` (wants → from_search) and `clear_feedback` as a `listings` action.
- **`get_listing_details`** is a POST and isn't logged as activity: it fills the shared details cache.

### Not built yet
- **MCP (milestone 9):** the adapter, grouped tools and annotations, the parity test, `find_deals`, photos as images. The registry already says which tool and action each operation is.
- **Sign-in and accounts (milestone 11):** account, tokens, connected apps, and the admin's users, invites, password resets, usage and quotas.
- **Queues (milestone 10):** runs execute directly when asked, not through a queue, and lookup suggestions from runs aren't drained yet.
- No live run of the operations against real marketplaces: tests use fake sources.

## Milestone 8: UI (2026-12-19)

**State:** built and tested; **waiting for the user's review** (build plan §3). Covered by:
- `tests/ui/app-flow.test.ts`: the UI against the real app in one process (happy-dom, fake marketplaces): search bar → results, badges, drawer open/close/Escape, save, hide with Undo, refresh with drop amounts and the toast, preferences (Ctrl+S, unsaved edits survive a focus refresh), Activity undo, and every page rendering without an error
- `tests/ui/parity.test.ts`: every operation is called from the UI, or listed with a reason (`get_context`, `suggest_preference`, `get_want_matches`)
- `tests/ui/dom.test.ts` (`h()`, `safeUrl`, the image proxy, dialogs, toasts), `tests/ui/api.test.ts` (the client's requests), `tests/ui/format.test.ts` (badges, tags, "was N", sort cycle, refresh summary, price parsing)
- `tests/results-ops.test.ts` (the new result fields, the Saved mode, want match counts), `tests/app.test.ts` (the page, its boot data, CSP, the bundle)
- Checked by eye in headless Firefox against fixture data (search, drawer, 👎 dialog, want, settings), and the compiled executable serves the embedded UI.

### What exists
- **`src/ui/`**, no framework:
  - `main.ts` (layout, hash routes, focus refresh, 15 s sidebar poll, Escape), `api.ts` (typed client), `dom.ts` (`h()`, `safeUrl`, `proxied`, toasts, `ask()` and `confirmBox()` dialogs), `format.ts`, `context.ts`, `app.css` (light and dark)
  - `views/`: sidebar, search bar, search, want, saved, compare, listing drawer, preferences, activity, changes (home), sources, settings, catalog and model pages, admin; shared `results-table`, `actions`, `source-options` (schema-generated source settings, the Craigslist region picker), `market` (market info forms and lists)
- **Serving:** `src/ui-bundle.ts` is a Bun macro that runs `bun build` on `src/ui/main.ts`; `app.ts` serves `/`, `/app.js`, `/app.css`, all `no-store`. The page carries a boot JSON (version, who is calling, each operation's route) and a strict CSP.
- **Typed client:** `op()` keeps each operation's name as a literal type; the registry exports `OpName`, `OpInput<N>` and `OpOutput<N>`. The UI imports them type-only (a new dependency-cruiser rule allows type-only imports from `ops/`, nothing else).
- **Server additions:**
  - result rows carry `previousPrice`, `baseScore`, `vote`, `noteCount`, `firstSeenAt`
  - `get_results` with neither a search nor a want lists your marked listings (the Saved view)
  - `list_wants` items carry `matches` counts by level, listings still up only
- **Dev dependencies:** `happy-dom` and `@happy-dom/global-registrator` 21.0.4, for UI tests only. `tests/helpers/dom.ts` registers them per file and keeps Bun's own `Request`/`Response`/`Headers` (happy-dom's drop the Host header the app checks).

### Decisions (written into the design)
- **Filters stay on the server:** each toggle re-asks `get_results`; a second compact call gives the counts for "New only (N)", "Dropped this run (N)", "Show hidden (N)" and "Hide too much (N)". Only "Dropped this run" and the title/location text filter are applied in the page.
- **Refresh toast** comes from the refreshed rows (new, drops, at target) and the run's availability pass (sold or removed).
- **Search views show gone listings** (struck through) so the "gone" badge means something; `get_results` still leaves them out by default for Claude.
- **Two operations the UI was missing**, caught by the parity test: "+ New" want in the sidebar (`create_want` from words) and "↻ Refresh everything" on the home page (`run_all`).
- **Confirmation and prompts are the page's own dialogs**, never the browser's.

### Settled in the review (2026-12-19)
- **Every 👎 counts.** A 👎 costs at least −40 whatever its reasons: reasons that cost less on their own ("not my spec", "too far", "too expensive", "wrong product", "damaged") are topped up to −40; reasons that cost more ("not interested", "scam") keep their own. A 👎 only for the price stops counting once the price meets your target. The weight `thumbsDownBare` is now `thumbsDown`, and `RANKING_WEIGHTS` is version 2.
- **An unmet target lowers a saved listing too**, as intended.
- **No names on shared values:** the drawer keeps "a friend" and "someone's Claude" (§7.4); the "set by Sam's Claude" item is dropped from §13.
- **Startup checks the schema.** After migrating, the database's schema is compared with what the migrations build on an empty in-memory database. A database made by an earlier build of an edited 0001 is refused at startup, with every missing or different table, column and index listed, instead of failing later in a query. This happened to dev-home's database, which was made at milestone 1; it was moved to `dev-home/data/backups/dealscope.db.pre-m8-schema`.

### Not built yet
- Sign-in, invite and account pages, and the admin's users, invites, usage, budgets and quotas (milestone 11). Without a caller the page shows "Sign in to continue."
- Schedules are saved but nothing runs them until the scheduler (milestone 10).
- `bun run dev` restarts on server changes only: the UI is bundled when `app.ts` loads, so restart after editing `src/ui/`.

## Milestone 9: MCP and agent (2026-12-20)

**State:** built, tested and committed by the user. The acceptance steps that need a real client (Claude Code connecting, "did you find anything good for me?", the Fenix want showing in the UI) are for the user to run.
Covered by:
- `tests/mcp.test.ts`: the official client against the app in one process; instructions, the tool list per caller, parity, annotations, examples, errors, photos as images, and the Fenix want from chat
- `tests/find-deals.test.ts`: candidates, exclusions, staleness, wants first, the cursor, targets met, photos
- the isolation table (`find_deals`, `get_listing_photos`), the registry and UI parity tests

### What exists
- **`src/mcp/`**:
  - `adapter.ts`: tools built from the registry, `/mcp` over streamable HTTP (the SDK's web-standard transport, stateless, JSON responses), `callTool` routing, image content
  - `tools.ts`: each tool's title, when to use it, and one example (a test checks every example against its operation's schema)
  - `instructions.md`: the server instructions (design §10.3), in MCP tool names
- **New operations** (`src/ops/agent.ts`, MCP-only, `rest: null`): `find_deals` and `get_listing_photos` (`get_listing` with `includePhotos`). Services in `services/agent.ts`; `agent_state` repo.
- **`Env.images`**: the photo cache, for photos as images.
- **The executable** serves `/mcp`, acting as the local owner's Claude (`actor: "agent"`, `via: "local"`) until sign-in. Connect with `claude mcp add --transport http dealscope http://127.0.0.1:8780/mcp`.
- **Tool selection eval**: `tests/evals/tool-selection.yaml` and `scripts/eval-tools.ts` (`bun run eval:tools [--runs N] [--only text]`), with Claude Opus 5.5 and the server-side refusal fallback. Not run yet: it calls the Claude API.
- **Dependencies**: `@modelcontextprotocol/sdk` 1.32.2 (runtime), `@anthropic-ai/sdk` 1.17.0 (dev, for the eval). Pinned to releases at least two weeks old.

### Decisions (written into the design)
- **Resource tools take one flat object** (`action` plus every action's fields, each saying which actions use it), since the API that serves Claude refuses a union at the top of a tool's schema. Each call is still checked against its action's own schema, and the description lists every action's fields.
- **Annotations come from the operations:** read-only when none writes, destructive when one deletes, retires, rejects, merges, splits, revokes, clears, withdraws or undoes (and always for `admin`), open-world when one waits on the network.
- **Descriptions use MCP names:** the adapter rewrites registry names ("`catalog` → `get_model`").
- **find_deals:** news comes only from the change log since Claude's cursor, so nothing repeats; the best three listings per saved search that Claude hasn't judged come back until it gives feedback; refreshing stops starting runs after about a minute. Scratch searches aren't included.
- **Photos aren't resized** (no image codec without native add-ons); at most 8 per call, larger than 3.5 MB skipped.
- **Owner catalog moderation over MCP:** the owner's Claude sees it in `admin` (marked destructive); members' agents don't.
- **`/mcp` checks `Origin`** when one is sent, on top of the host check.

### Not built yet
- Personal access tokens and OAuth on `/mcp`, and per-client `via` names in the activity log (milestone 11).
- ~~find_deals refreshes directly, not through the queue~~: it uses the queue since milestone 10.

## Milestone 10: Scheduler (2026-12-20)

**State:** built and tested; committed by the user. No review stop (build plan §3). The scheduler is off by default (the user's call).
Covered by `tests/scheduler.test.ts`: jitter bounds, backoff, the queue (concurrency, joining, manual first, promotion, closing), due searches and wants, catch-up pacing, a manual run joining a scheduled one, skipped sources, nothing queued with no usable source, the off switch, scratch cleanup, background lookups (dedupe, cooldown, retry, from a run). `tests/run-catalog.test.ts` checks that discovered models ask for a lookup.

### What exists
- **`services/queue.ts`**: every run goes through `env.queue` (built by `createEnv`). One run per search (asking again joins it), 2 at once, people before the schedule; a waiting scheduled run someone asks for moves up and takes their trigger. `close()` at shutdown refuses what's waiting.
- **`services/scheduler.ts`**: `tick()` every 60 s (first one 30 s after start) queues due saved searches and active wants, most overdue first, adding none while 2 scheduled runs wait. `maintenance()` at startup and daily: expired scratch searches deleted with orphaned listings; provisional models of active wants get a lookup. After a want's scheduled runs, `comparablesFor` refreshes expired asking prices.
- **`services/lookups.ts`**: the background lookup queue (one at a time, 10 s apart, 20 waiting at most, 7-day cooldown per phrase from `catalog_samples`, 1 h after a failure). Fed by runs (`catalogLookup`, discovered models), want creation on a provisional model, and maintenance. `RunResult.catalogLookupQueued` says whether a run's phrase was queued; the UI's toast says so instead of offering the lookup.
- **`domain/schedule.ts`**: `nextDue` with fixed jitter, `searchDue`, `wantDue`, `sourceHold` (backoff).
- **Run executor**: scheduled runs skip held sources (status `skipped`, not partial, health untouched).
- **Shown**: `nextRunAt` on searches and wants (search and want pages: "Every 6 h, next in 3 h"); `health.scheduledRunsSkip` on `list_sources` (Sources page).
- **Config**: `[scheduler] enabled`, **off by default** (the user's call: no background traffic out of the box); restart to change. Off, nothing is scheduled, runs' lookup requests are dropped, `nextRunAt` is null, and the UI shows "scheduler off" next to schedules (`get_settings.schedulerEnabled`). Scratch cleanup runs either way; manual runs still go through the queue. `env.scheduling()` reads it.
- **Repo**: `db/repo/schedule.ts` (system queries across users, marked so), `lastSampleAt`.

### Decisions (written into the design)
- **Runs someone waits for go first**, and `run_all` / `run_want` queue everything at once (the queue paces them, 2 at a time) instead of one after another.
- **Catch-up pacing** is the same rule all the time, not a startup mode: at most 2 scheduled runs waiting. A tick can therefore start 2 and queue 2.
- **A want is as old as its least recently run search** and then runs all of them; a never-run search (a new generated query) makes it due at once.
- **Health backoff**: 1 h after a failure, doubling per failure in a row, 24 h at most; blocked until a test succeeds. Only scheduled runs hold back; a manual run's success clears it.
- **Background lookups** have a 7-day cooldown per phrase; `request_catalog_lookup` ignores it.
- **Expired scratch searches go even if they were turned into wants** (archived); the want stays, only its undo can no longer bring the scratch search back.

### Not built yet
- Round-robin across users, the shared request budget and quotas (milestone 11).
- Async run ids for manual runs: operations still wait for the run to finish.

## Milestone 11: Server deployment, users and remote access (2026-12-20)

**State:** built and tested; waiting for the user's review (build plan §3). The acceptance steps need the user's VPS, domain and claude.ai account: running behind HTTPS, the live source tests from the server, a friend accepting an invite, and claude.ai connecting as a custom connector for each person.
Covered by:
- `tests/auth.test.ts`: local convenience and when it's refused (proxy headers, other peers, an outside host name, a second user), setting up sign-in, cookies and rate limits, every route needing sign-in when exposed (API, image proxy, `/mcp` with its 401 challenge), tokens (UI-only creation, used on `/api` and `/mcp`, named in activity, revoked at once), invites (need sign-in, once, expire), disabling (sessions, tokens gone at once), reset links, forwarded headers only from the proxy, `Secure` over https
- `tests/oauth.test.ts`: discovery (401, both metadata documents), registration rules, the whole code flow to real MCP calls, one-use codes, PKCE, unregistered redirects never followed, resource binding, Claude Code's loopback port, refresh rotation with `invalid_grant`, expiry, revocation, disconnecting from the Account page
- `tests/fairness.test.ts`: round-robin queue, request counting per person, budget exhaustion and reset, scheduled runs waiting, manual runs skipping and saying so, usage for the owner only, quotas, backups
- `tests/config.test.ts` (exposure), `tests/sources-http.test.ts` (the budget hook), the isolation table (every new operation, both directions, with tokens, grants and resets in the personal snapshot)

### What exists
- **`src/auth/`** (services layer): `accounts.ts` (argon2id passwords, sessions, `dsp_` tokens, invites, resets, disabling, `signInEnabled` = the owner has a password, `localModeAllowed`), `oauth.ts` (the authorization server), `http.ts` (callers for REST and MCP, the `/auth` and `/oauth` routes, `.well-known`, the MCP 401 challenge, trusted proxies, rate limits).
- **Repos**: `auth.ts`, `oauth.ts`, `usage.ts`. Migration 0001 gained `password_resets`, `oauth_clients`, `oauth_codes`, `oauth_grants`, `source_requests`.
- **Operations**: account (`get_account`, `list_tokens`, `revoke_token`, `list_connected_apps`, `revoke_connected_app`, in the `settings` tool) and admin (`list_users`, `set_user_status`, `create_password_reset`, `create_invite`, `list_invites`, `revoke_invite`, `get_usage`).
- **Config**: `server.trusted_proxies`, `server.public_url` (also `DEALSCOPE_TRUSTED_PROXIES`, `DEALSCOPE_PUBLIC_URL`), `[quotas]`, per-source `hourly_requests` / `daily_requests`. `exposure()` says why an instance is reachable from elsewhere; `assertSafeListenAddress` refuses to start exposed without sign-in, with the SSH-tunnel steps.
- **Request budget**: the sources' HTTP client calls `onRequest` before every request (retries included); `services/usage.ts` counts it per hour, per source and per person (`AsyncLocalStorage`: runs act for their search's user, operations for the caller, background work as 0) and throws `SourceBudgetExhausted` past the limit. Runs skip an exhausted source (`skipped`, no health change); the scheduler counts exhausted sources as unusable.
- **Fair queue**: each lane picks the user served longest ago.
- **Quotas**: `services/quotas.ts`, checked in the create, promote, unarchive and schedule paths (searches, wants, the default schedule).
- **Housekeeping** (`services/housekeeping.ts`), at startup and daily: `VACUUM INTO` backups (7 kept), expired sessions and OAuth codes, unused OAuth clients, request counts older than 35 days.
- **UI**: sign-in, invite and reset pages; the OAuth consent screen (`#/authorize`); the Account page; Admin's people, invites, usage and budgets, quotas.
- **`deploy/`**: `dealscope.service` (hardened systemd unit) and `Caddyfile.example`, with the first-start steps.

### Decisions (written into the design)
- **Sign-in is on once the owner has a password**, set on the Account page. Before that, local convenience applies; after, everyone signs in, on this computer too.
- **"Exposed" includes a trusted proxy, an outside host name and a public URL**, not just the listen address: a proxy on the same machine connects from loopback, so local mode would otherwise serve the internet as the owner. Local mode also needs a loopback peer and `Host` and no forwarding headers.
- **First start on a server**: no setup token or password in `.env`; start with the local defaults, set the password through an SSH tunnel, then expose. Keeps "never exposed without sign-in" literal.
- **OAuth follows claude.ai's connector docs** (checked December 2026): DCR public clients only (no client ID metadata documents), S256 PKCE, codes for 10 minutes, access tokens 1 h, refresh 30 days rotated with `invalid_grant`, loopback redirects on any port, resource-bound tokens, form-encoded token endpoint. The consent screen lives in the web UI (`/oauth/authorize` redirects to `#/authorize`) and approves with a JSON call, so the JSON-only rule holds for everything but the token and revocation endpoints.
- **Security steps are routes, not operations** (`/auth/*`, `/oauth/*`): signing in and out, invites, resets, passwords, creating tokens, consent. `REST_ONLY` stays empty.
- **Budget**: UTC hour and day; every request counts (retries, checks, details, tests, lookups); exhausted sources are skipped by every run and make scheduled runs wait. Defaults: Facebook 120/h 600/day, Craigslist 300/2000, OfferUp 120/600, eBay 500/4000. Tune after the VPS live tests (open question 4).
- **Quotas are instance-wide for members** (`[quotas]`), editable on the Admin page; no per-person overrides.
- **Secrets in links stay in the fragment** (`/#/invite/…`, `/#/reset/…`); the activity log never records them.
- **Users are disabled, never deleted**; the owner can't be disabled.

### Not built yet
- Per-person quota overrides; email; client ID metadata documents (CIMD) for OAuth.
- A live run from the VPS (acceptance, the user's).

## Milestone 12: Open-source readiness and docs (2026-12-20)

**State:** built, waiting for review. `bun run check` passes; `bun test` 659 pass, 6 skip, 0 fail. The linux-x64 release builds, its archive carries `THIRD-PARTY-NOTICES.txt`, and it passes the smoke test.

### What exists
- **README.md**, rewritten for people running Dealscope: download and first-start warnings (macOS now says "Open Anyway" in Privacy & Security, or `xattr`, since right-click Open no longer works for unsigned binaries), first run (home city, sources, eBay optional, the scheduler off by default), connecting Claude (Claude Code, claude.ai, the desktop app), running on a server (the five steps from `deploy/`, sessions, backups and restoring, logs), friends (invites, admin, quotas, the request budget, what's private and what's shared), each source's limits and where sold prices come from, eBay setup (production keys, the account-deletion exemption, what's kept, Marketplace Insights), configuration, development, license and disclaimer.
- **CONTRIBUTING.md**: inbound = outbound AGPL, dependency rules, the ground rules, layout and layers, tests (unit, live, the tool eval), adding a source (every touch point), how mining works and how to fix it with rules rather than products, recording and sanitizing fixtures, pull requests, private security reports.
- **`scripts/notices.ts`**: walks the production dependency tree; `THIRD-PARTY-NOTICES.txt` (Bun's runtime licensing, the Census data, each package's license text) goes into every release archive. `bun run notices` prints it. A repo test fails on any license outside the allowlist (all 115 packages are MIT, ISC or BSD today).
- **Commit check**: `scripts/check-repo.ts` now also scans content (eBay production App and Cert IDs, `dsp_`/`dsa_`/`dsr_` tokens, private keys, uncommented eBay keys in `.env` lines; placeholders starting `your-` pass). `.githooks/pre-commit` runs it on the staged content; `bun run hooks` sets `core.hooksPath` (per clone, opt-in).
- **Source link**: `sourceUrl()` points at `<repo>/tree/<commit>` for a clean build, the repository otherwise.

### Decisions
- **The Claude desktop app doesn't connect like Claude Code.** Its custom connectors are brokered from Anthropic's cloud (support article, checked 2026-12-20), so against a local install it needs a local bridge (`mcp-remote`, community, Node.js); on a server it's the same custom connector as claude.ai. Design §4, §4.1 and §4.2, the Account page text and comments corrected.
- **The pre-commit hook is opt-in** (`bun run hooks`), not installed by `bun install`: changing someone's git config silently is worse than one documented command. CI's `bun run check` runs the same check on every push.
- **Notices cover every installed production dependency**, not just what the bundler keeps: simpler, and over-inclusion is harmless.
- **Trademark (open question 10):** a web search found no registered "DealScope" mark, but the name is crowded: dealscope.io (sales AI), DealScope Inc. (real estate), a Canadian deals app, and a GitHub eBay deal scanner (Mr-neiN/dealscope). A USPTO search is still the user's.
- Design §14 and §15 updated: notices, the hook, the Source link, security reporting; the layout redrawn from the real tree.

### For the user
- Turn on GitHub's private vulnerability reporting (repository Settings → Security) so CONTRIBUTING's instructions work.
- Run `bun run hooks` in this clone if you want the pre-commit check.

## 1.1.0: set-password (2026-12-20)

**State:** built, waiting for review. `bun run check` passes; `bun test` 671 pass, 6 skip, 0 fail. Tried by hand in a pseudo-terminal (no echo, backspace, Ctrl-C) and started behind proxy settings (the public_url host answered, another got 421).

### What exists
- **`dealscope set-password [--username <name>]`** (`src/cli/set-password.ts`, `setOwnerPassword` in `auth/accounts.ts`): sets the owner's password from a terminal, with Dealscope running or not. It creates or migrates the database and writes `config.toml` if missing, like a first start. In a TTY: username (Enter keeps it), password twice, not echoed, three tries. Piped: the first line is the password. Signs out the owner's sessions and revokes their reset links; tokens and connected apps stay.
- **`allowedHosts()`**: `public_url`'s host name is trusted without listing it in `trusted_hosts`. The Admin page says so under the field.
- The "refusing to start" message points at `dealscope set-password`; the SSH-tunnel instructions are gone from the README, `config.example.toml`, `deploy/` and design §4.1, §4.2, §4.3.
- **`deploy/apache.conf.example`**, next to the Caddy one.

### Decisions
- **No current password asked.** Whoever can run the executable on the machine can read its database, so the command trusts no one new; that makes it the recovery path for a forgotten owner password too.
- **No browser setup link** (a one-time token printed at startup): it would put a setup page on the internet until used, and isn't easier than typing into the terminal you're already in.
- **Run it as the service user** (`sudo -u dealscope …`), so the database it creates isn't owned by root. Documented in the README and `dealscope.service`; the command doesn't try to detect it.

## 1.2.0: upgrade (2026-12-20)

**State:** built, waiting for review. `bun run check` passes; `bun test` 685 pass, 6 skip, 0 fail. Tried end to end against the real GitHub releases: a compiled executable claiming 1.0.0 upgraded itself to the published 1.1.0 (checksum, swap, reference files, `config.toml` untouched, logged), also while it was serving (kept answering as 1.0.0 until stopped).

### What exists
- **`dealscope upgrade [--check]`** (`src/cli/upgrade.ts`): GitHub's latest release for `repository` in package.json → the archive for `TARGET` → `SHA256SUMS` check → extract (`src/cli/archive.ts`: tar.gz with ustar prefix, GNU `L` long names and pax paths; zip stored or deflated; no external tools) → the new executable in `.dealscope-upgrade/` next to the old, run once with `--version` (must print the new version) → atomic rename over the old; reference files refreshed. Windows renames the running executable to `dealscope.old.exe`, removed at the next start or upgrade. Refuses under `bun run`, never downgrades.
- **`TARGET`** (`src/version.ts`): the build embeds its platform (`__DEALSCOPE_TARGET__`, the archive name's platform part).

### Decisions
- **Explicit command only.** Design §4.6 said "no auto-updater"; this keeps that: nothing checks in the background. User-Agent is `dealscope/<version>`.
- **Checksums, not signatures** (design §4.6): same trust as downloading from GitHub by hand; a CI-held signing key adds nothing against an account takeover, and an offline key means a manual step every release.
- **Writes next to the executable**, not in the home, when they differ (`--home` elsewhere): the rename must stay on one filesystem, and the executable's folder is the install.
- 1.1.0 → 1.2.0 is a manual upgrade (1.1.0 has no command); the release notes say so.

## 1.2.1: setup help (2026-12-20)

**State:** built, waiting for review. `bun run check` passes; `bun test` 687 pass, 6 skip, 0 fail. Tried against a running default-config instance with a proxied request for dealscope.x5788.net: page, JSON hint and log warning all name the domain.

### What exists
- **The host check explains a refusal** (`src/app.ts`, `hostHelp`): an HTML page for browsers (strict CSP, uncached, host name escaped), a `hint` in the 421 JSON, and a log warning once per host name, ten at most. The set-password step shows only while sign-in is off.
- **Duplicate TOML keys or tables** get a hint to edit the existing line (`buildConfig`).
- **Docs say to edit the existing `[server]` lines**, not paste a new `[server]` block (the README's earlier wording led to "Cannot redefine table"). `deploy/apache.conf.example` covers hosting panels' `ProxyPass /.well-known !`.

### Decisions
- Found by the user acting as a new user: the bare `{"error":"host not allowed"}` and a silent log gave no lead to set-password or `public_url`.
- The page is shown to anyone who reaches a misconfigured name; it says nothing the README doesn't.

## 1.3.0: any AI assistant (2026-12-20)

**State:** built, waiting for review. `bun run check` passes; `bun test` 691 pass, 6 skip, 0 fail. The Account section rendered in Firefox (dark) for the server and local cases.

### What exists
- **Connect an AI assistant** on the Account page (`src/ui/views/connect-assistant.ts`): first what any MCP client needs (the address to copy; OAuth with self-registration, or a token as `Authorization: Bearer`; a generic `mcpServers` file config), why apps that connect from their maker's servers can't reach this address when they can't (local, not https, not 443), the mcp-remote bridge on a local install, then Claude as a worked example: claude.ai's custom connector per Anthropic's help article (checked 2026-12-20: Customize → Connectors → + Add → Add custom connector; OAuth; "Automatic registration (DCR)", since Dealscope has no CIMD; Team/Enterprise owners add it first; Free allows one) and Claude Code. `copyBox` gives copy buttons; a new token shows the header, the token and the Claude Code command.
- **No Claude vocabulary in the product.** The UI says "your assistant" ("created by your assistant", "Assistant's scratch", "Your assistant: looks like a scam"); Activity shows the connected app's name (token name or OAuth client name), "Your assistant" when unknown. MCP descriptions and errors address the assistant as "you". Renamed: `reviewedByClaude` → `reviewedByAgent` (find_deals output), the listing view's `claude` → `agent`, CSS `.by-claude` → `.by-agent`. Design principle 16 records the rule; the design still says "Claude" in prose for the agent.
- Admin's People and Usage tables got the `table.compact` style they never had.

### Open
- Recipes for other clients (ChatGPT, Cursor, VS Code, Gemini CLI) only once someone has verified each; the generic config covers them meanwhile.
- claude.ai's labels change often; recheck the example when it does. Supporting client ID metadata documents (CIMD) would let people keep claude.ai's default.
- The owner's display name stays "Owner" when the password comes from `set-password` (the Account header reads "Owner (john5788)"); the Account page can't change it yet.

## Standing instructions from the user
- **No commits, pushes or tags from the agent.** The user handles all git.
