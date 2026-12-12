# Dealscope build plan

For Claude Code. This is **how to build** Dealscope. **What** Dealscope is, and why, is in `docs/design/design.md`: read it before starting. Section references like "design §4.6" point there.

- **Old repo** (the Python prototype, the reference for translated code): `/home/john5788/bin/shopping-deals-mcp-server`, branch `local-ui`. Read-only.
- **Working notes** go in `docs/claude/`: progress, decisions made while coding, things the next session needs to know. Keep this file's progress list (§2) current.
- **Changing the design:** if building shows the design is wrong or incomplete, propose the change to the user, then update `docs/design/design.md`. Don't let code and design drift apart.

Status: not started. No code has been written yet.

## 1. Working rules

- Work in this repo (`~/Projects/dealscope`). **Treat the old repo as read-only**: read it and copy from it, but never change it.
- Follow the milestones in order, and stop for review where §3 says.
- **Translate faithfully, tests first,** for the sources, query syntax, image cache and scoring helpers. The old Python files are the reference: translate their test cases, reuse their fixture files, then write the TypeScript until the tests pass. Don't redesign the scraping logic; the quirks in design §6.2 are there for a reason.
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

- [ ] 1. Skeleton
- [ ] 2. Sources
- [ ] 3. Core
- [ ] 4. Catalog, classification and wants
- [ ] 5. Comparables, market knowledge, feedback and ranking
- [ ] 6. Availability and images
- [ ] 7. Operations and API
- [ ] 8. UI
- [ ] 9. MCP and agent
- [ ] 10. Scheduler
- [ ] 11. Server deployment, users and remote access
- [ ] 12. Open-source readiness and docs

## 3. Milestones

Each milestone ends with passing tests and a short demo.

1. **Skeleton.** Repo, `package.json`, `bunfig.toml`, Biome, strict TypeScript, dependency-cruiser rules, config, the home folder layout and the no-writes-outside test, migrations, CI, and **the release workflow producing all six executables, smoke-tested on Linux, Windows and macOS**, `dealscope` serving a placeholder page. The schema includes `users` and `user_id` columns from the first migration, with the owner created on first run.
2. **Sources.** Translate the 4 sources to the new interface, including details, eBay comps and eBay catalog samples (production keys only, no seller data), with fixtures, tests and live checks. *Accept when* `bun run test:live` gets real results from Facebook and Craigslist.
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

Stop for the user's review after milestones 3, 4, 8, 9 and 11.

## 4. Translating from the old repo

The old Python files are the **reference implementation**. Translate their logic and test cases to TypeScript; reuse their fixture files (saved HTML and JSON) as they are. The quirks each source must keep are in design §6.2.

| Source | Old file (Python reference) | Translate |
|---|---|---|
| Facebook | `sources/facebook_marketplace.py` | The GraphQL search: `doc_id`, `lsd` token fetch, mobile UA, payload builder, result parser, price, image and location helpers, city-to-coordinates lookup |
| Craigslist | `sources/craigslist.py` | RSS and HTML parsing, site fan-out, `_HEADERS`, the availability check |
| OfferUp | `sources/offerup.py` | Parsing the modular feed embedded in the HTML |
| eBay | `sources/ebay.py` | Browse API client (OAuth app token), condition filter, shipping and total price, query variants |

Also translate:
- `query_syntax.py`, the search operators, together with the cases in `tests/test_query_syntax.py`.
- `ui/images.py`, the image cache and proxy, together with the cases in `tests/test_ui_images.py`.
- From `pricing.py`: `parse_price`, `normalize_text`, `title_similarity`, `ACCESSORY_TERMS`, the accessory and model-token mismatch checks, `dedupe_listings`. Add "band" and "strap" to the accessory terms; the old repo scored a Fenix 3 band at 86.
- Source test cases (translated) and fixture files (reused) from `tests/test_sources.py`, `tests/test_facebook_marketplace.py`, `tests/test_offerup.py` and `tests/test_availability.py`.

- **Translated tests first:** for anything translated from the old repo, translate its test cases before the implementation, and treat them as the specification.
- **Web UI:** translate the behavior of the old repo's `ui/static/app.js`, `app.css` and `index.html` (design §13).
- **MCP instructions:** adapt the old repo's `INSTRUCTIONS` in `server.py` (design §10.3).

**Don't carry over:**
- `get_ebay_sold_comps`: it labels active listings as "sold" data, which they aren't.
- `ebay_public.py` (eBay page scraping), the Cloudflare Worker (`worker/`), and the resale, inventory, vehicle and eBay seller tools.
- The old database: Dealscope starts empty.
- The old design flaws the new design fixes (design §1): two processes sharing one SQLite file, state overwritten in place (`last_price`, `prev_price`, availability flags), and scoring spread across modules.

## 5. Open questions (defaults in brackets)

1. Home location for your own install. [Set it on first run in Settings. For your own copy, use the values from the old repo's `.env`; never commit them.]
2. Domain for your VPS install, and whether the VPS's IP address gets blocked by the marketplaces. [Find out in milestone 11 with the live source tests.]
3. Default schedule for new searches and wants. [Manual, with "every 6 h" suggested.]
4. Quotas and the shared request budget for friends. [20 saved searches, 10 wants, schedules no more often than every 2 h; per-source budgets tuned after the VPS live tests.]
5. Should classification claims and factual feedback be shared between users? [Yes: claims are shared with your own winning in your view; factual reasons show as capped warnings; personal reasons stay private.]
6. Email eBay about Insights access, AI use, the derived catalog and the design §9.5 price question? [Optional; worth one email.]
7. Estimate and ageing defaults: asking percentile, freshness weighting, observation half-life. [25th–40th percentile, weighted to listings under 30 days old, 60-day half-life; tune with real data.]
8. Mining thresholds: support for an established model, minimum value count, price-cluster sensitivity. [15 listings across 2 samples, at least 3 per value; tune on real samples.]
9. Apply for eBay Marketplace Insights access for real sold prices? [Optional. Approval for small developers is unlikely, and its data couldn't be passed to Claude anyway (design §8.1). Plan on local sales, reported sales and the estimated sale price.]
10. Trademark check before publishing. ["DealScope" is also the name of a Salesforce add-on. Do a USPTO search.]
