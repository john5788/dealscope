# Dealscope build plan

For Claude Code. This is **how to build** Dealscope. **What** Dealscope is, and why, is in `docs/design/design.md`: read it before starting. Section references like "design §4.6" point there.

- **Old repo:** a Python prototype by another author (MIT licensed) at `/home/john5788/bin/shopping-deals-mcp-server`, branch `local-ui`. **Reference only:** read it to understand behavior, but never copy its code, tests or fixture data. It exists only until the user deletes it, so everything the build still needs from it goes into `docs/claude/reference-notes.md` first (§2, step 0).
- **Working notes** go in `docs/claude/`: progress, decisions made while coding, things the next session needs to know. Keep this file's progress list (§2) current.
- **Changing the design:** if building shows the design is wrong or incomplete, propose the change to the user, then update `docs/design/design.md`. Don't let code and design drift apart.

Status: milestones 1 to 11 built (11 committed; its acceptance on the VPS is the user's); milestone 12 (open-source readiness and docs) built and waiting for review. Details in `docs/claude/progress.md`.

## 1. Working rules

- Work in this repo (`~/Projects/dealscope`). Never change the old repo.
- Follow the milestones in order, and stop for review where §3 says.
- **Write new code from described behavior, tests first.** Learn from the old repo what each source sends and parses, describe it in `docs/claude/reference-notes.md`, write tests from that description, then write new TypeScript to pass them. **No copying and no line-by-line translation** of code, tests or fixtures. New fixtures come from sanitized live captures or synthetic data. Don't redesign the scraping behavior, though: the quirks in design §6.2 are there for a reason.
- **Keep the executable self-contained:** no native add-ons, no writes outside the home folder, and every platform buildable from Linux.
- **Every user-facing capability goes in the operation registry** so the UI and MCP stay in step. The parity test must pass.
- Never commit secrets or personal data: `.env`, tokens, eBay keys, coordinates, the database, cached images, unsanitized fixtures. Commit only when the user asks.
- Never add code that gets around site protections (design §2.6). If a source blocks us, mark it blocked and move on.
- Never present asking prices or estimates as sold prices.
- Never scrape eBay pages, including the sold listings. Sold data comes only from the sources in design §8.
- Never add hand-written product lists. Improve the generic normalization and mining instead.
- Never store eBay seller or member data, and refuse sandbox eBay keys.
- Every repository query on personal data takes a `user_id`. The isolation test must pass.

## 2. Progress

- [x] 0. Reference notes from the old repo (§4): reviewed 2026-12-12; the old repo is no longer needed
- [x] 1. Skeleton: done 2026-12-12 (CI green on Linux, Windows and macOS; release workflow run #1 smoke-tested all six executables)
- [x] 2. Sources: accepted 2026-12-12 (live results from all four sources, eBay included)
- [x] 3. Core: accepted 2026-12-14
- [x] 4. Catalog, classification and wants: accepted 2026-12-15
- [x] 5. Comparables, market knowledge, feedback and ranking: built 2026-12-15; acceptance test passes
- [x] 6. Availability and images: built 2026-12-17
- [x] 7. Operations and API: built 2026-12-18
- [x] 8. UI: built 2026-12-19, reviewed
- [x] 9. MCP and agent: built 2026-12-20, committed
- [x] 10. Scheduler: built 2026-12-20
- [x] 11. Server deployment, users and remote access: built 2026-12-20, committed; VPS acceptance pending
- [x] 12. Open-source readiness and docs: built 2026-12-20, waiting for review

## 3. Milestones

Each milestone ends with passing tests and a short demo.

1. **Skeleton.** Repo, `package.json`, `bunfig.toml`, Biome, strict TypeScript, dependency-cruiser rules, config, the home folder layout and the no-writes-outside test, migrations, CI, and **the release workflow producing all six executables, smoke-tested on Linux, Windows and macOS**, `dealscope` serving a placeholder page. The schema includes `users` and `user_id` columns from the first migration, with the owner created on first run.
2. **Sources.** Build the 4 sources on the new interface, from the reference notes, including details, eBay comps and eBay catalog samples (production keys only, no seller data), with fixtures, tests and live checks. *Accept when* `bun run test:live` gets real results from Facebook and Craigslist.
3. **Core.** Run executor, observations, derived states, change log. *Accept when* an integration test that runs a "garmin fenix" search twice against recorded fixtures shows correct new and missing results, and price changes show up when the fixtures change.
4. **Catalog, classification and wants.** Normalization, eBay catalog mining, price-cluster axes, classification, claims and disputes, condition signals, wants with constraints, query generation, match levels, scratch searches, owner merge and split. *Accept when* mining the synthetic Garmin and camera fixtures produces the expected models and axes (and an opt-in live run against eBay looks right), the four design-review cases classify correctly, and a "Fenix 8 51mm sapphire" want matches a listing found by another user's broad "garmin" search.
5. **Comparables, market knowledge, feedback and ranking.** Local sold (gone plus "Bought it"), reported sold, the calibrated estimated sale price, live eBay asking prices (6-hour cache), bounds, suggested offers, market observations and model notes in all four groups, feedback with reasons and friend warnings, outlier and scam-pattern flags, ranking with reasons. *Accept when* a pasted list of sold prices, recorded as observations, changes a want's comparable range and suggested offer, and the calibration factor updates.
6. **Availability and images.** Checks after each run, image proxy and cache, pre-warm, pruning.
7. **Operations and API.** The operation registry with per-operation permissions, the calling-user context, the REST adapter, activity logging and undo, user settings, and the isolation test.
8. **UI.** The parity checklist, then the new views (design §13).
9. **MCP and agent.** The MCP adapter from the registry with grouped tools (design §9.1), tool annotations, the parity test, the tool selection eval, `find_deals`, photos, feedback and claims from Claude, catalog lookups, suggestions and instructions. *Accept when* Claude Code connects, "did you find anything good for me?" works end to end, and "I want a Fenix 8 51mm sapphire under $600" creates a want that shows in the UI.
10. **Scheduler.** Per-search and per-want schedules, the queue, catch-up, source health backoff, scratch cleanup.
11. **Server deployment, users and remote access.** Configurable listen address, the start-up refusal without sign-in, web sign-in, invites, the account and admin pages, personal access tokens, per-user OAuth on `/mcp`, quotas, the fair queue and shared request budget, trusted proxy handling, backups, the example systemd unit and Caddy config. *Accept when* it runs on your VPS behind HTTPS, live source tests pass from there (or blocked sources are reported), a friend can accept an invite and see only their own data, and claude.ai connects as a custom connector and answers "did you find anything good for me?" for each of you.
12. **Open-source readiness and docs.** design §14.
13. **Specific products** (approved and built, December 2026): one catalog entry per specific product, identified by part numbers and barcodes, grouped into lines; wants target products or a line; comparables per product. Replaces models with variants. See [`docs/design/specific-products.md`](../design/specific-products.md). *Accept when* its §5 cases pass. Needs a fresh install.

Stop for the user's review after milestones 3, 4, 8, 9, 11 and 13.

## 4. Using the old repo as a reference

The old repo is **reference only**: no code, tests or fixture data are copied. Its value is in knowing how each marketplace actually behaves.

**Step 0, before the old repo is deleted:** write `docs/claude/reference-notes.md`, in prose and plain data descriptions, not code. Cover:

| Area | What to capture | Where to look |
|---|---|---|
| Facebook | The GraphQL search request: endpoint, `doc_id`, how the `lsd` token is obtained, required headers, payload variables (location, radius, cursor, `commerce_enable_shipping`), response fields used for title, price, image, location; paging; the item-page live/gone rule; the city-to-coordinates approach | `sources/facebook_marketplace.py`, its tests |
| Craigslist | Search URLs and site fan-out, RSS vs HTML parsing, where photos come from (JSON-LD `ld_searchpage_results`), the posting-page live/gone rule, headers needed | `sources/craigslist.py`, its tests |
| OfferUp | Where the listings live in the page (the embedded modular feed), the fields used, the location parameters | `sources/offerup.py`, its tests |
| eBay | Browse API auth (app token), search parameters, condition filter, shipping and total price, item-detail fields used for the catalog | `sources/ebay.py`, its tests |
| Search operators | The rules for `-word`, `+word` and `"phrase"`, with example inputs and expected results | `query_syntax.py`, its tests |
| Image cache | Allowlist, size cap, cache keys and pruning rules | `ui/images.py`, its tests |
| Scoring helpers | Price parsing rules, text normalization, title similarity approach, accessory terms (add "band" and "strap"), model-token mismatch rules, dedupe rules | `pricing.py` |
| Test scenarios | Each meaningful old test as a plain-language case: input, expected result | the `tests/` folder |
| UI behavior | The interactions worth keeping (see design §13's core features) | `ui/static/` |
| MCP instructions | The intent of the instructions text, summarized | `server.py` |

Once the notes exist and the user has reviewed them, the build never needs the old repo again.

**Don't carry over:**
- `get_ebay_sold_comps`: it labels active listings as "sold" data, which they aren't.
- `ebay_public.py` (eBay page scraping), the Cloudflare Worker (`worker/`), and the resale, inventory, vehicle and eBay seller tools.
- The old database: Dealscope starts empty.
- The old design flaws the new design fixes (design §1): two processes sharing one SQLite file, state overwritten in place (`last_price`, `prev_price`, availability flags), and scoring spread across modules.

## 5. Open questions (defaults in brackets)

1. Home location for your own install. [Set it on first run in Settings, using your own coordinates; never commit them. Move your eBay production keys into Dealscope's `.env` before deleting the old repo.]
2. Domain for your VPS install, and whether the VPS's IP address gets blocked by the marketplaces. [Find out in milestone 11 with the live source tests.]
3. Default schedule for new searches and wants. [Manual, with "every 6 h" suggested.]
4. Quotas and the shared request budget for friends. [20 saved searches, 10 wants, schedules no more often than every 2 h; per-source budgets tuned after the VPS live tests.]
5. Should classification claims and factual feedback be shared between users? [Yes: claims are shared with your own winning in your view; factual reasons show as capped warnings; personal reasons stay private.]
6. Email eBay about Insights access, AI use, the derived catalog and the design §9.5 price question? [Optional; worth one email.]
7. Estimate and ageing defaults: asking percentile, freshness weighting, observation half-life. [25th–40th percentile, weighted to listings under 30 days old, 60-day half-life; tune with real data.]
8. Mining thresholds: support for an established model, minimum value count, price-cluster sensitivity. [15 listings across 2 samples, at least 3 per value; tune on real samples.]
9. Apply for eBay Marketplace Insights access for real sold prices? [Optional. Approval for small developers is unlikely, and its data couldn't be passed to Claude anyway (design §8.1). Plan on local sales, reported sales and the estimated sale price.]
10. Trademark check before publishing. ["DealScope" is also the name of a Salesforce add-on. Do a USPTO search.]
