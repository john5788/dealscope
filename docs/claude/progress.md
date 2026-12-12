# Working notes

Decisions made while coding, and what the next session needs to know. The milestone checklist lives in `build-plan.md` §2.

## Milestone 1: Skeleton (2026-12-12)

**State:** code complete and passing locally (`bun run check`, `bun test`: 44 pass, 1 skipped live test). All six executables build from Linux, and the linux-x64 executable passes the smoke test. **Still open:** the release workflow's smoke runs on real Windows, macOS, linux-arm64 and musl machines. These need the repo pushed to GitHub, then a manual run of the "Release" workflow (it has `workflow_dispatch`), or a `v0.1.0` tag.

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

### Not yet verified
- Windows-specific behavior (path handling in the smoke test, process kill, file locks on cleanup) has only been reasoned about. The first CI run will tell.
- The `macos-15-intel` and `ubuntu-24.04-arm` runner labels; adjust if GitHub has renamed them.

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

## Standing instructions from the user
- **No commits, pushes or tags from the agent.** The user handles all git.
