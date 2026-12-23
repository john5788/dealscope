# Contributing to Dealscope

Thanks for helping. This file covers what you need to change the code: the ground rules, how the code is laid out, running the tests, adding a source, improving the product catalog, and recording fixtures. The full design, including the reasons behind each rule, is in [docs/design/design.md](docs/design/design.md); section references like "design §6" point there.

## License of contributions

Dealscope is licensed under the [GNU AGPL v3.0 or later](LICENSE). **Contributions are accepted under the same license** (inbound = outbound): by opening a pull request, you agree your contribution is licensed under `AGPL-3.0-or-later`. Every source file starts with:

```ts
// SPDX-License-Identifier: AGPL-3.0-or-later
```

New runtime dependencies must use a permissive, AGPL-compatible license (MIT, ISC, BSD, Apache-2.0 and similar), and must be pure JavaScript: no native add-ons, so the single executable stays self-contained and every platform builds from one machine. `bun test` checks the licenses, and the release build puts their notices in `THIRD-PARTY-NOTICES.txt`.

## Ground rules

These aren't style preferences; a change that breaks one won't be merged.

- **Never get around a site's protections.** If a site answers 403, a challenge page or a login wall, the source throws `SourceBlocked` and Dealscope marks it blocked. No header spoofing to beat a 403, no CAPTCHA solving, no headless browsers, no proxy rotation, no logging in (design §2.6).
- **Never scrape eBay pages**, including sold listings. eBay is reached only through its official APIs, with production keys.
- **Never store eBay member data:** no seller names, IDs or feedback. eBay listings are cached at most 6 hours, and the catalog keeps product facts only, never eBay prices or counts (design §7.7).
- **No hand-written product lists.** No tables of product names, part numbers, sizes or editions in code. Improve the generic normalization and mining rules instead (below).
- **Never present an asking price or an estimate as a sold price.**
- **Every user-facing capability goes in the operation registry** (`src/ops/`), so the web UI and MCP stay in step. The parity test fails otherwise.
- **Every repository query on personal data takes a `user_id`.** The isolation test runs every operation as two users and fails if anything personal crosses over.
- **Nothing is written outside the home folder:** no `os.tmpdir()`, `~/.config` or `~/.cache`. A test checks this.
- **Nothing personal in the repo:** no real names, seller IDs, phone numbers, exact locations, tokens or keys. See [Fixtures](#recording-and-sanitizing-fixtures).

## Getting started

You need [Bun](https://bun.com) 1.4.5 or later (the exact version is pinned in `package.json`).

```sh
bun install
bun run hooks      # once per clone: the pre-commit check (below)
bun run dev        # the server with file watching, at http://127.0.0.1:8780
```

`bun run dev` uses a gitignored `dev-home/` folder in the repo as Dealscope's home. Put eBay keys in `dev-home/.env` if you have them. When a change to the database schema makes your dev database unusable, Dealscope refuses to start; delete `dev-home/data/dealscope.db*` and start fresh.

**The pre-commit hook** (`.githooks/pre-commit`, turned on by `bun run hooks`) runs `scripts/check-repo.ts --staged`. It refuses commits that include `.env` files, databases, runtime folders (`dev-home/`, `data/`, `logs/`) or build output, and any file that looks like it contains an eBay production key, a Dealscope token or a private key. `bun run check` runs the same check on every tracked file.

## How the code is organized

```
src/
  main.ts       the executable: home folder, config, migrations, starting the server
  cli/          commands of the executable (set-password, upgrade)
  domain/       pure logic, no I/O: normalization, classification, matching, ranking, estimates
  sources/      one file per marketplace, plus the shared HTTP client (pacing, retries, blocks)
  catalog/      mining the product catalog from eBay samples
  db/           SQLite connection, migrations, and repo/ (all SQL lives here)
  services/     the platform: runs, the queue and scheduler, searches, wants, comparables …
  auth/         sign-in, tokens, invites, OAuth for /mcp
  ops/          the operation registry: every capability, with its schema and permission
  api/  mcp/    the REST and MCP adapters, both generated from ops/
  ui/           the web UI (plain TypeScript, no framework), talking to /api only
tests/          mirrors src/; fixtures/ holds sanitized and synthetic responses
docs/design/    the design
deploy/         install script, systemd unit, Caddy and Apache configs
```

Dependencies point one way: `domain` ← `sources`, `db` ← `services`, `catalog`, `auth` ← `ops` ← `api`, `mcp`. The UI reaches the server only over HTTP. dependency-cruiser enforces this (`.dependency-cruiser.cjs`), and `bun run check` fails on a wrong import.

## Running the tests

```sh
bun test                 # everything; never touches the network
bun test tests/mining    # a subset, by path
bun run check            # Biome (lint and format), tsc, dependency-cruiser, the repo check
bun run format           # fix formatting
```

Tests write only inside the repo, each to its own temporary home under the gitignored `.test-tmp/`. CI runs `bun run check` and `bun test` on Linux and Windows for every push and pull request.

**Live tests** make one small real request to each site. They're never run in CI, and they're run by hand only when a source changes:

```sh
bun run test:live                                   # near Austin, TX by default
DEALSCOPE_LIVE_LOCATION="Portland, OR" bun run test:live
```

eBay's live tests run only when `DEALSCOPE_EBAY_CLIENT_ID` and `DEALSCOPE_EBAY_CLIENT_SECRET` are set, in the environment or in `dev-home/.env`. Don't paste live output into issues or fixtures without sanitizing it.

**The tool selection eval** (`bun run eval:tools`) sends Dealscope's MCP tools and instructions to Claude with the realistic requests in `tests/evals/tool-selection.yaml`, and checks which tool Claude picks first. Run it when you change a tool's name, description or the MCP instructions. It needs Claude API credentials (`ANTHROPIC_API_KEY`) and costs a little per run.

## Adding a source

A source is a plugin implementing the `Source` interface in [`src/sources/types.ts`](src/sources/types.ts): it fetches and parses **one page** at a time, and the run executor does paging, limits, timeouts and error isolation. Read design §6 first, and [`src/sources/offerup.ts`](src/sources/offerup.ts) as the smallest example.

1. **Write `src/sources/<name>.ts`** exporting a `Source`:
   - `capabilities`: `search` always; `paging`, `availability` (`check`) and `details` only if the site really allows them without a login.
   - `settings`: a Zod schema of this source's own options, with defaults and `.meta({ label })`. The Settings page and the MCP schemas are generated from it.
   - `configured(env)`: whether it can run (keys present and so on), with a reason when not.
   - `search(q, ctx)`: make requests **only through `ctx.http`**, the shared client that paces requests, retries server errors, counts the request budget and reports blocks. Return normalized `RawListing`s.
   - Throw `SourceBlocked` for a 403, challenge page or login wall; `SourceError` for anything else unexpected; `SourceNotConfigured` when it can't run as set up.
   - Locations are city-level only: keep a seller's city, never their coordinates or address. Convert the person's radius from miles to whatever the site takes.
2. **Register it:** add the name to `SourceName` in `types.ts` and to `SOURCES` in [`src/sources/registry.ts`](src/sources/registry.ts), and the display name in `src/ui/format.ts`.
3. **Instance settings:** add a `[sources.<name>]` section (`enabled`, its page limit, `hourly_requests`, `daily_requests`) to the schema and the patch schema in [`src/domain/instance-config.ts`](src/domain/instance-config.ts), to [`config.example.toml`](config.example.toml), and to the mapping in [`src/services/sources.ts`](src/services/sources.ts). Pick conservative defaults.
4. **Photos:** if the site serves images, add its image host to the allowlist in [`src/domain/images.ts`](src/domain/images.ts) (https only).
5. **Tests and fixtures:** synthetic or sanitized fixtures in `tests/fixtures/<name>/` with a README saying where their shape came from, a `tests/source-<name>.test.ts` covering every page shape (results, empty, blocked, the next page, gone and live item pages), and a case in [`tests/live/sources.live.test.ts`](tests/live/sources.live.test.ts).
6. **Document it:** a row in design §6.2 explaining the site's quirks (they explain code that would otherwise look odd), and a row in the README's sources table.

## How the product catalog works, and improving it

Dealscope works out which product a listing is using a catalog it **learns** from eBay's structured listings; nobody types product names into it (design §7.2). A catalog entry is one **specific product** you could buy by its part number (a Milwaukee 48-11-1865 battery, a Sony a7 IV body), grouped into a **line** (Milwaukee M18, Sony Alpha a7). When a search or want touches something the catalog doesn't know, Dealscope samples about 200 eBay listings through the Browse API, about 100 with item details, and mines them ([`src/catalog/mining.ts`](src/catalog/mining.ts)):

1. **Normalize text** ([`src/domain/normalize.ts`](src/domain/normalize.ts)): case, accents, units ("51 mm" → `51mm`, "6.0Ah" → `6ah`), generation markers ("Mark II" = "II" = "M2") and part numbers (`ILCE-7M4/B` → `ILCE7M4`).
2. **Leave accessories out** by eBay category and by phrasing ("Band for Garmin Fenix 8").
3. **Group listings into products** by shared part numbers, barcodes and eBay product ids; listings without details join by the part number in their title. Groups that differ only in colour merge.
4. **Learn each product's line** (from the Model field), **name** (eBay's product title, else the most common title) and **the names sellers use** that set it apart from its siblings. Nothing about prices is used or stored.

Classification ([`src/domain/classify.ts`](src/domain/classify.ts)) then matches every listing, from every site, against the catalog: exactly by part number or barcode, else by name within the line the title names, or "one of these" when the title fits several products.

**When the catalog gets something wrong,** fix the rule, not the product:

- Find the **general pattern** behind the mistake: a unit spelling, a generation marker, a kind of seller noise in the Model field, a code that isn't really a part number. If your fix names a specific product, it's a product list; find the rule underneath it instead.
- Reproduce it in the **synthetic samples** ([`tests/fixtures/catalog/samples.ts`](tests/fixtures/catalog/samples.ts)): invented listings that show the pattern, never real eBay data.
- Write the failing test first (`tests/normalize.test.ts`, `tests/mining.test.ts`, `tests/classify.test.ts`), then change the rule, and check the existing catalog acceptance tests still pass. Rules apply to every category, so a fix for watches mustn't break cameras or batteries.
- An opt-in check against real eBay data is in [`tests/live/catalog.live.test.ts`](tests/live/catalog.live.test.ts) (needs keys). Use it to confirm a fix; don't commit what it fetches.

The owner can still merge, split (by part number), rename, move to another line or reject products on the UI's Catalog page for the rare case no rule should decide.

## Recording and sanitizing fixtures

Tests never touch the network: each source is tested against saved pages in `tests/fixtures/<source>/`. **Real eBay responses are never committed** (eBay's license limits storing and redistributing its content); eBay fixtures and catalog samples are synthetic. For the other sites, prefer synthetic fixtures shaped like the live page. When you need a real capture:

1. Capture it outside the repo (a scratch folder), with a query and location that are nobody's home: a public city centre.
2. **Sanitize it.** Replace or remove:
   - real names, usernames, profile links and seller IDs
   - phone numbers, email addresses and street addresses
   - exact locations: coordinates, ZIP+4, neighbourhoods; keep the city at most
   - photo URLs (use invented ones on the same host), tracking parameters and signed tokens
   - cookies, session values and anything that looks like a key
   - listing descriptions that could identify a person; write your own text
3. **Shrink it** to what the parser needs: a few listings, the page structure intact (don't cut the parts the parser looks for, such as Craigslist's JSON-LD block).
4. Add or update the folder's `README.md`: what page it is, when its shape was seen live, and that its contents are invented or sanitized.
5. Search the diff for anything you missed before committing; the pre-commit hook catches keys and tokens, not names.

## Pull requests

- Keep them focused, with tests for the behaviour you changed. Tests first is the house style.
- `bun run check` and `bun test` must pass.
- If the change alters behaviour the design describes, update [docs/design/design.md](docs/design/design.md) in the same pull request, and say so.
- No new runtime dependency without a good reason; say why in the pull request.

## Reporting a security problem

Please don't open a public issue for a security problem (for example a way around sign-in, or one user reading another's data). Report it privately through the repository's **Security** tab (Report a vulnerability) on GitHub.
