# Working notes

Decisions made while coding, and what the next session needs to know. The milestone checklist lives in `build-plan.md` §2.

## Milestone 1: Skeleton (2026-12-12)

**State:** done. Release workflow run #1 (manual, 2026-12-12) built all six executables and smoke-tested each on its own platform: linux-x64, linux-arm64 (`ubuntu-24.04-arm`), darwin-arm64, darwin-x64 (`macos-15-intel`), windows-x64, and musl (Alpine via docker). The runner labels work as written. A manual run publishes nothing; only a `v*` tag creates a GitHub release, which the user wants only at beta.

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

**State:** built and tested; waiting for the user's review (build plan §3 stops here). The acceptance test, `tests/run-garmin-fenix.test.ts`, runs a "garmin fenix" search twice through the real Craigslist and Facebook parsers against synthetic fixtures (`tests/fixtures/runs/`) and checks new, missing, seen, the price drop and rise, and the change log rows.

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

## Standing instructions from the user
- **No commits, pushes or tags from the agent.** The user handles all git.
