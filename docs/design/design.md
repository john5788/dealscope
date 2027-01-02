# Dealscope design

Dealscope collects search results from used marketplaces (Facebook Marketplace, Craigslist, OfferUp, eBay) and puts them in one place. It works out which product each listing is, using a product catalog it learns from eBay's structured listings, and compares prices against comparable sales. It ranks results using your own preferences and verdicts. It has a web UI for you and an MCP interface that lets an agent do everything the UI can, including starting a new product search for you.

It's a **self-hosted, open-source** tool for **one person or a small invite-only group**: you, plus a few friends you invite. It runs on your own computer, or on your own server (a VPS) where it listens on a port like any web app. Everyone has their own searches, wants, marks and agent access. Facts about listings and products are shared.

![Dealscope architecture](architecture.svg)

---

## 1. Design goals

- **One process owns the data.** No separate processes sharing a database file, and no restarting several pieces after a change.
- **Logic lives in one place.** Scoring, personal ranking and filtering are each defined once, in the domain layer.
- **Facts are recorded, not overwritten.** Price history, "new", "missing" and "gone" are calculated from what was observed, which avoids timestamp races and false "gone" labels.
- **It keeps watch on its own.** Searches and wants refresh on a schedule, not only when someone clicks or asks.
- **A focused agent interface.** A small set of shopping-specific MCP tools that can still do everything the UI can.
- **It understands products, not just queries,** so a target price can apply to "Fenix 8 51mm sapphire" as a whole, and "is this a good price" compares against comparable sales, not just whatever the search returned.

## 2. Principles

1. **The platform is the core.** The UI and MCP are thin adapters over the same service layer. Neither contains business logic.
2. **One process owns the data.** A single daemon owns the database, the scheduler, the API, the UI and the MCP endpoint.
3. **Facts are append-only; states are derived.** Record what was observed, and when. "New", "price dropped", "missing", "gone" and "matches your want" are queries over those facts, not stored flags.
4. **Self-hosted, small group, open source.** The same app runs on a laptop or a server: host and port are settings, and the default is 127.0.0.1. One **owner** plus a few **invited members**. No public sign-up, no telemetry. **Everything Dealscope writes stays inside its own home folder** (§4.4); nothing goes to `~/.config`, `~/.local`, `~/.cache`, `/tmp` or anywhere else. Nothing personal goes in the repo.
5. **Expect sources to break.** Scrapers fail, so isolate them, report each source's health, and degrade without crashing.
6. **Be a polite client.** Use low request rates and back off. If a site blocks us (403, Cloudflare challenge, login wall), mark the source as blocked. **Never try to get around blocks**: no header spoofing to beat a 403, no CAPTCHA solving, no headless-browser tricks against bot protection.
7. **Every ranking is explainable.** Each score comes with the reasons for it.
8. **It's a reader, not a notifier.** There are no push notifications. You and the agent ask what changed; the app doesn't announce it.
9. **MCP parity: the agent can do anything the UI can.** Every operation is defined once and exposed both as a REST endpoint (for the UI) and as an MCP tool (for the agent). A test fails if one side is missing an operation (§9).
10. **The agent's actions are visible and reversible.** Everything the agent changes is attributed to it, shown in an activity log, and can be undone. Agent judgments affect ranking only through visible reasons.
11. **Comparables are labeled honestly.** A local sale, a reported sale, an estimate from asking prices and a live asking price are different signals, and are always shown as such, with how many data points and how old they are. Dealscope never presents an asking price or an estimate as a sold price.
12. **Secure by default when exposed.** When it listens on anything other than loopback, sign-in is required and the app refuses to start without it configured (§4.2).
13. **Users never see each other's data.** Every personal row carries a `user_id`, and every operation runs as the calling user. One test loops over every operation to prove user A can't read or change user B's data.
14. **No hand-written product lists.** The product catalog is mined from data, mainly eBay's structured listings, and voted on (§7.2). Searches, wants and agents never create products directly.
15. **Never store eBay member data.** No seller usernames or IDs. This keeps eBay's account-deletion exemption accurate (§7.7).
16. **Any MCP client, no vendor lock-in.** The agent is whatever AI assistant the person connects: Claude, ChatGPT, an editor, a command-line agent; anything that supports remote MCP servers with OAuth or a bearer token. The product's own words are generic: the UI says "your assistant" (or the connected app's name where it's known, as in Activity), and MCP descriptions address the assistant as "you". This document often says "Claude", the assistant it was designed and tested with; read it as "the agent" unless it's about claude.ai or Claude Code specifically.

## 3. Scope

### Version 1
- **Sources:** Facebook Marketplace, Craigslist, OfferUp (search only), and eBay through the official Browse API (optional, but needs **production** keys; it powers the catalog and comparables).
- **Two ways to look for things** (§7):
  - **Searches**: broad queries like "garmin" that you browse, with results grouped by catalog product.
  - **Wants**: specific catalog products or a whole product line, like "Garmin Fenix 8 51mm AMOLED under $600" or "any Fenix 8". Dealscope generates the queries and classifies every listing in the shared pool as match, likely or mismatch.
  - **Scratch searches** let the agent explore without cluttering your list. They expire unless promoted.
- **Product catalog, mined from eBay** (§7.2): one entry per specific product, identified by its part numbers and barcodes, grouped into product lines, with the names sellers use; learned from eBay's structured listings with generic normalization, and owner merge, split, rename and move tools. No hand-written lists.
- **Classification and claims** (§7.3–7.4): every listing classified once for everyone; disagreements stored as claims, with your own claim winning in your view and conflicts marked disputed.
- **Feedback** (§7.5): 👍/👎 with personal or factual reasons, from you, friends and Claude, feeding ranking, condition signals, disputes and suggested preferences.
- **Condition signals** (§7.6): for parts, damaged, shutter count and so on, kept separate from product identity.
- **Market observations and product notes** (§7.9), reported by people, often through Claude from screenshots or plain statements:
  - price signals: sold, accepted offers, retail and sales, asking elsewhere, trade-in
  - supply, demand and timing
  - product knowledge: identification tips, known issues, value factors, scam patterns
  - personal seller notes
- **Estimated sale price** (§8): calibrated from the live market's asking prices (every marketplace, eBay's search adding to them when they're few) until enough real sales exist. Plus **suggested offers**, a **"Bought it" mark**, and manual sold entries.
- **Comparables** (§8): local sales (listings confirmed gone), reported sales, the estimated sale price, the live market's asking prices (eBay's added when they're few), and retail and trade-in bounds. eBay sold data (Marketplace Insights) sits behind a capability check, but is treated as unavailable.
- Searches and wants refresh on a schedule or on demand.
- **Per-user source settings** (§6.3): a home city and radius in miles, typed as a city name, never coordinates; each source on or off; per-source location, radius and options (Craigslist regions, Facebook local-only, eBay buying options and so on), with per-search and per-want overrides.
- Search operators: `-word`, `+word`, `"phrase"`.
- Listing history: its price history, which searches saw it and when, and availability checks.
- **Listing details** on demand: description, all photos, seller info, posted date.
- **Your marks:**
  - per-search hide
  - a global verdict: saved, passed, or too much with a target price
  - notes from you or the agent
  - a free-text preferences note
- **Agent features** (§10):
  - `find_deals`, the one-call routine behind "did you find anything good for me?"
  - Claude's take, recorded as feedback with reasons
  - evidence-backed classification claims
  - catalog lookups for unknown models
  - photos returned as images
  - preference suggestions you approve
  - an activity log with undo
- **Ranking:** deal score plus comparables, want match, feedback, condition signals and personal adjustments, with reasons.
- A change log of new listings, price drops, targets met, new want matches and listings gone, readable from any point onward.
- **Web UI** with searches, wants, product grouping, comparables, feedback, Claude's take and the activity log (§13).
- **MCP** with full parity with the UI (§9).
- Image proxy and cache.
- **Server deployment and remote access** (§4.2, §4.3):
  - configurable listen address
  - sign-in for the web UI
  - personal access tokens for assistants you configure (Claude Code, editors, CLIs) and scripts
  - OAuth on `/mcp`, so chat apps such as claude.ai on the web and phone can connect through your server's HTTPS address
- **Small users support** (§4.5):
  - owner and members, invite links
  - per-user data with shared listing facts
  - an owner admin page
  - quotas and a shared request budget so one server IP stays polite
- Open-source readiness: license, CONTRIBUTING, CI, no personal defaults (§14).

### Version 2 (planned for, not built)
- More catalog sources alongside eBay, such as Icecat for electronics, if eBay coverage proves thin for some categories.
- Saved filter presets in the UI.

### Out of scope
- Unattended agent review on a timer. Asking the agent is enough.
- Reselling tools: inventory tracking, profit calculators, vehicle flipping, eBay seller and listing tools.
- Amazon and SerpAPI (Google Shopping). They're new-goods sources and off-mission.
- Scraping eBay pages, including the public search and sold-listings pages. eBay returns 403, and the official APIs are the only eBay path.
- A command-line interface beyond the single launch command. A Docker image.
- Push notifications and email.
- Public sign-up, strangers, billing, and hosting it as a service. A few invited friends on your own server is in scope.
- Sharing between users: shared wants, shared lists, seeing each other's notes. Only facts about listings and products are shared, plus factual feedback shown as warnings.
- Hand-curated product dictionaries.

## 4. Architecture

```
            ┌──────────────────────────── dealscope (1 process) ────────────────────────────┐
            │                                                                                │
 sources ──▶│  Scheduler ─▶ RunExecutor ─▶ Observations ─▶ Attributes ─▶ WantMatches ─▶ Changes│
 (plugins)  │                    └─▶ AvailabilityChecker                                     │
            │                                                                                │
            │  Domain: derive · products/wants · comparables · ranking                       │
            │  Services: searches · wants · listings · comps · agent(find_deals) · activity …│
            │                                                                                │
            │  Operation registry ─▶ /api (REST, for the UI)   /mcp (MCP, for agents)        │
            │  Static web UI at /  (calls /api only)                                         │
            └────────────────────────────────────────────────────────────────────────────────┘
                               ▲                         ▲
                            browser          AI assistants (MCP clients): Claude, ChatGPT, editors, CLIs
```

- **Language and runtime:** **TypeScript** (strict mode) on **Bun**, decided December 2026. Bun runs TypeScript directly and provides the package manager, test runner, bundler, SQLite, HTTP server, password hashing and TOML parsing. Ship as **one executable per platform** (§4.6).
- **No native add-ons.** Use only pure-JavaScript dependencies and Bun built-ins. That keeps the single executable self-contained, means nothing gets unpacked to a temp folder at runtime (§4.4), and lets every platform be built from one machine.
- **Web:** **Hono** on `Bun.serve`: small, fast and typed, with middleware for the host check, auth and JSON-only writes.
- **Validation and types:** **Zod** schemas are the single source of truth. They validate REST input, generate the MCP tools' JSON Schemas, and give the web UI its types.
- **Operation registry** (the parity mechanism, §9): each operation is declared once with a name, description, input schema, output schema, REST method and path, permission and handler. The REST adapter and the MCP adapter are both built from it.
- **MCP:** the official TypeScript SDK (`@modelcontextprotocol/sdk`) in **streamable HTTP** mode, mounted at `/mcp` on the same server, using a fetch-style (web-standard) transport or adapter so it fits Hono.
  - Any MCP client that supports remote servers connects; Claude's apps are the tested examples. Claude Code connects with `claude mcp add --transport http dealscope <url>/mcp`, where the URL is `http://127.0.0.1:8780` locally or your server's HTTPS address. claude.ai on the web and phone connects from Anthropic's cloud, so it needs the server's public HTTPS address and OAuth (§4.2). **So does the Claude desktop app:** its custom connectors are brokered through the person's Claude account and connect from Anthropic's cloud too (checked December 2026), so they can't reach `127.0.0.1`. Against a local install, the desktop app needs a local bridge such as the community `mcp-remote` (Node.js) in its `claude_desktop_config.json`; the README shows it.
  - There's no separate MCP process and no shared-file database.
  - Stateless: each request gets a fresh server for its caller, so the tool list follows who is calling. A request carrying an `Origin` header must name a trusted host.
- **Database:** **`bun:sqlite`** (built in), WAL mode, behind a small repository layer, with no ORM.
  - One write connection in the main thread. Its calls are synchronous and fast at this scale.
  - Heavy jobs (catalog mining, reclassification) run in a **Bun Worker** with its own read-only connection, and send their writes back to the main writer.
  - Migrations are numbered SQL files embedded in the executable, with a `schema_version` table recording which have run.
  - After migrating, startup compares the database's schema with what the migrations build on an empty database, and refuses to start if they differ, listing each missing or different table, column and index.
- **HTTP client:** the built-in `fetch`, with a per-source wrapper for concurrency limits, delays, timeouts and backoff.
- **HTML parsing:** **cheerio**, plus regex for embedded JSON (JSON-LD, Next.js data).
- **Frontend:** TypeScript modules with **no framework**, bundled by Bun at build time and embedded in the executable.
  - Build DOM with a small `h()` helper; never use `innerHTML` with data.
  - Keep `safeUrl`, and the no-cache headers on the UI files.
  - The UI imports its types from the shared Zod schemas, through the registry: `OpInput<"name">` and `OpOutput<"name">`, type-only, so no server code reaches the bundle. The page names each operation's route in its boot data, so the client keeps no copy of them.
  - The page is served with a strict Content-Security-Policy: same-origin scripts, styles, images and calls only, no inline scripts or styles, no framing. Marketplace photos come through the image proxy.
  - The bundle is built by a Bun macro when the executable is compiled (and at start-up when running from source), so there's no separate build step.
- **Config files:** `Bun.TOML.parse` reads `config.toml`; a small pure-JS TOML library (for example `smol-toml`) writes it when the owner edits settings.
- **Passwords:** `Bun.password` (argon2id).
- **Configuration:** instance settings live in `config.toml` in the Dealscope home folder (§4.4), editable by the owner from the Admin page and through MCP (except secrets). Each user's own settings live in the database (§4.5).
  - An edit is checked against the schema before the file is written, and applies at once (sources, their limits, trusted hosts, ranking weights). The listen address and port need a restart, so they're changed in the file only. The file's comments aren't kept after an edit.
  - Environment variables (`DEALSCOPE_*`) override it.
  - Secrets come from the environment or the `.env` file in the home folder. They are never written to the config and never readable through the API or MCP.
- **Data:** in the home folder's `data/` directory (§4.4).
- **Listen address:** `host` and `port` settings (`DEALSCOPE_HOST`, `DEALSCOPE_PORT`). The defaults are `127.0.0.1` and `8780`. Set `0.0.0.0`, or a specific address, to listen on a server.
- **Install and launch:** download one executable for your platform, put it in its own folder, and run it: `./dealscope` (or `dealscope.exe`). That folder becomes the home folder (§4.4). There's no Docker image, and no other CLI: searches, source tests and settings all happen in the UI or through MCP.

### Module boundaries

Dependencies point one way. **dependency-cruiser** rules enforce this in CI and in the test suite.

```
domain/      models, query syntax, derived states, product attributes, matching, ranking   ← depends on nothing
sources/     marketplace plugins                                                           ← domain
db/          repositories, migrations                                                      ← domain
services/    runs, scheduler, searches, wants, listings, comps, agent, activity            ← domain + sources + db
ops/         the operation registry                                                        ← services
api/ mcp/    adapters built from ops/                                                      ← ops only
ui/          web UI; talks to /api only (types, type-only, from ops/)
```

Adapters never import each other, and never touch `db/` or `sources/` directly.

### 4.1 Two deployment modes

| | On your computer | On your server (VPS) |
|---|---|---|
| Listens on | `127.0.0.1:8780` | `0.0.0.0:8780` or a private address, behind a reverse proxy |
| HTTPS | not needed | the reverse proxy (Caddy, Apache or nginx) terminates TLS for your domain |
| Sign-in | optional while you're the only user | **required**, one account per person: the app refuses to start exposed without it (set your password first: `dealscope set-password` on the server) |
| Assistants you configure (Claude Code, editors, CLIs) | `http://127.0.0.1:8780/mcp` | `https://your-domain/mcp` with a personal access token |
| Apps that connect from their maker's servers (claude.ai web and phone, Claude Desktop, other chat apps) | can't reach it (desktop apps only through a local bridge) | `https://your-domain/mcp` as a custom connector, with OAuth |

The code is the same in both modes. Only settings differ.

### 4.2 Security

**Everywhere:**
- Check `Host` against a configured `trusted_hosts` list, plus the host name of `public_url` when there is one. This also protects against DNS rebinding on `/mcp`.
  - A refusal (421) says what to change, since whoever sets up a server meets it first, behind their reverse proxy: browsers get a page with the steps (set the password if sign-in is off; set `trusted_proxies` and `public_url`, editing the lines already in `config.toml`; restart), API clients a `hint` next to the error, and the log a warning, once per host name and for ten names at most, so scanners can't flood it. None of it reveals anything beyond what the README says.
- Every write takes a JSON body, so a plain form post can't trigger it. Return 415 otherwise.
- Secrets are never readable through the UI, REST or MCP.
- Image proxy:
  - requires sign-in like everything else, so it can't become an open proxy
  - only hosts on an allowlist
  - https only
  - no redirects
  - an 8 MB size cap, and a 10 s timeout
  - cached in `data/images/` under SHA-256 of host and path (ignoring the query string, because Facebook re-signs the same photo on every search); a failed fetch leaves nothing behind
  - the allowed hosts: `.fbcdn.net` (any subdomain), `images.craigslist.org`, `images.offerup.com`, `i.ebayimg.com`

**Sign-in is set up once the owner has a password.** The owner account is created on first run without one; setting it turns sign-in on for everyone, this computer included. Invites need it first, since local convenience ends with a second user. The owner sets it either way:
- on the Account page (with a username), from this computer;
- with `dealscope set-password` in a terminal on the machine, which asks for the username and the password (twice, not echoed), or takes the password as the first line of piped input. Dealscope may be running or not. Whoever can run the executable there can already read its database, so the command trusts no one new and doesn't ask for the current password: it is also how a forgotten owner password is replaced. It signs out the owner's sessions and revokes their reset links; tokens and connected apps stay.

**Exposed** means reachable from other machines: a non-loopback listen address, a trusted reverse proxy (a proxy on the same machine still connects from loopback), a non-loopback name in `trusted_hosts`, or a `public_url`. An exposed instance refuses to start until sign-in is set up; the message says how (`dealscope set-password`, then start again).

**When exposed, or once sign-in is set up:**
- **Web UI sign-in:** each person has a username (2 to 32 lowercase letters, digits, dots, dashes, underscores) and a password (at least 10 characters), stored as an argon2id hash (`Bun.password`). An unknown name and a wrong password get the same answer, in the same time.
  - Session cookie: `HttpOnly`, `SameSite=Strict`, and `Secure` whenever the request came over https (directly or, per the trusted proxy, to it). Sessions last 30 days from their last use. Changing your password signs out your other sessions; the Account page can also sign out everywhere else.
  - Rate-limited: 5 failed sign-ins per username and 10 per client address in 15 minutes; invite and reset links 20 tries an hour per address.
- **Personal access tokens** for assistants you configure (Claude Code, editors, CLIs) and scripts, sent as `Authorization: Bearer`.
  - Each user creates and revokes their own in their Account page. Tokens are created only in the UI, never through MCP (a token can't make another).
  - Shown once, stored as a SHA-256 hash; they start with `dsp_`, so they're easy to spot. They work on `/api` (actor `user`) and `/mcp` (actor `agent`).
  - Each token is named, so you can see which client did what in the activity log.
- **OAuth 2.1 on `/mcp`** for claude.ai custom connectors: authorization code with PKCE, and dynamic client registration as the MCP authorization spec describes.
  - Dealscope acts as its own small authorization server. The "authorize" step is the sign-in page plus a consent screen, so each friend's claude.ai connects as that friend.
  - Built to claude.ai's connector documentation (December 2026): `/mcp` answers a request without credentials with 401 and `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`; the protected resource metadata (RFC 9728) names `<public_url>/mcp` as the resource and Dealscope as the only authorization server; the authorization server metadata (RFC 8414) is at `/.well-known/oauth-authorization-server`.
  - Clients register themselves (RFC 7591, `/oauth/register`) as public clients, with https redirect URIs or loopback http ones (Claude Code), which match on any port. Client ID metadata documents aren't supported; claude.ai falls back to registration, and the Connect Claude steps say to pick "Automatic registration (DCR)" where claude.ai asks. Clients that never connect are deleted after a day.
  - Authorization code with S256 PKCE only; the code works once, for 10 minutes, and tokens are bound to the resource. The consent screen shows the app's name and where it returns to, with a warning when that's only this computer.
  - Access tokens last an hour; refresh tokens 30 days and rotate on every refresh (a stale one gets `invalid_grant`). The token and revocation endpoints take forms, as RFC 6749 says. Each grant is a "connected app" on the Account page, revocable at once; activity shows the app's name.
  - `public_url` in `config.toml` gives the address OAuth and invite links use; without it, it's taken from the request (Host, and the scheme the trusted proxy reports).
- **Reverse proxy:** trust `X-Forwarded-For` and `X-Forwarded-Proto` only from the addresses in `trusted_proxies`; the client's address is the last hop that isn't a proxy.
- **Local convenience:** with sign-in not set up and only the owner, a request from this computer acts as the owner: the instance isn't exposed, the connection comes from loopback with a loopback `Host`, and it carries no forwarding headers. Refused once a second user exists.
- **Disabling someone** ends their sessions and revokes their tokens, connected apps and reset links at once.

### 4.3 Running on a server

- **Install** by putting the release folder in place, for example `/opt/dealscope`, owned by the service user, set the owner's password with `dealscope set-password` as that user, and keep it running however the owner likes. The optional **systemd unit** runs it with `Restart=on-failure` and `--home /opt/dealscope`. Code, data, config and logs all stay in that one folder. There's no Docker image.
- `deploy/install.sh` is an optional convenience: it does all of that with the unit on a systemd Linux machine, run as root. It's POSIX `sh`, so a minimal Debian needs nothing extra:
  - **Where the release comes from:** in an extracted Linux release, it installs that release. On its own, it downloads the latest release for the machine (x86_64, x86_64 musl or arm64) and checks it against `SHA256SUMS`.
  - **First checks:** it runs the executable's `--version` first, so a wrong build or a VM CPU type without AVX2 fails with a clear message rather than a restart loop.
  - **What it sets up:** the `dealscope` system user, `/opt/dealscope`, `config.toml`, an empty `.env` (mode 600) and the unit. On a fresh install in a terminal, it asks how Dealscope should be reachable (only this machine, the default; one of the machine's IPv4 addresses, which listens on `0.0.0.0` and trusts that address, so 127.0.0.1 keeps working; or another address) unless `--listen`, `--proxy` or `--public-url` said, then asks for the owner's password.
  - **Settings:** `--public-url`, `--proxy` and `--listen` set those `[server]` lines. A specific `--listen` address is added to `trusted_hosts` too, so it opens Dealscope on the local network in one step.
  - **Starting:** it then starts Dealscope and checks `/health`, unless Dealscope would be reachable from elsewhere while the owner still has no password.
  - **Running it again** keeps the executable, `config.toml`, `.env` and `data/`, and refreshes the unit and the settings given. "Installed" means `/opt/dealscope/dealscope` exists. Upgrades stay with `dealscope upgrade`: when the release is newer than what's installed, the script warns and prints that command.
  - **The script and the unit aren't copied into `/opt/dealscope`:** the service user owns that folder, and must not be able to change what root runs.
- **Firewall:** expose only 443 (and 80 for certificate renewal). Dealscope's own port stays private behind the proxy.
- **Backups:** a daily SQLite online backup (`VACUUM INTO`, written under a temporary name and then renamed) of `dealscope.db` into `data/backups/dealscope-YYYY-MM-DD.db`, at startup and daily, keeping the last 7; the backups taken before migrations are kept separately. Cached images don't need backing up. The same daily housekeeping drops expired sessions and OAuth codes, and request counts older than 35 days.
- `deploy/dealscope.service` (a hardened systemd unit), `deploy/Caddyfile.example` and `deploy/apache.conf.example` are the examples, with the steps by hand in their comments.
- **Marketplaces may treat a server differently from a home connection.** A VPS has a datacenter IP address, and Facebook, OfferUp and Craigslist sometimes block or challenge datacenter ranges even at personal volume. Search location is unaffected, because coordinates are sent with each search.
  - Before relying on the server, run the live source tests from it.
  - If a source is blocked there, it shows as blocked in the Sources page. Per §2.6, Dealscope doesn't route around it with proxies.
  - The fallback is running Dealscope on a home machine, with the reverse proxy or a tunnel giving claude.ai access.

### 4.4 The home folder: nothing written anywhere else

Everything Dealscope reads or writes at runtime lives under one folder, the **Dealscope home**. For the release executable, that's the folder the executable is in (`dirname(process.execPath)`). In development (`bun run`), it's a gitignored `dev-home/` folder in the repo. `--home <path>` or `DEALSCOPE_HOME` overrides either.

```
dealscope/                  the home folder
  dealscope                 the executable (dealscope.exe on Windows)
  config.toml               instance settings (owner-editable)
  .env                      secrets (the eBay keys)
  data/
    dealscope.db            plus its -wal and -shm files
    images/                 image cache
    backups/                daily database backups
    tmp/                    any temporary files
  logs/                     rotated log files
```

- **Nothing outside it:** no `~/.config`, `~/.local`, `~/.cache`, `/tmp` or system directories. Temporary files go in `data/tmp/`, and code never calls `os.tmpdir()`. A test fails if any code path resolves a write location outside the home folder.
- **Tests write only inside the repo**: each test gets a temporary home folder under a gitignored `.test-tmp/`.
- **Build tools:** Bun's package cache is pointed inside the project in `bunfig.toml` (`[install.cache] dir = ".cache/bun"`), so a development checkout stays self-contained too.
- `.gitignore` covers `dev-home/`, `data/`, `logs/`, `.env`, `.test-tmp/`, `.cache/`, `node_modules/` and `dist/`.

### 4.5 Users: one owner, a few invited members

- **Roles:** `owner`, the first account, and `member`. The owner can do everything a member can, plus the admin operations.
- **Invites:** the owner creates an invite link, valid for 7 days and for one use, and sends it themselves; there's no email server. The friend opens it and picks a username and password. Invites need the owner's own password set first.
- **Owner admin:** list users, disable or re-enable them (never the owner), issue a password-reset link (one use, 24 hours; a new one replaces the old; using it signs that person out everywhere else), revoke invites, see usage per user (runs, requests, searches, wants), and set quotas. Users are disabled, never deleted.
- Links (invite, reset) carry their secret in the page's fragment (`/#/invite/…`), so it never reaches server or proxy logs; they're stored only as hashes.
- **What's personal (has a `user_id`):**
  - searches and wants, with their runs
  - hides, verdicts, targets, notes
  - preferences and suggestions
  - comparisons, feedback (personal reasons), activity
  - agent state, tokens, sessions, OAuth grants
  - user settings: home location and radius, per-source settings, default schedule
- **What's shared (facts about the world):**
  - listings and their details
  - price history and availability checks
  - the mined product catalog, classifications and claims, condition signals
  - comparables, source health, the image cache
- **Classification claims are shared**, and record who made them. If one friend's Claude shows a listing is 47mm, everyone's want matching benefits. Your own claim always wins in your view, and conflicting claims mark the attribute disputed (§7.4). Factual feedback appears to friends as capped warnings; personal reasons stay private (§7.5).
- **Settings in layers:**
  - **instance**, owner only, in `config.toml`: enabled sources, rate limits, source limits (such as pages per run and Craigslist regions per user), eBay keys, quotas, trusted hosts
  - **user**, in the database: home location and radius, per-source settings, default schedule
  - **per search or want**: overrides of the user's source settings (§6.3)
- **Quotas**, for members (the owner has none), in `config.toml`'s `[quotas]` and the Admin page:
  - at most 20 saved searches and 10 wants per member
  - schedules no more often than every 2 h (searches, wants, and the default schedule)
  - at most 10 active scratch searches
  - checked when something is created, promoted, brought back from the archive or rescheduled; a refusal is a 409 that says what to archive or delete
- **Everything comes from one server address**, so politeness is global, not per user (§12).
- **SQLite is still enough.** A handful of users is far below its limits.

### 4.6 Build and release

- **Development:** `bun install`, then `bun run dev` (the server with file watching, using `dev-home/`), `bun test`, `bun run check` (Biome lint and format, `tsc --noEmit`, dependency-cruiser).
- **Release build:** `bun build src/main.ts --compile --minify --sourcemap --target=<target> --outfile dist/dealscope-<target>`. The web UI bundle, SQL migrations, the default config template, the MCP instructions and the US places list (§6.3) are embedded in the executable.
- **Targets**, all built from one Linux machine:

| Target | File | Notes |
|---|---|---|
| `bun-linux-x64` | `dealscope` | your VPS, most Linux machines |
| `bun-linux-arm64` | `dealscope` | ARM servers, Raspberry Pi |
| `bun-linux-x64-musl` | `dealscope` | Alpine and other musl-based systems |
| `bun-windows-x64` | `dealscope.exe` | Windows 10 and 11 |

- **No macOS build.** Linux and Windows only; GitHub's macOS runners kept stalling CI and releases.

- **Packaging:** each release asset contains the executable, `README`, `LICENSE`, `THIRD-PARTY-NOTICES.txt` and `config.example.toml`, in a folder named `dealscope-<version>-<platform>`. Linux ships as `.tar.gz`, which keeps the executable bit, and also carries `install.sh` and `dealscope.service`; Windows ships as `.zip`. A `SHA256SUMS` file goes alongside.
- **GitHub Actions:**
  - on every push: `bun run check` and `bun test`
  - on a version tag: build all targets on an Ubuntu runner, then run a **smoke test on real Linux and Windows runners** (start it with a temporary home, check `GET /health`, stop it, and confirm nothing was written outside the home), then attach the archives to the GitHub release
- **Versioning:** semver tags. `dealscope --version` prints the version and the git commit.
- **Betas** (decided December 2026), for testing on a real server without a release each time:
  - Tagging a commit `3.2.0-beta.1`, `3.2.0-beta.2`, … builds and smoke-tests it like a release and publishes a GitHub **pre-release** with GitHub's generated list of changes. There's no version bump and no release notes; the build stamps the tag's version. A beta may be of `package.json`'s version or any later one, so `package.json` can stay at the last release until the next one. A release tag must be `package.json`'s version.
  - `dealscope upgrade` asks GitHub for the latest release, which leaves pre-releases out, so it never installs a beta. `dealscope upgrade --beta` takes the newest of the recent releases and betas: a beta comes after the release before it and before its own release (`3.1.4` < `3.2.0-beta.1` < `3.2.0-beta.2` < `3.2.0`), so a beta server moves on to the release once it's out.
  - Releases are for bigger steps: notes in `docs/releases/<version>.md`, `package.json` set to the version, the tag.
  - Betas follow the install rules for their version: one that needs a fresh install (§4, major versions) says so in the release that follows.
- **Unsigned for now.** The README explains the first-run warnings:
  - Windows SmartScreen: "More info", then "Run anyway"
  - Linux: `chmod +x` if the executable bit was lost
- **Updating:** replace the executable, by hand or with `dealscope upgrade`. The home folder's `data/`, config and `.env` stay. Migrations run automatically on start, after an automatic database backup.
  - **`dealscope upgrade`** runs only when asked; there's no auto-updater, and nothing checks for updates in the background. It asks GitHub for the latest release (with `--beta`, the newest release or beta) of the repository the build came from (`repository` in package.json), picks the archive for the build's own platform (the build embeds its target), and checks it against the release's `SHA256SUMS`. It reads `.tar.gz` and `.zip` itself, without `tar` or `unzip`.
  - The new executable is written to `.dealscope-upgrade/` next to the old one and run once with `--version`; only if it prints the expected version does it replace the old one, by an atomic rename. That works while Dealscope runs, which keeps the old version until it restarts. Windows can't replace a running executable, so the old one is renamed to `dealscope.old.exe` first and removed at the next start. The archive's reference files (README, LICENSE, notices, `config.example.toml`) are refreshed; nothing else in the folder is touched.
  - `--check` only reports. It never downgrades, since an older version can't open a database a newer one migrated.
  - **Checksums, not signatures:** the checksum shows the archive is the one the release lists, which is the same trust as downloading it from GitHub by hand. Signing would only add something with a key kept offline and used by hand for each release; a key in GitHub Actions is usable by whoever controls the account.

## 5. Data model

Everything below is the source of truth. Every derived state is defined in §5.2.

```sql
-- People
users(id INTEGER PK, username TEXT UNIQUE, display_name TEXT, password_hash TEXT,
      role TEXT,                                       -- owner | member
      status TEXT,                                     -- active | disabled
      created_at, last_login_at)
invites(id PK, token_hash TEXT, role TEXT, created_by FK, expires_at, used_by NULL FK, used_at NULL, revoked_at NULL)
sessions(id PK, user_id FK, token_hash TEXT, created_at, expires_at, last_seen_at)
api_tokens(id PK, user_id FK, name TEXT, token_hash TEXT, created_at, last_used_at, revoked_at NULL)
password_resets(id PK, token_hash TEXT, user_id FK, created_by FK, created_at, expires_at, used_at NULL, revoked_at NULL)
oauth_clients(id TEXT PK, name TEXT, redirect_uris_json TEXT, created_at, last_used_at)   -- registered clients (RFC 7591)
oauth_codes(code_hash PK, client_id FK, user_id FK, redirect_uri, code_challenge, scope, resource, expires_at, used_at NULL)
oauth_grants(id PK, user_id FK, client_id FK, scope, resource,     -- a connected app: its current tokens, rotated
             access_hash UNIQUE, access_expires_at, refresh_hash UNIQUE, refresh_expires_at,
             created_at, last_used_at, revoked_at NULL)
source_requests(hour TEXT, source TEXT, user_id INT, requests INT,  -- the request budget and usage; user 0 = background
                PRIMARY KEY(hour, source, user_id))
user_settings(user_id PK FK, home_json TEXT NULL,       -- resolved place (§6.3): label, city, state, zip, lat, lon
              radius_miles REAL NULL, default_schedule_minutes INT NULL, updated_at)
user_source_settings(user_id FK, source TEXT, enabled BOOLEAN,  -- per-source defaults (§6.3); no row = on if the owner enabled it
                     settings_json TEXT,              -- location/radius override and the source's own options
                     updated_at, PRIMARY KEY(user_id, source))

-- Sources and their health
source_health(source TEXT PK, status TEXT,          -- ok | degraded | blocked | disabled
              last_ok_at, last_error_at, last_error TEXT, consecutive_failures INT)
source_reference(source TEXT, key TEXT, value_json TEXT, fetched_at,   -- shared reference data, e.g. Craigslist's region list (§6.3)
                 PRIMARY KEY(source, key))

-- One row per marketplace listing, keyed by (source, source_listing_id)
listings(id INTEGER PK, source TEXT, source_listing_id TEXT, url TEXT,
         title TEXT, image_url TEXT, location TEXT, condition TEXT,
         seller TEXT NULL,                            -- never stored for eBay (§7.7)
         mpn TEXT NULL, category TEXT NULL,           -- from eBay item data where available
         price REAL NULL, shipping REAL NULL,         -- at the latest sighting: a copy of its newest price row
         last_run_id INT NULL,                        -- the newest run that saw it, any search (no FK: §5.2 "gone")
         first_seen_at, last_seen_at, raw_json TEXT,
         UNIQUE(source, source_listing_id))

-- Fact: a listing's price history, from whichever search saw it. A row when it's first seen and
-- each time its price or shipping changes; goes only with the listing (§5.1)
listing_prices(id PK, listing_id FK, run_id INT, price REAL NULL, shipping REAL NULL, seen_at)

-- Fetched on demand (agent or drawer); refreshed when stale
listing_details(listing_id PK FK, description TEXT, photos_json TEXT, seller_json TEXT NULL,  -- seller_json never for eBay
                posted_at, fetched_at)

-- Wants: specific products, or a whole product line, you're looking for
wants(id INTEGER PK, user_id FK, name TEXT,
      line_key TEXT NULL,                              -- a whole line ("any Fenix 8"), e.g. garmin|fenix 8
      text_filter TEXT NULL,                           -- e.g. +"pro 2" for a product the catalog doesn't know yet
      target_price REAL NULL, max_price REAL NULL, condition TEXT NULL,
      params_json TEXT,                                -- source-settings overrides for its generated searches (§6.3)
      status TEXT,                                    -- active | paused | found | archived
      schedule_minutes INT NULL, created_by TEXT,     -- user | agent
      created_at, updated_at,
      last_used_at,                                   -- you or your assistant used it (§5.3); scheduled runs don't count
      archived_at NULL, snapshot_json NULL)           -- archived after 90 days unused, with what it had found
want_products(want_id FK, model_id FK, PRIMARY KEY(want_id, model_id))  -- any of them will do; none and no
                                                       -- line = a temporary want on its text filter

-- A query that gets run
searches(id INTEGER PK, user_id FK, kind TEXT,                   -- saved | scratch | want
         want_id NULL FK,                             -- set when kind = want (generated query)
         name TEXT, query TEXT, params_json TEXT,     -- price range, source-settings overrides (§6.3)
         schedule_minutes INT NULL,                   -- NULL = manual only (wants schedule their own searches)
         expires_at NULL,                             -- scratch searches expire unless promoted
         created_by TEXT, created_at, archived_at NULL,
         last_used_at)                                -- you or your assistant used it (§5.3)

-- One execution of a search
runs(id INTEGER PK, search_id FK, seq INT,          -- seq = 1,2,3… per search (a counter, not time)
     trigger TEXT,                                   -- schedule | ui | agent
     started_at, finished_at, status TEXT,           -- running | ok | partial | failed
     source_results_json TEXT)                       -- per source: count, pages, error, effective settings used

-- A search's link to a listing it found: links only, no prices. Lapses after 30 days unseen (§5.3)
search_listings(search_id FK, listing_id FK,
                first_seq INT, last_seq INT,         -- the search's runs that first and last saw it
                last_run_id INT,
                distance_miles REAL NULL,            -- from the search's location to a local listing's place (§6.3)
                first_seen_at, last_seen_at, PRIMARY KEY(search_id, listing_id))

-- Fact: availability check result
availability_checks(id PK, listing_id FK, checked_at, result TEXT,   -- live | gone | unknown
                    method TEXT, detail TEXT,
                    after_run_id NULL)                -- newest run id when checked: orders checks against sightings (§5.2)

-- Product catalog (shared, mined; §7.2)
catalog_models(id PK, canonical_key TEXT UNIQUE,      -- one specific product: code:48111865 | epid:… | name:brand|words
               brand, line_key NULL, line_name NULL,   -- its line: milwaukee|m18, "Milwaukee M18"
               display_name,
               status TEXT,                            -- provisional | established | rejected
               merged_into NULL FK, first_seen_at, updated_at)   -- no eBay-derived counts or prices stored
catalog_aliases(model_id FK, alias TEXT, PRIMARY KEY(model_id, alias))   -- names sellers use
catalog_codes(code TEXT PK, model_id FK)              -- part numbers (48111865) and barcodes (G + digits); one product each
catalog_samples(id PK, query TEXT, fetched_at, items INT, details INT)   -- what was mined, and when
catalog_state(id = 1, version INT, updated_at)        -- bumped on every catalog change; older classifications get re-run

-- Classification and claims (shared, with per-user overrides; §7.3–7.4)
classifications(listing_id PK FK, model_id NULL FK, line_key TEXT NULL,
                confidence REAL, flags_json TEXT,      -- {flags: [provisional, ambiguous, accessory, wanted_ad],
                                                       --  candidates: "one of these" product ids, matched: the code or line}
                catalog_version INT, classified_at)
claims(id PK, listing_id FK, attr TEXT,                -- model: which product it is
       value TEXT, source TEXT,                        -- rules | agent | user | owner (a resolution)
       user_id NULL FK, evidence TEXT NULL, confidence REAL,
       withdrawn_at NULL, created_at)
condition_signals(listing_id FK, signal TEXT,          -- for_parts | damaged | bad_condition | shutter_count | battery | bundle | scam
                  value TEXT NULL, source TEXT, user_id NULL FK, confidence REAL, created_at)

-- Market knowledge (§7.9); shared unless marked private
market_observations(id PK, reported_by FK, kind TEXT,  -- sold | offer_accepted | retail | asking_elsewhere | trade_in | bound | velocity | supply | event | regional
                    model_id NULL FK, scope TEXT, listing_id NULL FK,   -- scope: product | line
                    price REAL NULL, price_low REAL NULL, price_high REAL NULL, count INT NULL,
                    -- price: a sale, retail, trade-in, or the accepted price of an offer
                    -- price_low / price_high: a bound; price_high is also the asking price behind an
                    --   accepted offer, and the ceiling of a "these go fast under $X" velocity report
                    condition TEXT NULL, period_start NULL, period_end NULL, expires_at NULL,
                    source_label TEXT, evidence TEXT, confidence REAL,
                    visibility TEXT,                   -- shared | private
                    created_at, retired_at NULL)
model_notes(id PK, reported_by FK, model_id FK, scope TEXT, kind TEXT,  -- identify | issue | value_factor | scam_pattern
            body TEXT, structured_json TEXT NULL,      -- e.g. {"question":"Any bubbling under the screen?"}
            source_label TEXT, evidence TEXT, confidence REAL, visibility TEXT, created_at, retired_at NULL)

-- Comparable cache (eBay asking: max 6 h, never history) and the calibration factor
comps_cache(model_id FK, condition TEXT, source TEXT,
            summary_json TEXT,                         -- median, range, count; no per-listing eBay rows kept
            fetched_at, expires_at, PRIMARY KEY(model_id, condition, source))
calibration(category TEXT, condition TEXT, factor REAL, points INT, updated_at, PRIMARY KEY(category, condition))

-- Personal marks (per user)
search_hides(search_id FK, listing_id FK, hidden_at, by TEXT, PRIMARY KEY(search_id, listing_id))  -- user via search
search_wrong_products(search_id FK, listing_id FK, marked_at, by TEXT, PRIMARY KEY(search_id, listing_id))  -- "wrong product for this search" (§7.5)
listing_marks(user_id FK, listing_id FK, verdict TEXT NULL,       -- saved | passed | bought | NULL
              target_price REAL NULL, price_at_too_much REAL NULL, too_much_at NULL,
              updated_by TEXT, updated_at, PRIMARY KEY(user_id, listing_id))
notes(id PK, user_id FK, listing_id FK, author TEXT, topic TEXT,  -- topic: general | seller (seller notes are always private)
      body TEXT, created_at)   -- author: user | agent
preferences(user_id PK FK, body TEXT, updated_at, updated_by TEXT)
preference_suggestions(id PK, user_id FK, body TEXT, rationale TEXT, status TEXT,  -- pending | accepted | dismissed
                       rule_json TEXT NULL,       -- the explicit ranking rule it proposes, applied only once accepted
                       created_at, resolved_at)
comparisons(id PK, user_id FK, name, created_at) + comparison_items(comparison_id, listing_id, note)

-- Feedback: thumbs up/down with reasons, from people and Claude (§7.5)
feedback(user_id FK, listing_id FK, author TEXT,          -- user | agent (Claude acting for this user)
         vote INT NULL,                                   -- +1 | -1 | NULL (reasons only)
         reasons_json TEXT,                               -- personal: too_expensive | not_my_spec | too_far | not_interested
                                                          -- factual: damaged | for_parts | bad_condition | scam | sold
         note TEXT NULL, price_at_feedback REAL, created_at, updated_at,
         PRIMARY KEY(user_id, listing_id, author))

-- Agent (per user)
agent_state(user_id FK, key TEXT, value TEXT, updated_at, PRIMARY KEY(user_id, key))          -- e.g. agent_cursor for whats_changed

-- Activity log: every write by the agent (and the user), with what's needed to undo it
activity(id PK, user_id FK, actor TEXT,                  -- user | agent
         via TEXT NULL,                                   -- session, or the token / OAuth client name
         op TEXT, target TEXT, before_json TEXT, after_json TEXT,
         undone_at NULL, created_at)

-- Change log, written at the end of each run and each check batch
changes(id INTEGER PK AUTOINCREMENT,      -- id doubles as the "since" cursor
        user_id FK, search_id NULL, want_id NULL, listing_id FK,
        kind TEXT,                         -- new | price_drop | price_rise | target_met | want_match | gone | back
        old_value REAL NULL, new_value REAL NULL, run_id NULL, created_at)
```

### 5.1 Notes on the model
- **The listing owns its prices.** Each sighting by a run updates the listing's current price, shipping and `last_run_id`, and adds a `listing_prices` row only when the listing is new or its price or shipping changed. A search holds nothing but links (`search_listings`), so deleting a search, or a scratch search expiring, never takes a price another search shows. Price rows are ordered by id and carry the run that saw them; run ids only ever increase, never time.
- Store marks per user and per listing, except hiding, which is per search.
- Prices are shared facts. A listing's **current price** is the newest from anyone's search, so friends keep each other's prices fresh. "New in a search" still only looks at that search's own runs (its link's `first_seq`).
- Repositories take the user explicitly. No query on a personal table may run without a `user_id` filter; a repository-layer guard enforces it.
- A want owns its generated searches (`kind = want`). Its matches come from **the whole shared listing pool**: every listing that is, or could be, one of its products (or for a line want, is in its line), whoever's search found it. "New for you" is tracked per user.
- Factual feedback reasons also write `claims` or `condition_signals` rows, so there's one source of truth for each kind of fact.
- When a search is deleted, delete its runs, links, hides and changes. Its listings keep their prices; the daily cleanup (§5.3) removes the ones nothing needs.
- **Who hears about a change.** "New" is per search: it goes to the search's owner only. Price changes, gone and back are facts about the listing, so they go to **everyone following it**: users with an unarchived search linked to it (the row names their search that saw it most recently), and users with a mark on it other than "passed". A user who wasn't following a listing before this run gets only its "new" row, not a price change they never saw the other side of. Target met goes to each user whose target the price just crossed, once per crossing.
- `activity` stores enough of the before state to undo each write. Undo writes a new activity row; it never deletes history.
  - One row per write, naming its target (`mark:12`, `search:3`, `feedback:12:agent` …).
  - Undo is refused while a later write to the same target still stands: undo that one first, so nothing newer is silently lost.
  - A few writes can't be undone and say so: deleting a search or a want, splitting or deleting a product, runs, catalog lookups, and undo itself. Deleting is final, which is why Claude may only archive or pause unless you asked (§10.4).
- **Ids are never reused** (`AUTOINCREMENT`): after deleting the newest search, want or product, the next one gets a new id, so activity rows like `want:1` keep meaning what they did.

### 5.2 Derived states

Each state should be one SQL query, view or pure function, with tests.

| State | Definition |
|---|---|
| **latest run** of a search | the run with the highest `seq` and status `ok` or `partial` |
| **new** in a search | its link's first sighting (`first_seq`) is the latest run |
| **seen** | its link's last sighting (`last_seq`) is the latest run |
| **missing** | seen in an earlier run of this search, not in the latest one, its source completed in the latest run, and not confirmed gone |
| **unchecked** | seen earlier, not in the latest run, because its source didn't complete there (an error, a block, turned off or not set up). Absence proves nothing, so it isn't missing. |
| **still up** | missing, and the newest conclusive check is `live` and was made after this search last saw it: the page is still there, it just wasn't in the latest results |
| **gone** | the newest conclusive check (`live` or `gone`) is `gone`, and no run has seen the listing since: its `last_run_id` is at most the check's `after_run_id` (the newest run id ever handed out when it was checked, from SQLite's counter, so deleting runs never moves it back). An `unknown` result changes nothing either way. **Or its own end has passed** (`hasEnded`: an auction's, as eBay gave it), which needs no check; a sighting with a new end makes it live again |
| **current price** | the listing's price at its newest sighting, across all searches |
| **dropped this run** | the latest run recorded a price below the one before it, by at least $1 and 1% |
| **price drop overall** | the current price is below the first price in its history, by at least $1 and 1% (sellers' tools move prices by a cent; `priceChange` is the one rule for drops and rises, in the change log and the ranking too) |
| **target met** | a `target_price` (on the listing, or on a want it matches) is set, and the current price is at or below it |
| **your value** of an attribute | your own claim if you made one, else the shared value |
| **shared value** of an attribute | people's claims, else evidence-backed agent claims, else the rules. If claims at the top level disagree: **disputed**, treated as unknown. |
| **want match level** | **match**: one of the want's products (or in its line), no accessory or for-parts signal, nothing in doubt. **likely**: one of the products it could be is wanted, or the product is unknown but the title names one of the want's lines, or it's disputed or provisional. **mismatch**: another product, another line or none, or an accessory. (§7.3) |
| **comparable range** | from the strongest source with at least 5 eligible points (§8.1), for the product itself, or its whole line, clearly labeled, if it's thin: typical price (the median of real sales, or the estimate itself), range, count, age, source, line used, confidence |
| **estimated sale price** | §8.2, with range and confidence |
| **suggested offer** | §8.3 |
| **friend warnings** | count of other users' factual feedback reasons on a listing, by reason |

Pitfalls to avoid:
- **Use run `seq` counters, never timestamps,** for "new" and "latest". Two runs in the same second make timestamps unreliable.
- **Missing does not mean gone.** A listing is gone only when its page confirms it, through a source availability check, or its own end has passed. Facebook returns a different set of about 15 results per page on each request, so absence proves nothing.
- A `live` check result on a missing listing should keep it out of the gone state. It stays missing, with "still up" shown in the UI.
- **A failed check is `unknown`, never `gone`.** A check that throws or times out is recorded as `unknown`.
- **A source that failed in a run says nothing about its listings.** The run records which sources completed every page (`complete` in `source_results_json`), and only those sources' absent listings count as missing.

### 5.3 Keeping the database small

Listings come and go by the thousand, so nothing is kept for ever just in case. Once a day, with the scheduler's maintenance (whether or not scheduled runs are on), in this order:

1. **Unused searches and wants are archived.** A saved search or a want nobody used for 90 days. *Used* means you or your assistant: opening its results or matches (`get_results`, `get_want_matches`), editing it, hiding or marking listings in it, running it yourself (including `find_deals`' refresh), and your assistant reading its changes (`whats_changed`) or deals (`find_deals` reads every active want and saved search). Scheduled runs never count. An archived search stops running and its links go. An archived want saves a snapshot (matches and likely matches still up, the best and middle price of its matches) and its searches are deleted; it stops counting as active, so its listings lapse like any others. Both stay listed under Archived. Restoring a search runs it; restoring a want regenerates its queries from today's catalog and rules (merged products followed, deleted ones dropped and reported) and runs them. Anything queued or running is left for the next day.
2. **Links lapse.** A search's link not seen for 30 days goes, and so do runs older than that (each search keeps its newest finished run, which its states are judged against). Thirty days keeps recent history for price analysis and for the offer gap (§8.3), which reads gone local listings' price drops.
3. **Listings nothing needs are deleted,** with their price history, details, classification, claims, marks, notes and feedback: no search links to it, and it wasn't seen in the last 30 days while an active want had matched it, someone saved it, or it was in a comparison. Market notes about it stay without it (`listing_id` becomes NULL).

Scratch searches keep their own 7-day expiry. Installs are disposable between major versions, so there are no migrations to keep.

## 6. Sources

### 6.1 Interface

```ts
interface Source {
  name: "facebook" | "craigslist" | "offerup" | "ebay";
  displayName: string;
  capabilities: Set<"search" | "paging" | "availability" | "details" | "images" | "comps_asking" | "catalog">;

  settings: z.ZodType<SourceSettings>;   // this source's options, with defaults and labels (§6.3)

  configured(cfg: InstanceConfig): { ok: boolean; reason?: string };
  ready?(q: { location, settings }): { ok: boolean; reason?: string }; // your part: a location, a region
  search(q: SourceQuery): Promise<SourcePage>;                        // one page
  check?(listing: ListingRef): Promise<Availability>;                 // "live" | "gone" | "unknown"
  details?(listing: ListingRef): Promise<ListingDetails | null>;
  comps?(q: CompsQuery): Promise<Comp[]>;                             // eBay only
  catalogSample?(query: string, n: number): Promise<CatalogItem[]>;  // eBay only: item specifics, MPN, category
}

type SourceQuery = {
  text: string;               // positive terms only (operators already removed)
  priceMin?: number;
  priceMax?: number;
  location: Location;         // resolved place plus radiusMiles; the source converts units (§6.3)
  settings: SourceSettings;   // effective options for this source: owner limits, user defaults, overrides
  cursor?: string;            // for paging
  limit: number;
};

type SourcePage = {
  listings: RawListing[];     // normalized: sourceListingId, url, title, price, image, …
  nextCursor?: string;
};
```

- The run executor handles paging, limits, timeouts and error isolation, so sources stay simple.
- A source throws `SourceBlocked` (403, challenge or login wall) or `SourceError`. The executor records these in `source_health` and carries on with the other sources. The run's status becomes `partial`.
- Rate limits: one concurrent request per source, at least 1–2 s between pages, and exponential backoff on errors. After 3 blocked runs in a row, set the source to `blocked` and stop scheduling it until a manual source test succeeds (the Sources page's "test now").
- **Health backoff:** a failing (`degraded`) source is paused for 1 h after its last error, doubling with each failure in a row, up to 24 h; a `blocked` one is paused until a test succeeds. Every run skips a paused source, scheduled or asked for (UI, Claude), so a site that's limiting us isn't hit again before it's had time. The run reports it as `skipped`, which, like a source that's off, doesn't make the run partial and doesn't touch health. A source test always tries it, and any success clears the record. The Sources page says until when a source is paused. When no source is usable at all, the scheduler queues nothing.
- **Each user's home location** and radius live in their user settings (§6.3). There are no built-in defaults for anyone's location. Each source maps the location to its own format: coordinates for Facebook, a location cookie for OfferUp, regions and a ZIP for Craigslist, a ZIP for eBay shipping.
- **A source that can't search for you yet says so.** `configured` covers the instance's part (keys, Facebook's `doc_id`); `ready` covers yours (a location for Facebook and OfferUp, a region for Craigslist). `list_sources` reports both as `configured`, the assistant's context reports `not_configured` with the reason (and for a degraded or blocked source, why and until when runs skip it, without the error text, since health is the instance's), and a run marks the source `not_configured` without trying it. Like a source that's off, that doesn't make the run partial.

### 6.2 Source notes

Hard-won details about each marketplace. They explain code that might otherwise look odd.

| Source | Notes |
|---|---|
| Facebook | **Page with the cursor** in `variables.cursor`, up to about 4 pages; a single page gives about 15 results that change from request to request. Set `commerce_enable_shipping: false` to get local results only. The item page `/marketplace/item/{id}/` serves both the availability check (an `og:title` means live, a bare "Facebook" title means gone) and **basic details**: logged out, it gives only the title, a generated summary with price and city, the category and the main photo. The seller's description and other photos need a login, which Dealscope doesn't do (§2.6); details fetched from it say so (`note`), so an empty description isn't mistaken for none. **Image URLs expire after about 5 days**, so cache them early. The `doc_id` changes now and then; keep it in config. |
| Craigslist | Search is per region at `www.craigslist.org/search/area/<region>?cat=…&query=…` (the old `<region>.craigslist.org/search/sss` URLs redirect there); one page per region. **Photos come only from the JSON-LD block `ld_searchpage_results`**, matched by title; the cards carry none. Don't truncate the page before parsing. Availability: 404/410 or "deleted", "expired" or "flagged" text means gone; `id="postingbody"` means live. The posting page gives details: the `ld_posting_data` JSON-LD (description, all photos, city and state) and the attribute block (condition, make, model, size). Keep the seller's city and state only, never their coordinates. The cards name the town alone; the JSON-LD gives its state, but leaves out free postings and some others. Those are placed by name near the middle of the page's other postings, within 150 miles ("IRVINE" is "Irvine, CA"), or left as written. |
| OfferUp | Item pages sit behind Cloudflare: **no availability check and no details**, so return `unknown` or `None` and don't try to get around it. Search results are one page of up to 50, embedded twice in `__NEXT_DATA__` (de-duplicate by id); location goes in the `ou.location` cookie. |
| eBay | **Production keys only**: refuse sandbox keys with a clear message (sandbox keys return almost no listings, so a source using them would fail silently). Item details (`fieldgroups=PRODUCT`) give item specifics, MPN and category for the catalog. **Never store seller data.** Don't port `ebay_public.py`. Also provides comps (§8) and catalog samples (§7.2). |

### 6.3 Locations and per-source settings

**Location.** Users type a US city or ZIP (with autocomplete), never coordinates.
- Dealscope resolves it **offline** from a US places list built from the US Census Bureau Gazetteer files (public domain): place names with state and coordinates, plus ZIP areas (ZCTAs) with coordinates. A city gets the ZIP area nearest its centre. The list is embedded in the executable; no outside geocoding service is called.
- **ZIP mailing names** (GeoNames US postal codes, CC BY 4.0, credited in the notices) place listings in neighbourhoods inside a bigger city, which the Census doesn't list: "Tujunga, CA" and "Northridge, CA" are in Los Angeles. Only names that aren't a Census place in their state are kept, each at its Census ZIP area's centre with its land area; a PO-box ZIP's GeoNames position is used only when no ZIP area has the name. They're for placing listings only: your home is chosen from Census places. Built by `scripts/build-places.ts` into the embedded data.
- The resolved place is stored: label, city, state, ZIP, latitude, longitude.
- **Radius is in miles everywhere.** Each source converts to its site's unit (Facebook takes km). If a site only accepts fixed radius steps, that source's radius setting offers those steps instead of a free number.
- **Local sites' results stay within the radius.** Facebook pads results with listings farther away. For local sites (Facebook, OfferUp, and Craigslist with "within my radius" on), a listing whose "City, ST" (or "City, State") is beyond the radius is dropped, and counted in the run's `outsideRadius`. A place counts as beyond when even its nearest edge is: its distance from the search's centre, less the radius of a circle of its land area (from the embedded places list), is more than the radius. A place the list can't find ("Irvine area", "Silver Lake, CA") is kept, never dropped. Each run also drops the search's earlier links to that site's listings whose place is now beyond the radius, so a narrower radius takes effect at once. The radius is sent to Facebook, in km; the padding comes anyway (half or more of a run's listings in January 2027). Its pages aren't sorted by distance: in three searches of 4 pages the first had the fewest listings within the radius (4 to 6) and the fourth still had 5 to 10, so a run asks for all its pages however many of one are beyond it. Each run logs how many of each page were. A want applies its own radius to its matches the same way: a listing a wider search found farther away isn't among them. Craigslist's cards name the town alone, so its places ("Irvine, CA") come from the page's JSON-LD. Craigslist's radius applies only with "within my radius" on; off ("any"), every listing in your regions is kept, with its distance shown.
- **Distance.** A local listing shows how far its place is: the distance its search's link recorded (to the nearest place of that name), else from your home. A place the list can't find shows "distance unknown" (`distanceUnknown`), so you and your assistant can judge it. Shipped sites show none.
- Sources are US-only for now, so there's no unit preference.

**Settings in three layers**, merged by one pure function in `domain/`:
1. **Owner** (instance, in `config.toml` under `[sources.<name>]`): which sources are enabled, and limits such as pages per run (Facebook 4, OfferUp 1, eBay 2 by default), Craigslist regions per user (`max_regions`, default 5: for Craigslist a page is a region) and request budgets.
2. **User defaults** (Settings → Sources): per source, on or off, an optional location and radius different from home, and the source's own options.
3. **Per search or want** (`params_json`): override any of the above for that search, or for a want's generated searches.

The effective settings are the merge, clamped to the owner's limits. Each run records the effective settings it used, and the search view shows a one-line summary ("Facebook: Austin 25 mi, local only · Craigslist: austin, sanantonio").

**Each source declares its settings** as a Zod schema with defaults and labels, and marks each option as either **sent to the site** or **filtered by Dealscope** after fetching. The Settings form and the MCP input schema are generated from it, and unknown options are rejected. Milestone 2's live checks (2026-12-12) confirmed the options below; Facebook sort, Craigslist "include nearby regions" and OfferUp's local-or-shipping filter were dropped because the sites don't offer them.

| Source | Options beyond on/off, location and radius |
|---|---|
| Facebook | local pickup only, or include shipped items; listed within 1, 7 or 30 days; condition (new, used like new, used good, used fair): accepted by the API, but whether it filters is unconfirmed |
| Craigslist | **regions** (multi-pick, below); "within my radius" (on: Craigslist searches around your ZIP and Dealscope drops listings beyond your radius; off, "any": everything in the regions is kept); category (all for sale, or narrower); by owner or dealer; has photos; posted today; search titles only (on by default: without it, descriptions match too); condition (new, like new, excellent, good, fair, salvage) |
| OfferUp | condition (new, open box, reconditioned, used, for parts, other); sort (newest, best match, closest, price up or down). Its radius has fixed steps (5, 10, 20, 30, 50 miles, or maximum): Dealscope rounds up to the next step. |
| eBay | your ZIP, so shipping is calculated to you; buying options (buy it now, best offer, auction); item location country; free shipping only or a maximum shipping cost; local pickup within a radius; returns accepted; category; sort (price, newly listed, ending soonest) |
| All | default price range and condition; pages or results to fetch, within the owner's limit |

**Craigslist regions.** Craigslist searches a region (a subdomain such as `austin`), not a point.
- The Settings page offers a searchable list of Craigslist's regions, with the ones nearest your city suggested. You can pick any, near or far, up to the owner's cap; each region is one more request per run.
- The region list (hostname, name, state and location of each region) comes from Craigslist's public reference data at `https://reference.craigslist.org/Areas`, cached in `source_reference` and refreshed weekly.

**Rules.**
- No option may help get around a site's protections (§2.6).
- No seller filters: eBay's "exclude sellers" filter would mean storing seller names (§7.7).

## 7. Searches, wants, the product catalog and feedback

### 7.1 Two kinds of looking

| | Search (broad) | Want (product) |
|---|---|---|
| Example | "garmin", "garmin watch" | a Fenix 8 51mm AMOLED under $600; any Fenix 8; the 48-11-1865 or its 2-pack |
| You give | a query | a spec, in the UI or in plain words to the agent |
| Points at | nothing in the catalog | one or more **specific products** (any of them will do), or a whole **product line** (§7.2) |
| Queries run | the one you typed | several, generated from each product's line and the names sellers use for it: "fenix 8 51mm amoled", "fenix8 51mm amoled" |
| Results | ranked, optionally **grouped by catalog product** (Fenix 7 47mm: 5 listings, $250–400; unidentified: 12) | classified as **match**, **likely** or **mismatch** |
| Draws from | its own runs | **the whole shared listing pool**: every listing that is one of its products, could be one, or (for a line want) is in its line, whoever's search found it |
| Target price | per listing ("too much") | on the want, applying to every matching listing |
| Max price | — | on the want, a hard ceiling: listings priced over it are hidden from the want everywhere (its page, counts, new-match alerts, the assistant), until their price drops under it |

- **"New for you" is per user.** A listing is new in your want the first time it matches *for you*, even if a friend's search found it last week. A friend's search query is never shown to you; only the public listing enters the pool.
- **Scratch searches** are searches with `kind = scratch` and an expiry date (default 7 days). The agent uses them to explore wording without cluttering your sidebar. You or the agent can promote one to a saved search, or turn it into a want (from its words; the scratch search is archived). A saved search can be turned into a want the same way, and stays.
- **Wants from words:** "Fenix 8 51mm AMOLED" is that product; words that fit several products equally ("Fenix 8 47mm": the AMOLED and the Solar) want any of them; a line's name alone ("Garmin Fenix 8") wants the line.
- **Temporary wants** (no catalog product or line) match on their text filter alone: every plain word must be in the title, and the search operators apply. They're **likely** at best, never a match.
- **"Want this kind":** from any listing, a want for its product. When the listing could be one of several products, you tick the ones you'd take, or its whole line.

### 7.2 The product catalog: mined from eBay, never hand-written

There are **no hand-curated product lists**. The catalog is learned from eBay's structured listing data and is shared by every user of an instance. The one exception is a product **added by hand** when a lookup can't learn it (below). Two spikes in December 2026 shaped the first design (§7.8); one catalog entry per specific product replaced models with variants in milestone 13, after a lookup for "Milwaukee M18 6.0 High Output battery" produced "Milwaukee M18", Milwaukee's whole 18-volt range ([specific-products.md](specific-products.md) has the reasoning and the live checks).

**What the catalog holds:**
- **Products.** A product is **one specific item you could buy new by its part number**: "Milwaukee M18 HIGH OUTPUT XC6.0 battery (48-11-1865)", "Sony a7 IV body", "Garmin Fenix 8 51mm AMOLED". Multipacks, kits and bundles with their own part number are their own products (the 2-pack 48-11-1862, the starter kit 48-59-1862S, the a7 IV with a 28-70mm lens). Each has a key, `UNIQUE`: `code:<first part number>`, `epid:<eBay product id>` or `name:<brand>|<words>`.
- **Part numbers and barcodes** (`catalog_codes`, each belonging to one product): normalized part numbers (punctuation and colour suffixes like `/B` stripped: `48111865`, `ILCE7M4`) and barcodes (UPC, EAN, GTIN-14, compared without leading zeros). They are the product's identity. Placeholders ("N/A", "Does not apply"), phrases and counts ("2 Pack", "2-Pack", "2PK", "10PCS", "Pack of 2") aren't part numbers, wherever they're written: as codes, counts would tie every 2-pack, of any product, to one another. Nor is a word without a digit ("Black" in the MPN field), or model names side by side ("M18/M12").
- **A line** groups a product with its siblings: "Milwaukee M18", "Garmin Fenix 8", "Sony Alpha a7". It comes from the eBay Model field most of the product's listings share, cut after its model number and generation ("M18 REDLITHIUM HIGH OUTPUT XC6.0" → M18). Lines are for browsing and for wants like "any Fenix 8"; titles are never matched against a line alone. Lines are sometimes broad ("M18" holds drills too); the owner can move a product to another line.
- **Names sellers use** (aliases): the phrases common in this product's listings and rare in its siblings' ("high output xc6.0", "51mm amoled"), at most 3. A learned name loses filler words at its edges ("for zap 4" is "zap 4"). A name that's only filler, or a number too short to be a part number ("48 11"), is never kept, and classifying ignores such names in an existing catalog too.
- **Its name** is eBay's product title when there is one, else the most common listing title that doesn't carry another product's part number. Either must give the sizes and capacities at least half its listings give, when any does: eBay calls the XC6.0 just "48-11-2460 12V Battery", a name that fits every 12V battery in the line. It must also give how many the product is, when that's more than one ("2-Pack"), and, unless it's a kit, a model name with a size in it that at least half give, however they write it ("XC4.0", "XC 4.0": eBay calls it "M12 4.0 RedLithium"). It's stored without listing words ("NEW", "Good"), colour words, or a repeated brand. The owner can rename it.
- **Status:** `provisional` or `established`; also `merged_into` for merges, and `rejected`.
- **Colour isn't a product.** Brands give each colour its own part number, but people shop "Fenix 8 51mm AMOLED", not "in Slate Gray". Groups that differ only in eBay's colour fields are one product, keeping all their part numbers.

**How it's built.** It runs on demand. When a search or want touches an area the catalog doesn't cover, or covers only provisionally, Dealscope samples about 200 eBay listings through the Browse API, with full item details (item specifics, the listing's barcode and eBay's product data) for about 100 of them. It then:
1. **Normalizes text:** case, accents, units ("51 mm", "51MM", "(51mm)" and "solar51mm" all become `51mm`, a size run onto a word of three or more letters being split off; "7,0 Ah" is a decimal comma and "1,000 mAh" a thousands separator; one letter hyphenated onto a number is one model name, "M-18" being `m18`; `6.0Ah` is `6ah`; `18V` is `18v`), and **generation markers** ("II" = "2" = "M2" = "Mark II" = "Mark Ⅱ"; a roman numeral counts only after a model token, and "X" never does: the Fenix 6X isn't the tenth generation). These are generic rules, not product lists.
2. **Leaves out accessories:** eBay categories that hold accessories and parts, by eBay's own taxonomy words ("Watch Accessories", "Camera Parts"), unless they're most of the sample, and titles phrased as accessories (§7.3). Not by product words: "Tool Batteries & Chargers" holds batteries.
3. **Collects identities.** Each listing gives its part numbers (the MPN field, eBay's product data), barcodes and eBay product id (ePID). A "part number" that just spells the model ("Fenix 8" → `FENIX8`, "A04809"), or is longer than 20 characters, isn't one; a Model field written as a part number ("010-03199-10") is one. Sellers make mistakes, so:
   - **A family isn't a product:** a code or ePID shared by listings with three or more different part numbers (eBay products like "Fenix 8 … 43mm 47mm 51mm") joins nothing.
   - **An eBay product or barcode attached to two editions** (two different part numbers, each on two or more listings, neither a variant of the other the way `ILCE7M4B` is of `ILCE7M4`) joins nothing; the part numbers do.
   - **A listing whose MPN field names two different products** ("010-03198-00, 010-02904-10") gives no codes.
   - **A typo isn't the product's part number:** a code only one listing in a group carries, when the group's main code is on three times as many, stays out of the product's codes (a 47mm part number typed on a 51mm watch that has the 51mm's barcode).
4. **Groups listings into products.** Listings sharing a part number, barcode or ePID are one product: the Sony a7 IV body under two ePIDs and two spellings of its part number, with one barcode, is one product. A listing without item details joins the product whose part number its title carries ("Milwaukee 48-11-1865 battery"). So does a group without a part number of its own: one linked only by an ePID (no details fetched) on any of its titles' say, one with just a barcode when most of its titles agree. A group needs at least one listing with a part number, barcode or ePID.
5. **Merges colours.** Item specifics are too noisy to compare (sellers fill in FCC IDs, sensors and display sizes their own ways), so titles decide:
   - **Colour words** are title words most listings also give in their colour fields when they use them ("orange", "gray"; not "sapphire", which one seller put in Color), and words that nearly always come right before one ("Spark" Orange, "Slate" Gray).
   - **Two groups are one product** when they have the same brand, sizes and count, and neither's titles have a word the other's lack: no word in 80% of one's titles and under 20% of the other's, and none in 40% of one's (two titles at least) and none of the other's. Colours, the brand, listing words and part numbers don't count. "Sapphire", "Pro" or "Solar" keeps two apart; "Spark Orange" vs "Carbon Gray" doesn't.
   - **A 2-pack is never the single item.** A group's count is what at least half its titles say ("2-Pack", "2pk", "Pair"), else one.
   - **Each new group is compared with every group already merged,** not the merged whole, so one seller's confused title can't let the next group in.
6. **Keeps a product** when at least 3 listings in the sample support it, or 1 listing with eBay product data and a part number.
7. **Learns its line, name and seller names** as above. A product without a Model field takes a known line of its brand that most of its titles name; so does one whose line no other product has (an odd Model field like "A04809"), unless eBay's product title names that line: then the seller's title is what's wrong (a Fenix 6X Pro listed as "Fenix 8"). Products with a line of their own are settled first, so an odd one isn't passed on. A line is named the way most of the sample writes the brand ("Garmin", not one seller's "garmin"). The name skips titles that carry another product's part number, and a name taken from a listing title (not eBay's product title) drops filler. Seller names must be rare in other products' titles as words in any order, not just as a phrase, be in at least 3 of the product's titles, and contain no filler. A model name with a size in it ("XC4.0", also counted where it's written "XC 4.0") is taken first, and only has to be rare among the other single items: a kit's and a 2-pack's titles name what's in them ("XC4.0 Starter Kit"), which makes it no less the battery's name. One plain word with no digit ("multisport", "graphite", "orange") is never a seller name: in a narrow sample it looks rare, but it's all over the market. For the same reason, a new seller name is checked against the titles of listings Dealscope already sorted to the line's other products (at least 10 of them, up to 500): one in more than 10% of those, its words in any order ("batteries 12v" for one M12 battery), isn't stored; a single item's model name isn't checked against kits and 2-packs here either. When a stored product holds a battery and its 2-pack (merged, or learned as one before), and a sample tells them apart, it learns seller names only from the one its name counts: "battery 2 pack" would price it as a 2-pack. Classifying ignores such names in an existing catalog too.
   - **Filler** is what sellers sprinkle over every product ("gps", "smartwatch", "watch"): words in between (15–60% of a product's titles) for half the products with 3 or more titles. Words that tell products apart ("pro", "solar", "high output") are all or nothing. Without filler, one seller's "Multisport GPS Smartwatch" can't make every GPS watch that product.
8. **Sets maturity.** A product is `provisional` until it has enough supporting listings over time (default: 15 listings across at least 2 samples), then `established`. Provisional products work, but they're labeled, and wants treat their matches as likely, never match. Since no per-product counts are stored (§7.7), "across 2 samples" is checked as: the product already existed before this sample, and this sample's support plus the local listings classified to it reach 15. A want on a provisional product asks for another sample.

Nothing about prices is stored, and price no longer shapes the catalog: body vs kit is two products with their own part numbers, not a price cluster.

**Storing a sample.** A mined product with a part number or barcode the catalog already has **is** that product, whatever this sample calls it: its new codes and names are added, a product without a line gets the mined one, and an owner's name stays. A rejected product stays rejected. A part number belongs to one product only.

**Lookups in the background.** A run asks for a lookup of its query when most of what came back is unrecognised: no product, and not "one of" several. A new want on a provisional product asks for one, and the daily maintenance asks again for provisional products that active wants name. These go to a background queue: one lookup at a time, 10 s apart, at most 20 waiting. A phrase sampled in the last 7 days isn't sampled again, and one whose lookup failed waits an hour. `request_catalog_lookup` (someone asking) runs at once, without these limits.

**What never creates a product:** a user's search text, a want spec, or an agent's guess. Those can only point at existing products or **request mining** for a phrase (`request_catalog_lookup`), which runs the pipeline above. If the evidence isn't there, nothing is created, and the user gets a temporary want with a text filter so the hunt can start anyway.

**Without eBay keys,** mining falls back to title phrases alone: a looked-up phrase becomes a provisional product (no line, no part numbers, the phrase as its only name) when at least 5 marketplace titles use it. That's noticeably weaker, and the README says so up front.

**Adding a product by hand.** When a lookup learns nothing, a person can still add the product (`add_product`, from a listing's **Add this product to the catalog**):
- **When:** this happens without eBay keys and with fewer than 5 marketplace titles using the name, or when eBay's listings don't settle on a product.
- **What it needs:** a brand and the product's name as sellers write it, with what sets it apart ("M18 High Output XC6.0 battery"); optionally its line and part number. A single word without a number, or a line's name alone ("M18"), is refused: either would claim every product in the line.
- **Its key** is its part number when given (`code:48111865`), so a later lookup with eBay fills in this same product, else `name:<brand>|<words>`.
- **What it starts as:** provisional, with its name as its only seller name.
- **No sample is recorded,** so background lookups for it aren't held off.
- **Corrections:** like a lookup, it's logged as activity and not undoable. The owner rejects or merges a wrong one, and a rejected product can't be added again.
- **The listing button** ("Add this product to the catalog", on a listing Dealscope doesn't recognise):
  1. It looks the product up straight away, from the listing's title: its part number when the title has one ("Milwaukee 48-11-1865"), else its brand and the next few words. It asks nothing first.
  2. The lookup re-checks every listing. If Dealscope now recognises this one, it says so and that's all.
  3. Only if it still doesn't, it asks "Which product is this?", offering the products the listing could be, then the products the lookup found (`request_catalog_lookup` returns every product its sample named, new or already known), and "A new product…" with the brand, name and part number filled in from the title.
  4. The answer is a claim on the listing; a new product is added by hand first. `find_product` (exact, by part number or by the name it was added under) is for assistants.

**Owner tools,** for the rare ambiguous case:
- **New products list:** recent provisional products, with example listings and Reject, Merge or Delete buttons.
- **Rejected list** on the Catalog page with **Restore**. A lookup that finds a rejected product doesn't learn it again; it reports it (`rejected` in `request_catalog_lookup`'s result), and the listing button's dialog says so, offering the owner to restore it.
- **Merge** B into A, in one transaction: B gets `merged_into = A`; its names, part numbers and barcodes move to A; wants, classifications and market knowledge are re-pointed; it's logged and can be undone. Old references to B keep resolving.
- **Split** by part number: some of a product's part numbers or barcodes move to a new product in the same line (a body and a kit eBay had joined); listings are reclassified. A merge reverses it.
- **Rename**, and **move to another line** (or out of any): undoable. Wants for a whole line follow the line.
- **Delete** forgets a product for good, unlike Reject: nothing remembers it, so a later lookup may learn it again.
  - **What goes with it:** its names, part numbers, barcodes and cached prices, and products merged into it.
  - **Claims:** claims that listings are it are withdrawn.
  - **Kept:** reported sales, no longer tied to a product.
  - **Listings** filed under it are re-checked.
  - **Refused** while wants or price notes use it: those are people's own and would break.
  - **No undo,** so it asks for confirmation first.
- **"Re-check all listings"** re-sorts every listing against the catalog as it is now. Normally only listings classified against an older catalog are re-checked, as the catalog changes, or under older rules: each classification records the rules version it was made with (`rules` in its flags), and at startup listings classified under an older one are sorted again, so an upgrade applies new matching rules by itself.
- **Catalog check report:** seller names on two products, and listings that could be several products.

**Reclassification.** Classification is deterministic over stored titles, part numbers and descriptions, so catalog changes (merges, splits, moves, a product becoming established, new names or codes) bump the catalog version, and every listing classified against an older version is re-run. Claims made by people and agents are kept. (It runs in-process for now; it moves to a Bun Worker if it ever gets slow.)

### 7.3 Classifying listings, and matching wants

Every listing, whichever search found it, is classified **once, for everyone**:
- a **product**; or "**one of these**", a short list of candidate products (at most 4) when the title fits several equally; or none
- its **line**, when known: the product's, one every candidate shares, or one the title names
- a confidence, and flags: `provisional`, `ambiguous` ("one of these"), `accessory`, `wanted_ad`

**How:**
- **A part number or barcode** in the listing's MPN field, title or description identifies the product exactly. In free text a code counts when it has three or more digits, or a hyphen or slash ("48-11-1865", "010-02904-00", "ILCE-7M4/B"), and isn't a size ("47MM", "28-70mm"). Not when the title is of a kit with the product in it (below): "Battery (48-11-2420) & Charger Kit" isn't the 48-11-2420, nor is "Charger 48-59-2401 + 48-11-2420 Battery Kit", which names the other item first.
- **Otherwise by name**, among the products whose line the title names (sellers often drop a line's leading word: "a7" for "Alpha a7"):
  - **A line's name without its first words needs the brand or one of them.** Sellers leave "EOS" out of "Canon R6", but other makers use the same codes: "2007 Yamaha R6" isn't in the line "Canon EOS R6", nor is "R6 body" alone. (December 2026: of 73 local listings with "R6" and 70 with "a7", none was a camera without its maker, and 41 were motorcycles or their parts.)
  - **Another generation is never this one:** "a7 III" isn't the a7 IV. Nor is a later version the model whose names never give one: "R6 Mark II", "R6 MII", "A7M2" and "QuietComfort 35 Series II" aren't the R6, a7 and QuietComfort 35, whether or not the catalog knows them. Only a version written as one counts ("R6 2 batteries" is a count), and "Mark I" is the first. (Until December 2026, 126 of 200 live listings for "canon eos r6" were filed as a plain R6, at a median of $1,699; now it's 37, at $1,150.) A want for the R6 still lists an R6 Mark II its searches find, as "likely" with the reason "a later version of the product", after its matches and its other likely listings, unless the title rules the R6 out some other way. **A search doesn't mark one down** (the owner's call, December 2026): "canon eos r6" shows both as matches.
  - **A size or capacity the title contradicts rules a product out:** "47mm" for a 51mm product, "5.0" for a 6.0 battery.
  - **A product's own words** are its name and seller names, less its brand, its line, listing words and part number pieces. Words every product in the line shares ("gps watch") don't count. A word written run together or apart is the same word: "REDLITHIUM" in a title is the "Red Lithium" of a product named "… Lithium-Ion Battery Red", and doesn't count against it or as another edition of its line, and "Red Lithium" is a "REDLITHIUM" product's word.
  - **Words that only a sibling has count against a product:** "2 pack" in the title counts against the single battery, "body" against the kit, "solar" against the AMOLED. The products the title says least against are kept, then those whose own words the title has most of (at least a quarter). One whose name is too long for that quarter can't win, but it's still a rival when the title has every word for it that it has for the leader: "Fenix 8 Sapphire" is one of the 51mm and the 47mm, even when the 47mm's name runs "… Sapphire AMOLED GPS Smartwatch Titanium". Words the title has for it alone don't make it a rival ("Interchangeable Lens Camera Body" is the body, whatever "lens" says for the kit), and nor does a name whose edition the title leaves out ("Fenix 8 Sapphire" isn't the "Fenix 8 Pro … Sapphire").
  - **A sibling's part number rules a product out:** the title or the part-number field states a code of the same shape as the product's ("010-02904-00" or "010-03198-00" for the 010-02904-20) and none of its own. The description doesn't count, since it may list others it fits. A letter at the end is left out of the comparison, as sellers leave it out: "48-59-1812" isn't the 48-59-1852B, "48-59-1852" may be.
  - **A sibling's word for the same number rules a product out:** "CP3.0" isn't the "XC3.0", when both are words the line's products are named by and the title doesn't have the product's own too.
  - **A sibling's edition rules a product out:** the first word after the line in a title, past sizes and numbers ("Fenix 8 **Pro**", "Fenix 8 47mm **Solar**"), when it's a word that a sibling's name has right after the line and this product's name doesn't. A product whose own name has such a word that fewer than half its siblings share ("Pro", "Solar") is out when the first word after the line that tells siblings apart (past feature words no name has, "Fenix 8 GPS **AMOLED**") is another and the title never says its own (two words count, "multi sport" for "multisport"): "Fenix 8 AMOLED 51mm Sapphire Multisport" and "Fenix 8 Sapphire 51mm" aren't the Pro, whether or not a sibling's name starts "Fenix 8 Sapphire". A seller name of the product's own with a model word in it says it as well: "CP3.0" for the "REDLITHIUM 3.0", and "XC Extended Capacity … 4.0Ah" for one sellers call "XC4.0". A single item is only compared with other single items here: a word a kit's name has after the line ("Charger, Bag Kit") is something in the kit.
    - **Leaving a word out isn't naming another edition.** When the title names no edition at all but states a size or capacity that no plain sibling has ("M12 battery 3.0", when the line's 3.0s are a "REDLITHIUM 3.0" and an "XC 3.0"), those products stay possible: "one of these" when several fit, and an unknown product when only one does, since the plain one may not be learned yet ("Fenix 8 51mm" when only the Pro 51mm is). A size the whole line shares (12V) doesn't count. A want then shows such a listing as likely, instead of hiding it.
    - **The line's usual word isn't an edition.** A word at least half the line's single items are named with, together or apart ("REDLITHIUM", "Red Lithium"), doesn't rule out a product with an edition of its own when the title gives a size only that product has: "M12 REDLITHIUM XC6.0" is the "M12 XC 6.0". When a plain sibling comes in that size too, it still does: most of a line may be a "Pro", but "iPhone 15 Pro 128GB" isn't the plain 128GB.
  - **Kits are kits only when the title says so.** A product whose name says "kit", "bundle" or "combo" (general English, like "pack"), in a line that has single items too, can't be the clear product unless the title says one of those words, a word of the kit's that no single item has ("charger"), or a size of a kind none of them comes in (the "28-70mm" of a lens kit). A single item whose size the title gives settles it over the kit with one in it. Kits' names list what's in them and leave out what each thing is, so whether a word is most of the line's is judged among the single items: learning two kits mustn't make "lithium" one battery's edition. In a line with no single item known, only "kit", "bundle" or "combo" says it: a loose battery was filed as the starter kit when the kit was all the catalog had. In the same way, a product that is a 2-pack can't be the clear product unless the title gives its count. **Nor is a single item the kit it's in:** a title that says "kit", "bundle" or "combo" and names something joined to the item ("XC5.0 Battery **with Charger** Starter **Kit**", "CP2.0 Batteries **+ Bag** … **Kit**") isn't clearly the single item, so it goes to the kit when that's learned and to no product when it isn't. Both must be said: many things are called a kit on their own ("Model Kit"), and most come with something ("camera with strap", "with box and papers"), which says nothing about what's sold. It doesn't apply to a product whose name or seller names say it's a kit or name what comes with it ("… with 24-105mm Lens"), nor, as a rule, to a title that gives the product's own part number: a drill's number is what its kit is sold by ("DCD771B Drill Kit with Charger").
    - **What the title calls the kit decides that,** the three words before "kit". When they name something the line's kits have and its single items don't ("charger", "starter"), and not the product first, it isn't the product, even by its number: "Battery (48-11-2420) & Charger Kit". Nor is it by a number when the title has another item's, written differently, and doesn't call the kit after the product: "Inflator 2848-20 Kit … Battery Charger 48-59-1852B".
    - **A kit called after another item isn't the product:** none of those words are in the product's names, or for a kit in any of its brand's ("Hex Impact Driver Kit w/ 2.0Ah Battery", "Laser Level Kit with One 4.0Ah Battery"). What sort of kit it is ("Starter Kit", "Model Kit") doesn't say. A kit "with" the product isn't the product either ("Kit with 2.0Ah Battery").
    - **A title that says two are in it** ("XC5.0 Kit 2 Batteries + Charger", "2-Pack Kit") is the kit whose name says so ("Dual XC5.0 Kit"), not the one of the same size that doesn't. With no such kit known, it can still be the one known, whose name may leave the count out.
  - **Another item's part number leaves the product open.** A title with a dashed part number that has a different number of digits from every part number in the line ("LED Flood Light 2367-20 + XC4.0 Battery + Charger") sells something else, with the battery or its kit in the box, so neither is the clear product. The product's own part number cut short ("010-02904") doesn't count.
  - **A title must give a size that varies.** When a line's products of one generation come in several sizes or capacities, a title that gives none of the product's can't be clearly that product, whatever other words it has: "M12 Lithium-Ion Battery Charger" had enough of the M12 2.0's words to be filed as one and priced with it. The product is then unknown, or "one of these" when several fit ("Fenix 8 AMOLED"). The only product known in a line has no siblings to vary from, and its words are everything's in the line ("18V Lithium-Ion" is any M18 saw's), so there the sizes are the kinds that vary in the brand's other lines, and for a kit all it states but the line's own number (`loneMeasures`). Other figures aren't asked for: "Canon EOS R10 Mirrorless Camera" is one without its "24.2MP".
  - **Only that place counts:** later words ("… Sapphire Titanium") and feature words ("Fenix 8 GPS") are often description. Without these two rules, a catalog missing an edition (no 47mm Pro) filed its listings under the nearest sibling, since words against a product only rank the products left.
  - **One clearly ahead** is the product; several within reach of the best are "**one of these**". "Milwaukee M18 6.0 battery" is one of the XC6.0, the High Output XC6.0 and its 2-pack: the title doesn't say which, and that's honest. A claim, or the assistant reading the description and photos, settles it.
  - **Only the line's name** ("Garmin Fenix 8"): the line's products its numbers agree with are the candidates.
  - **A product without a line** (title-only or added by hand) counts when every word of one of its names is in the title.
- **Accessories** are judged by how listings are phrased, never by a list of product words. A word list can't know every kind of product people search for, and it misreads a product described with its parts ("… GPS Smartwatch - Black/Pebble Gray Silicone Band"). What counts:
  - **An item for a product:** something, then "for", "compatible" or "fits", then the product: "Silicone Band for Garmin Fenix 8", "Rear rack fits Trek FX 3".
  - **A title starting with "For":** a product's own listing never does ("For Garmin Fenix 8 screen protector").
  - **Not "for parts", "for repair", "for sale" or "for trade",** nor for people ("jacket for men", "gifts for him", "for F1 fans"), an age ("for 18+ aged", "for ages 7-12", "for 14+") or a price ("3 for $10", "two for $59"). Nor for a number of people: "table for 6 people", "game for 2-4 players", "fits riders 60"+". A number after one of those isn't a model either: "bike for adult 1000W"; nor is how many it's for, further on: "for Date Night & Romance (2-4 Players)". A bare number up to 12 right after "for" is how many it's for too ("Dining Table for 6 with Bench", "for 6 or 8", "for 4-6"); after it, only a known name or a code with letters is a product ("rack for 6 Milwaukee M18 batteries"), and three numbers in a row are still a list of models ("for 6 7 8"). Nor, after a comma, for what the item has: "Laptop … Built for AI, 12MP Camera"; only what no product is named by (megapixels, gigabytes, hertz, frames, mAh, rpm), so "for DeWalt, 20V" still says which. In 2,080 live titles from the local sites, 46 tables, tents and bikes read as accessories before and none do now, with every real accessory still caught.
  - **A brand named only after "for"** is another maker's item: "M12 3.0Ah Battery for Milwaukee 48-11-2411" stands in for that battery, whatever part numbers it lists.
  - **Not "fit" after a word for how something fits:** "slim fit jacket", "wide fit shoes", "quick fit". "Filter fit Dyson V11" still says what it's for. (Of 911 live titles with "fit" and without "for", in searches for the thing itself, 314 read as accessories before and 39 do now; 392 of the 399 real accessories caught before still are.)
  - **Without a known product,** the product is a brand or line word the catalog knows within three words after "for" ("band for fenix, epix"), or a model number within four ("For DJI Osmo Pocket 4P"). The years right after "for" are skipped ("for 2009 2010 Ford F-150"); two or more of them are a model's years, while a single year anywhere isn't a model ("An Eye for an Eye 1981"), nor a decade ("for Ikea, 1990s"). Nor is a count ("for Coffee 3 Pack"), or an anniversary and what follows it ("for Disney 100th 43227"); a "10th Gen" is. Nor are clothes' measures ("Jeans 34x32 Fits 33x31"). A number says nothing after a bare "fit" ("2015 Honda Fit EX 4D", "Dri-Fit Tee 727-980"), and a "-fit" joined to a word ("Therma-FIT") is never "made for". Until December 2026 any later number counted: in a live search for "nike dri-fit shirt", 110 of 300 shirts read as accessories, and none do now. In 26 other product searches the accessories caught stayed the same or nearly so.
  - **A title that starts with "For" is one when it names a product so:** "For Dyson V11 Filter" is, "For the Gods! Board Game" and "For Whom the Bell Tolls" aren't. In a search, one of the search's words there is enough ("For Shimano Mountain Bike …" in "mountain bike").
  - **For what was searched:** in a search's results, something "for" one of the search's own words is an accessory too, even when the catalog doesn't know the product yet ("Garmin quickfit 26mm band for fenix" in a search for "garmin fenix 8"). "Fenix 8, perfect for hiking" isn't: "hiking" wasn't searched. Nor is a title whose "fit" was itself searched ("honda fit 2015"), unless nothing searched comes before it ("Fog Lights Fit 2015 Honda Fit"). After a bare "fit" in a title that already has a searched word, and after any bare "compatible", only a model number is what it's for: "Nike Therma Fit Jacket" is a jacket, "Dyson V11 Compatible Filter" a filter and "Induction Compatible Cookware Set" cookware, in searches for those. The searched item "for" another searched word is the same thing the other way round: "Table for dining" in "dining table", "Chair for gaming" in "gaming chair". So is a searched word further on in a list of uses ("Folding Table … for Cards, Games & Dining"), unless the title says the item again after "for" ("Bike Seatpost for Mountain and Road Bike"). Not with a model number ("Battery for Milwaukee M12"), nor for a maker the catalog knows.
  - **Not when the accessory is what was searched for** (the owner's call, December 2026). The word right before "for" is what an item is ("Clear **Case** for iPhone 15"). When at least 5 of a search's titles are "for" what was searched, and 40% of them have one of the search's words there, that word is what was searched for (`thingsSearchedFor`), so in "iphone 15 case" a case for one keeps its score. A screen protector there is still an accessory, and so is an organizer in "bob double stroller" ("Double Stroller Organizer for BOB"). **A part's name varies:** "Tail Light Assembly for …", "Tail Lights Left & Right Pair for …". So when at least 65% of all the results are "for" what was searched, the search's words that a third of them name before "for" are the thing, provided one stands right before it in 5% of them ("tail" and "light" in "toyota tacoma 2015 tail light"). In 62 live searches that share was 69% and up for parts of a car or phone and at most 59% for batteries, most of them copies; for strollers no searched word ever stood right before "for". (Until December 2026, 142 of 181 live titles naming a tail light there were accessories.) A title that names nothing before "for" ("Genuine OEM For MacBook Air … Charger", "2 Pack For …") offers what it names after it, and so does one with a single word there that isn't an item in the other results: a maker's name ("MOSISO Compatible with MacBook Pro 14 inch Case"; `otherItems`). So does one that is named again after it ("Tacoma Replacement for 2005-2015 Tacoma … Tail Lights"), and, where a part's name varies, one with only words there that say which one it is: "Passenger Right Side For Toyota Tacoma … Tail Light" (each is before "for" with the thing in at least 3 titles, 3 times as many as without it and 10 times as many as between the two, as "charger" in "Battery Charger for" is). In 68 live searches that let 2 more titles through, both right. "Taillights" are "tail lights". In 73 live searches it recognised 22 of 30 for accessories, whose penalised results fell from 3,238 to 825, and let no accessory through in the 43 for products; "dewalt 20v battery" stays a search for the product, so a copy "for DeWalt" is still an accessory. **The share alone can't tell that,** so two kinds of search learn nothing: one by part number ("milwaukee 48-11-1850 battery"), and one for what the catalog knows the brand for (`ownThings`: at least half of its products of that brand, from 3, are batteries). In 4 live searches for a Milwaukee or DeWalt battery the share was 29% to 42%, on both sides of the 40%, so the same search could turn from marking every copy to showing them on top when a few listings changed. A title that has all the search's words before "for", and its last one right before it, is the item itself: "Canon EF 50mm Prime Lens for EOS 650" in "canon 50mm lens" (`offersTheSearched`; 30 of 191 live titles for "sigma 24-70mm lens" were marked as accessories without it). Its size may come later or be written another way ("TV Wall Mount for 42-100 Inch TV" in "tv wall mount 65"), and what the results call it may stand between ("Impact Wrench **Gun** for DeWalt 20V Battery") or, in a search with a number, instead of it ("32GB DDR5 **Memory** for AMD" in "32gb ddr5 ram"); what comes with it says nothing ("Impact Wrench With Socket For …"), nor does how big or strong it is ("Impact Wrench 1/2 **Inch** for Makita 18V Battery", "900 Ft-Lbs for"). That needs only a few results, where the shares above need many: in random samples of 15 live results, real TV mounts marked as accessories fell from 42% to 7%. **So is a product searched by its number, whatever it runs on:** "The Last of Us Part II for Playstation 4" in "the last of us part 2" (`isTheSearched`; games "for" a console with a number lost 70 points until December 2026). Its name must come right before "for", or with only a word between them that says what it is: "Edition", "Version", or one in at least 10% of the results that match (from 3), up to a "with" or "and" ("Final Fantasy 7 **Remake** for Playstation 5"). In live searches for games that was 10% to 32% for most such words and at most 4% for "Thumbsticks", "Controller" and "Case", so "Black Ops 6 Thumbsticks for PlayStation 5" is still an accessory. So is anything for the product itself ("DJI Mavic 3 Battery for Mavic 3 Drone") and what two results sell for it. The search may name what it runs on too ("black ops 6 ps5"). **A search with its own "for" says it outright,** whatever comes back: "case for iphone 15" is for cases, and in "need for speed" the word before "for" is how the name starts. One that starts with it ("for honor ps4") is for any of its words, and for every title with all of them, whatever comes first ("Ubisoft For Honor PS4"); "Screen protector for iPhone 15" isn't what "for iphone 15 case" is after. (Until December 2026 such a search recognised nothing: "case for iphone" penalised 13 of 50 live cases, and "need for speed" 10 of 48 games. Now it's 1 and none.) What's named before "for" counts wherever it stands: "Ink Cartridge for", "Charger Cord for" and "Strap Band for" are what those searches want, and a rule on the last word would have marked down 87 of them in 8 live searches. "Battery Charger for Dyson V10" is worded the same way and isn't the battery. **The results tell them apart** (`soldBeside`): sellers join two things ("Battery & Charger", in at least 2 titles) and never one thing's two names ("Case & Cover"). A word they join to the thing, also sell on its own ("Charger for …") and don't mostly put before it ("Adapter Charger") is another item, and a title that names the thing only right before it, or in a short name that ends in it ("Battery LCD Dual Charger for …"), is an accessory. In 33 live searches for accessories it learned a charger for two batteries and a case for one watch band, and marked 35 chargers and no right title. When no two results sell both, or for adapters and shells, people and the assistant prune, or the search leaves them out ("-charger -shell"). In a want, and in everyone's prices, an accessory stays one.
  - **Nor is the box alone** (`isBoxOnly`): "iPhone 15 BOX ONLY" and "Empty box for …" are accessories, except in a search for boxes, where a "Box for iPhone 15" or "Box only for iPhone 15" isn't one either (`offersBox`). After a model number a box is never learned as what was searched for, since other items come in an "open box" too; in "truck tool box" it is. "In box only used once" and "console with box only" have the item too.
  - **An accessory is never priced as the product it's for,** in any search, on its page or in the offer it suggests: a battery's price says nothing about a charger's, so a low one isn't a sign of a scam either.
- **Wanted ads aren't listings.** On the local sites (classifieds) people also post what they want to buy. A title worded as one gets the flag `wanted_ad` (`isWantedAd`): "we buy", "I buy", "want to buy", "looking to buy"; a "buyer" ("iPhone Buyer - Cash"), unless it's about the sale's own buyer ("buyer pays shipping", "serious buyers only", "Buyer's Guide"); a title that opens with "Buying", "Cash for", "Sell us your", "WANTED" or "Wanted:"; and "WTB" as a label ("WTB: iPhone"). "Wanted" is also what films, games and perfumes are called, so with a real price (over $1) it counts only as that heading, and without one anywhere but after "most", "the", "you" and the like. "WTB" is also a maker of bike parts, so on its own it says nothing. A title that opens with "Looking for", "In search of" or "ISO" counts without a real price, or as a label ("ISO: crib"), but not when it's someone selling: "Looking for a new home", "… for trades", "Looking for a bike?". eBay takes no such ads, so its titles are never read this way.
  - It has no product, candidates or line, so its price reaches no estimate, and it matches no want, by text either. In results it's penalised like an accessory, "a wanted ad: someone buying, not selling", its price isn't judged, and the other results aren't compared with it. In a search with one of those words in it ("azzaro wanted") it's scored as usual. A claim of a product takes the flag off.
  - Of 2,080 live titles, 295 are marked, all but 16 of them in searches for "wanted", "we buy" and the like; none of the 16 was for sale.
- **What gets through:** accessories titled without that phrasing, like "Garmin Fenix 8 silicone band", "Milwaukee M18 Battery Holder" or "Garmin Fenix 8/7/6/5 Charger Dock". People and the assistant prune those: "Wrong product for this search" (`mark_wrong_product`, §7.5), hiding, -words, or a claim that it's no catalog product (`add_claim` with model `none`, or `add_claims` for many at once with one piece of evidence; in the UI, "Not a product…" on selected rows), which takes it out of wants and comparables everywhere. Reading the whole result list and pruning it is work the assistant is good at; the rules only catch what grammar shows for any kind of product. The MCP instructions make it a routine part of every review of a search's or a want's results: accessories, kits and bundles sold as the product, another variant filed under it, missed multi-packs (a claim of the right product), and misread conditions (mentioned, since there's no condition claim). Those listings also feed the product's live-market price (§8.2), so pruning keeps estimates clean. A want's matches can't be pruned with "wrong product for this search": they're the listings sorted to its products, so a claim (the right product, or `none`) is how, and it also fixes the price data. The assistant lists what it would prune, with the reason and whether it's for one search or shared, and waits for a yes before pruning more than a few (the owner's call, December 2026).
- **Removed (December 2026): "a list of the models it fits"** (three short model numbers in a row, "Fenix 8/7/6/5"). It caught real products whose model and part numbers sit side by side: on live samples, 25 of 200 Sony a7 IV listings ("Sony Alpha a7 IV a7IV … Body", "a7 IV 4K 60p") and 6 of 200 Milwaukee batteries ("M18 … 48-11-1865"), against a handful of watch bands. Rules here must hold for every kind of product; a guess that helps one category and hurts another is left to pruning.
- **Checked on live eBay data** (December 2026): the Milwaukee single, 2-pack, Forge and XC6.0 are told apart, "5.0" matches no 6.0 battery, the Fenix 8 sizes and displays are told apart, the a7 IV body and kit separate, and "a7 III" never matches the IV.

**Match levels**, recalculated after each run and whenever claims or the catalog change:
- **match:** the listing is one of the want's products, or for a line want any product in the line (or "one of" products all in the line); not an accessory, nothing in doubt
- **likely:** one of the listing's candidates is wanted; the product isn't known, but the title names one of the want's lines (its line, or its products' lines), unless it rules out every product the want names in that line (another size, capacity, generation, edition or part number, judged as classification does: "M12 4.0" isn't the wanted M12 3.0; a whole-line want still takes it); it's provisional; it's for parts; or which product it is is **disputed**. The agent can resolve these from details and photos.
- A **later version** of what's wanted ("R6 Mark II" for the R6; `saysLaterVersion`) is a likely one listed after all the others, under any sort. While a product is provisional its own listings are only likely, so without this a later version could come first. A want for the whole line takes both alike.
- **mismatch:** another product, candidates none of which is wanted, an accessory, a wanted ad, or said to be the wrong product. Also a listing whose product isn't known and whose title names another line or none the catalog knows: marketplace searches return stray results (a "fenix 8" search on eBay brings drones and a "Rey Fenix" wrestling figure), and those aren't worth a look. Kept for transparency, never shown as a match.

A want's pool is its own searches' listings, listings sorted into its products or claimed as them, listings that could be one of them, and for a line want, listings in the line whose product isn't known yet. A new match or likely writes a `want_match` row to that user's change log, once per want and listing. Match levels themselves are derived, never stored: that row is the record that the user has been told. Mismatches are listed only when the want's own searches found them. Gone listings leave the want's matches, counts and the agent's context; `get_results` shows them with `includeGone`.

**Query generation for wants:** for each product, its line's name without the brand and what sets it apart ("fenix 8 51mm amoled", "m18 high output xc6.0"); for a line want, the line's name ("fenix 8"), keeping the brand when the rest is a single word ("milwaukee m18", since "m18" alone finds all sorts of things); plus the first one with its line written without spaces ("fenix8 51mm amoled"), when the line ends in a number and not in a code (nobody writes "eosr6"). Then each product's part number as sellers write it ("48-11-2430"), since many titles give it and not the name: the spelling its listings and names use most. Part numbers are stored normalized ("48112430"), so a product whose listings and names never show one gets no part-number query. At most 5 per want, to stay polite. You or the agent can edit the list; replaced queries' searches are archived.

### 7.4 Claims and disputes: when people disagree about a listing

Classification facts are stored as **claims**, never overwritten. A claim says **which product a listing is** (attribute `model`, a product id or key, or `none` for no catalog product): it settles a listing that could be one of several, or corrects the rules. Each claim has the listing, the value, the source (rules, agent or user), who made it, its evidence ("the label in photo 2 says 48-11-1865"), its confidence and when.

- **Your own claim always wins in your view.** You never have to argue with a friend to get your matching right.
- **The shared value**, for everyone who hasn't weighed in: people's claims beat evidence-backed agent claims, which beat the rules. If claims at the same level disagree, the product is **disputed**.
- **What disputed changes:**
  - Want matching for others: at most **likely**, never match, with a note.
  - Comparables: disputed listings are left out of shared comparables.
  - Drawer: shows every claim with who made it and its evidence, plus a "disputed" badge.
- **How a dispute ends:** the claims come to agree, someone adds stronger evidence and the other withdraws (`withdraw_claim`), or the owner resolves it (`resolve_attribute`, logged and undoable). A resolution is a claim with source `owner`: it settles the shared value for everyone without their own claim.
- **One claim per author:** a new claim withdraws the author's earlier one. Claims are checked: the product must be a live catalog product, and the assistant's claims need evidence.
- When asked about a disputed listing, the assistant can fetch the photos and add an evidence-backed claim.

### 7.5 Feedback: thumbs up or down, with reasons

Every listing has one feedback action per person: 👍 or 👎, plus optional reason tags. Claude records its judgments through the same system, as written by Claude. The UI shows who gave each piece of feedback ("you", "Claude", "Sam"), and the activity log and undo cover all of it.

**Personal reasons** affect only your view and are never shared:
- **too expensive:** this is "too much", and it asks for a target price
- not my style or spec
- too far away
- not interested (the same as Pass)

**Wrong product for this search** isn't a reason on the listing: it's about the search you're in. A Fenix 5 is the wrong product for "garmin fenix 8", and exactly right for "garmin fenix 5".
- **Where it's stored:** per search (`search_wrong_products`, through `mark_wrong_product` and `unmark_wrong_product`), like hides.
- **What it does:** it sinks the listing in that search's results, and nowhere else: −40, and its score kept at most 0. Marked listings also sort after every listing not marked, under any sort, since unmarked mismatches can score 0 too.
- **What it doesn't do:** it writes no 👎, no claim and no shared fact. Other searches, wants and friends see nothing.
- **Where it's offered:** in the 👎 dialog on a search's rows, as "Wrong product for this search". Picked alone, it gives no 👎 elsewhere; picked with other reasons, those count everywhere as usual. The same 👎 again takes both back.
- **Deleting the search** deletes its marks.
- **Saying what a listing really is,** everywhere, is a claim ("Say what it is…", `add_claim`).

**Factual reasons** are claims about the listing, so they also inform your friends:

| Reason | Where it goes |
|---|---|
| damaged / for parts / bad condition | becomes a condition signal (§7.6) |
| looks like a scam | a warning on the listing |
| already sold | triggers an immediate availability check |

**How it's recorded.** New feedback replaces your previous feedback on that listing, along with what it wrote to the shared facts; clearing it removes both. Claude's factual reasons need a note saying what shows it ("photo 3 shows a cracked bezel").

**Sharing between friends:** your own feedback always wins in your view. Friends' factual reasons appear as visible warnings ("flagged damaged by 2 people") and nudge the score slightly (§11). They never hide a listing.

**Learning, but only with your approval.** When your feedback shows a pattern (you keep thumbs-downing "for parts", accessories, or listings more than 30 miles away), Claude proposes a preference with `suggest_preference`. Once you accept it, it becomes an **explicit, visible ranking rule** ("you usually skip 'for parts'"), never a hidden weight. A pattern is 3 or more 👎 on listings with the same condition signal or the accessory flag; the rule it proposes is −25 for them. A suggestion that was made once, whatever became of it, isn't proposed again. (Distance patterns wait until listings carry coordinates.)

### 7.6 Condition signals

These are kept on the listing, separate from product identity:
- for parts or not working
- damaged or bad condition
- shutter count, battery health
- bundled extras, such as extra batteries, bands or a charger

They come from titles and descriptions (rules), from Claude's reading of details and photos, and from factual feedback.

The wording rules are about English, never about a kind of product:
- **A "no" covers its whole list, and stops there:** "no dents or cracks", "never altered or damaged", "no signs of damage". Titles run facts together, so it doesn't reach the next one: "no remote not working", "no charger as is", "no OS cracked screen", "no SIM cracks on edges" and "not working cracked screen" are faults.
- **A word with another meaning counts only in the sense meant:** not "Red Dead Redemption", "The Walking Dead Board Game", "dead stock", boots "broken in", "no power cord", "crack-free", "dent puller" or "bent nose pliers".
- **A noun counts like its adjective when it's said of the item:** "has a dent", "minor damage", "dent on top". "Dents" counts alone; "damage" and a single "dent" (also a surname) don't.
- **"Bent" is often a shape** ("bent tip", "bent wood", "45° bent"), so it counts when said of the item ("is bent", "slightly bent"), set apart ("*bent shaft*") or of something hardly ever bent by design (a corner, a rim, a frame, tabs, pins).
- **Harm an item is made for isn't its own:** "for dry, damaged hair", "repairs damaged threads", "broken bolt remover", and on a new item "damaged thread repair kit". A used item with a "broken zipper repair" may be the one that needs it, so that still counts.
- **"Non-functional" is a fault,** of the item or a part of it. On a new item it means a replica or a display piece, so it doesn't count. So does "replica", "prop" or "dummy" beside it. On a new item "crack", "cracked", "shattered" and "broken" also need saying of it ("small crack", "is broken", "case cracked"): alone they name a use, a finish or a title ("crack filler", "cracked pepper", "Once Upon a Broken Heart"). They do count of a part things have when the phrase ends there ("jeans size 24 broken zipper", "headlight, cracked lens"), unless the title is about fixing one ("broken latch repair kit") or it's a name ("The Shattered Screen"). Shouted in a title that isn't all capitals, such a part counts wherever it stands ("Purse 13x8 BROKEN ZIPPER Embroidered"). What a repair tape or kit's title names is what it mends, and "if seal is broken" is only what might be. `ITS_PART` lists such parts in general English; parts that are as often a name, a finish, a body part or packaging (glass, frame, blade, leg, heel, case, seal, corner) are left out.
- **A refurbished item's description isn't read for faults,** only its title: someone checked it, and what reads as damage there is the seller's grading guide or terms (of 12 such marks on 163 live listings, 11 were wrong). Refurbished means what eBay calls refurbished: its "Like New" (2750, also "Graded" for cards and coins) and "Pre-owned - Excellent" (2990) are used, though their ids lie between the refurbished ones and "Used".
- **"As is" on a new item means no returns,** not that it's broken.
- **A damaged box isn't a damaged item** (the owner's call, December 2026): "new, box damaged", "dented outer box". Nor is damaged shrink wrap. "Box damaged" is about the box whatever follows it (42 of 44 live titles), but "with original box damaged screen" is about the screen. The buyer can judge a box from the listing. A box that is the item ("tool box", "jewelry box", "gear box") still counts, and so does a crack beside one ("phone, original box, cracked screen").
- **In a description, a store's policies and advice aren't about the item:** "if an item arrives damaged", "keep the damaged item", "AS-IS items cannot be returned", "all parts are sold as is", "items listed as for parts are clearly marked", "expect minor dents", or a question in its answers. Only the words near the match, in its own sentence, are read, and "sold as is, no returns" still counts, because it's about this sale.

Checked on 748 live eBay descriptions of 32 kinds of product (December 2026): of the new items, 5 of 256 read as for parts (12 before) and 2 as damaged (14 before); of the 157 for-parts ones whose descriptions said so, all but one still do, and that one said only "no power cord". Checked again on 625 of another 32 kinds, after the nouns were added: of the new items, 2 of 224 read as for parts and 1 as damaged (5 before), and 98 of the 99 for-parts ones still do (the other said it only of what the store sells). Compared again on 18,000 live titles full of words for harm, once harm an item is made for stopped counting: marks on new items fell from 2,003 to 887, nearly all of them repair products, finishes and names, and on used ones from 5,090 to 4,791. A change to these rules bumps `CLASSIFY_RULES`, so saved listings are read again at startup.

Each has a source and a confidence, like claims. They feed ranking, and "for parts", damaged and scam-flagged listings are left out of comparables.

### 7.7 eBay data rules

- **Production keys only.** The eBay source refuses sandbox keys with a clear message. The sandbox has almost no real listings, so it would fail silently otherwise.
- **Never store eBay member data**: no seller usernames, seller IDs or feedback profiles. This keeps Dealscope eligible for eBay's Marketplace Account Deletion **exemption**, which each person applies for when creating production keys. The README walks through it.
- **License terms (checked December 2026, eBay API License Agreement):**
  - Displayed eBay **listing data may be at most 6 hours old**; other eBay content at most 24 hours (§8.1(c)). Otherwise show its age.
  - Delete eBay content once it's no longer public on eBay (§8.1(b)), and keep copies only as long as needed (§3.1, §9.7).
  - eBay owns content "derived" from its content (§5).
  - Don't use eBay content to train algorithms or "conduct machine learning" (§9.10).
  - Don't use it "to suggest or model prices" (§9.5). This is most likely aimed at pricing eBay listings, but it's ambiguous for our use.
  - In a "Public Display", eBay content can't be mixed with non-eBay content (§8.1(b)). "Public Display" isn't defined.
  - Restricted APIs (pricing and sales data, which almost certainly includes Marketplace Insights) can't be fed into an AI tool eBay doesn't license, without written consent (§8.5).
- **What this means in Dealscope:**
  - **eBay listings and asking prices** are cached at most 6 hours, purged when the listing ends, and never kept as long-term price history. An eBay listing a search found counts in a product's live market (§8.2) only while its sighting is under 6 hours old (an older one can still show that a second seller asks about the same, §8.2 "Outliers", as a results page compares its own rows whatever their age); an eBay search's asking prices are stored only as the summary they're part of. The listings behind it stay in memory for the same 6 hours, never on disk, so a change to the market or the catalog doesn't need another search.
  - **Mixed into the results.** The owner read §8.1(b) and decided in December 2026 that an invite-only, signed-in instance isn't a "Public Display", so eBay rows sit in the same table as other sources. Each is labelled with its source and how it's sold.
    - **Auction:** its bid count and time left, and "usually ~$X" when the product's comparable price is known.
    - **Buy It Now** and **Best Offer** as badges.
    - **An auction-only listing's price** is its current bid. It's labelled "current bid", and its bid counts toward the score only over its last 24 hours (§11). It's left out of the other results' price baseline.
    - **"Auctions ending soon (N)"** among a search's filters shows only auctions still running, soonest-ending first.
- **Sources filter:** with results from more than one site, a search's filter bar has a checkbox per source with its count ("Facebook (12)", "eBay (40)"), all on. Unticked sources are left out of the view; it filters the loaded rows, and is remembered per search while you browse.
    - **Revisit** this if an instance is ever opened to the public.
  - **The catalog stores plain product facts only:** product names (eBay's product title, shortened, when there is one: a plain product fact, like a part number), lines, part numbers, barcodes and the names sellers use. Support counts are used **in memory** during mining and never persisted; prices aren't used at all. This is the "facts-only" reading, **decided December 2026**.
  - Mining is statistical voting over facts, not model training. Keep it simple and explainable so it stays clearly on the right side of license §9.10.
  - **Optional:** email eBay to ask about Insights access, AI use, the derived catalog, and the §9.5 price question, all at once.
- Item details are fetched sparingly, about 100 per sample, well within the Browse API's daily call limit, and through the shared request budget (§12).
- **No scraping of eBay pages**, including the sold-listings page. It returns 403 to programs, eBay's user agreement prohibits scrapers, and getting around it breaks §2.6. Sold prices come from §8's legitimate sources, including what people report (§7.9).

### 7.8 Spike findings (December 2026)

| | Garmin Fenix | Sony a7 | Canon R6 |
|---|---|---|---|
| eBay Model field present | 83% | 97% | 100% |
| Different spellings of it | 57 | 68 | 23 |
| Model field agrees with the title, normalized | — | 94% | 88% |
| MPN present | 53% | 49% | 37% |
| MPN groups agree on the model | yes | yes (14/14, 14/14) | yes (11/12) |
| What set products apart | size, display, lens (in titles) | body vs kit (titles only) | body vs kit |
| In the right eBay category | 92% | 97% | 100% |

Prices clustered tightly by product, for example: Fenix 8 51mm Solar Sapphire used ~$558; a7 II used body ~$385 vs kit ~$500; R6 body ~$1,149 vs R6 Mark II body ~$1,695. The sample scripts and raw data are throwaway; keep only these findings, and don't commit eBay data.

### 7.9 Market observations and product notes

People know things about the market that no API provides. Dealscope records them as structured, attributed facts. Most arrive through Claude: you paste a screenshot (eBay sold results, Terapeak, Mercari, a forum post, a text from a friend) or just say something like "I'm seeing these sell as low as $120". Claude extracts the facts, maps them to catalog products (or a product's whole line), **shows you what it understood, and saves only after you confirm**. The UI has the same forms for typing them in yourself. Dealscope stores the extracted facts, not the screenshots.

**Group 1: price signals** (`market_observations`)

| Kind | Example | Used for |
|---|---|---|
| `sold` | "14 sold Nov 20 – Dec 10, median $540" | reported-sale comparables, and calibrating the estimate (§8) |
| `offer_accepted` | "seller took $450, asking was $520" | typical negotiation room per category, which drives **suggested offers** |
| `retail` | "Garmin has it at $649 this week" | the **ceiling**: used isn't a deal near the new price, and retail sales pull used estimates down |
| `asking_elsewhere` | "Mercari has three at $560–600" | more asking data, labeled by site |
| `trade_in` | "Garmin trade-in gives $200" | a **floor** |
| `bound` (low / high) | "sells as low as $120" | widens the expected range, so a $130 listing isn't flagged as a likely scam |

**Group 2: supply, demand and timing** (`market_observations`)

| Kind | Example | Used for |
|---|---|---|
| `velocity` | "under $500 these go within a day" | urgency in `find_deals` ("priced to go"); checked against Dealscope's own disappearance times |
| `supply` | "tons of 47mms listed lately" | patience ("your target is realistic") |
| `event` | "Fenix 9 announced", "prices dip after Christmas" | timing advice ("prices likely to drop, consider waiting"); expires after the event window |
| `regional` | "cheaper in the Inland Empire than LA" | a hint to widen the radius or move a search's location |

**Group 3: product knowledge** (`model_notes`, shared per catalog product)

| Kind | Example | Used for |
|---|---|---|
| `identify` | "the Pro has a flashlight and an LTE icon" | hints Claude uses on photos and descriptions to resolve "likely" and disputed listings |
| `issue` | "a7 III over 100k shutter clicks is worth less", "early Fenix 6 screens delaminate" | condition signals, plus **questions to ask the seller**, shown in the drawer and by Claude |
| `value_factor` | "box and charger add ~$30", "carrier-locked phones go for less" | value adjustments for bundles and missing pieces |
| `scam_pattern` | "fake Fenix 8s from new FB accounts with stock photos, ~$150" | scam warnings on matching listings, alongside outlier detection |

**Group 4: seller notes** (personal, never shared)

"Relists the same item weekly", "looks like a dealer", "no-showed me". These are about private individuals, so they stay **personal notes attached to the listing**. They're never shared with friends and never built into a profile of a person.

**Structured parts that rules act on** (everything else is text for people and Claude):
- `scam_pattern`: any of `{"price_below": 250, "sources": ["facebook"], "words": ["stock photo"]}`; every criterion given must match, and a note with none matches nothing.
- `issue`: an optional `{"question": "Any bubbling under the screen?"}`; otherwise the note itself becomes "Ask about: …".

**Rules for every observation and note:**
- **Provenance:** who reported it, the source label ("eBay sold, screenshot", "Mercari", "Sam's purchase"), the evidence text, and when.
- **Confidence:** lower for an offhand statement than for 14 sales read from a screenshot.
- **Scope:** a catalog product, the product's whole line (`scope: line`, "Fenix 8s go for about $600"), or a single listing.
- **Ageing:** price and market observations lose weight over time (half weight after 60 days by default) and drop out of calculations once stale (after 240 days, four half-lives). A sale's age counts from the end of its period, if it has one. Events expire after their window. Model notes don't expire but can be retired.
- **Sharing:** groups 1–3 are shared by default and labeled "reported by Sam"; any single item can be marked private. Group 4 is always private.
- **Editing:** whoever reported it, or the owner, can edit or delete it. Everything goes through the activity log with undo.
- **Claude never invents figures or facts,** and asks when a product, size or condition is ambiguous.

## 8. Comparables and the estimated sale price

Comparables are computed **per product**, and split by condition (used vs new). Every number Dealscope shows says which kind it is, how many data points it rests on, and how old they are.

### 8.1 Sources, strongest first

| Source | What it is | Availability |
|---|---|---|
| `local_sold` | Last price of local listings **confirmed gone**, weighted up when price drops came first or someone gave "already sold" feedback. eBay listings never count: they aren't kept as price history (§7.7), and an ended eBay listing is as often unsold as sold. Nor does one posted again, or seen since on another site; an item gone from two sites is one sale (§8.2). To keep a price you paid, record it as a market observation | Dealscope's own data; kept while the listing is (§5.3); sparse at first |
| `reported_sold` | `sold` and `offer_accepted` observations people reported (§7.9) | As people add them; ages out |
| `estimated` | **Estimated sale price**, calibrated from the live market's asking prices (§8.2) | From day one: the listings Dealscope found, topped up from eBay when they're few |
| `market` | **Live listings Dealscope found** of the product, on every marketplace and from anyone's searches: seen in the last 30 days, the same span a search keeps its link to a listing (an eBay one in the last 6 hours, §7.7), not gone, not an auction's bid. A product is a product wherever it's listed, so a $35 battery is priced alike on Facebook, OfferUp or eBay (the owner's call, December 2026) | Dealscope's own data, as searches find it |
| `ebay_asking` | Live active eBay listings through the Browse API, **only to add to the market** when it has fewer than 10 listings of the product | Production keys; **cached at most 6 hours**; never stored as history (§7.7). Fetched again when expired: when listings priced by them are shown (results, a want's matches, a listing, the context, `find_deals`), after a want's scheduled runs, and by `get_comparables`. Fetched again before that when the live market changed since (a listing found, repriced or gone), so a search's finds count when they're next shown; dropped when a claim moves a listing into or out of the product |
| `bounds` | `retail` (ceiling), `trade_in` (floor), reported low and high bounds | As reported |
| `ebay_sold` | Marketplace Insights | **Treated as unavailable.** It's limited release and partner-only, and as a Restricted API it couldn't be passed to Claude anyway. The slot stays behind a capability check. |

Ranking uses the strongest source with enough data for that product (5 points by default) and says which one it used. At each level (the product, then its line), local sales, reported sales and the estimate are tried in that order. A local sale counts 1.5 when its price dropped first or someone said it sold. Private observations count only for whoever recorded them.

**Each product is priced on its own:** the Fenix 8 51mm AMOLED has its own comparables, and the 47mm its own. Dealscope doesn't store or apply "price effects" between products.

**When a product has too little data**, Dealscope falls back to its whole line's real sales, and **says so and lowers the confidence**: "based on all Garmin Fenix 8 products (6 reported sales); only 1 sale of this one". A line's range is never presented as the product's own. The product's own estimate (from its asking prices) comes before its line's sales.

**A want for one product** has that product's comparables; a want for several products or a whole line has no single price, and says so.

### 8.2 The estimated sale price

Real sales are too sparse at first, but asking prices are plentiful. The estimate:
1. **Uses the lower part of the asking range,** roughly the 25th–40th percentile of the live market's asking prices after clean-up. The market is the product's live listings Dealscope found, on every marketplace (`marketListings`); with 10 or more (`MARKET_ENOUGH`) they're the whole sample, and no eBay search is made. With fewer, two fixed-price eBay searches add to them: the product's search and its part number as sellers write it, since many titles give only one of the two, each listing counted once and an eBay listing Dealscope already has not counted again; the summary of the two together is cached for 6 hours (§7.7). eBay's prices only fill the market up: together they count as at most 2.5 listings for each one it's short of 10 (`fillRoom`, `FILL_PER_MISSING`), so as 20 beside 2 live listings and 2.5 beside 9; beside none, or when there are fewer of them than that, they count in full. Counted in full always, they'd outvote nine live listings and all vanish at the tenth, and the estimate would jump; counted as just the missing ones, two live listings at $44 outweighed 83 eBay prices around $35. 2.5 was picked by adding live listings one at a time to real eBay prices of five product and condition pairs: no single listing moved an estimate by more than $5. They're scaled down after old listings fade (a listing's weight halves every 30 days past its first 30): most eBay listings are months old, and scaled down first, 83 of them counted as 3 instead of 8. The estimate's basis says which ("12 live listings on the marketplaces", "3 live listings on the marketplaces and 6 eBay asking prices from a search to add to them", or "9 live listings on the marketplaces and 16 eBay asking prices from a search, counted as 2.5 listings"). For either: that product exactly, never a sibling or a "one of these" listing; no accessories, no "for parts", and no multi-packs: a "2 Pack", "Pack of 2" or "Pair" titled with the product's part number is two of it, so it's left out unless the product itself is a pack of that many, as its name or its seller names say ("2 pk": eBay's catalogue title for a 2-pack doesn't always). A 2-pack's listing that gives no count is the 2-pack (`listingUnits`): the 2-pack's own part number, or a claim, filed it there, and a score judges its whole price; no kits or bundles: a title that gives another item's hyphenated part number ("Impact Driver 3453-20 w/ CP2.0 Battery", "+ Charger 48-59-2401") is a kit, priced as the bundle, so it's left out, though a seller's prefix on the product's own number ("MLW48-11-2420") isn't another item; local sales are filtered the same way). Well-priced items sell, so active listings lean toward the overpriced ones. The estimate is the 32nd percentile, with a range from the 25th percentile to the median. Every listing counts, including a bulk seller's many identical ones: those are real prices you can buy at today (the owner's call, December 2026). One item posted more than once counts once, by its newest sighting (`sameItems`): the same title, of four words or more, at the same price and in the same city on two local sites is a seller's one item on both, and on one site it's the item posted again when the first was last seen before the second appeared. In two cities they're two: sellers of one product pick the same plain title and round price ("Milwaukee M12 Battery Charger", $12), and by their photos 5 of 10 pairs joined without the city were different items, all 5 in two cities. An item posted with another city on each site is then listed twice, which costs less than hiding someone's listing and leaving it out of the estimate. Two up at once on one site are two for sale, so a bulk seller's still all count, and eBay's listings are never joined. A seller who posts a second identical item after selling the first looks the same as one posting it again, and counts once. A price under 30% of the median is left out, as a score treats a price far under a search's others: a placeholder ($9.99), an accessory that read as the product, or a broken unit; so is one over the median divided by 0.3, a kit or bundle that read as the product (`cleanAsking`). The basis counts only the prices kept. What an eBay search found is kept in memory for its 6 hours, with eBay's item ids, and added to the live market as it is at each look (`addFound`): a listing both have counts once, one that has left the market or is new to it changes the estimate at once, one known to be gone doesn't count, and after a catalog change what was found is sorted again (`sortFound`). None of that asks eBay again. (Until January 2027 any change to the live market or the catalog repeated the search: viewing results an hour after a run took 37 requests.) The stored summary is for after a restart, which forgets the rest. Each price is what it costs to get it, price and shipping, as a score judges a listing. For that the eBay searches carry the ZIP of whoever is looking (their home's, unless they turned "Calculate shipping to my ZIP" off), as their own searches do: without one, eBay gives no cost for shipping it works out by distance, a quarter to a half of listings in a check of five kinds of product, and those counted as shipping free, so estimates came out up to $8 low on $30 to $70 items. The ZIP isn't stored with the prices.
2. **Weights fresh listings more heavily,** using each listing's creation date: full weight up to 30 days, then half weight every further 30 days. Listings up for months are likely overpriced.
3. **Applies one calibration factor for the whole instance,** learned from every product with real sales (`local_sold` and `reported_sold`) compared against live asking prices for the same product, for example "used sales land at about 87% of the asking median". A few dozen points across all categories is enough. It's split by category once a category has 20 sales (the eBay category most of the product's asking listings are in). Reported eBay sales from screenshots are especially useful for calibration.
   - It's re-learned whenever a sale or an accepted offer is recorded, from the products that have both shared sales and fresh asking prices: the sales-weighted median of sold ÷ asking. With no such product at the moment, the old factor stands; with no shared sales left at all, it's back to 1 from no sales. It's also re-learned at startup, so a release that changes what counts as a sale takes effect at once. Private data never calibrates the instance.
   - **Before 5 sales,** the factor is 1 and the estimate says "uncalibrated" with how many there are, at low confidence. No discount is invented, and one sale (or a gone listing that ended unsold) doesn't move every estimate on the instance.
4. **Respects bounds:** never above the retail ceiling, and widened to include reported lows.
5. **Shows a range with a confidence level,** for example "est. sale price ~$520 (range $490–560; 18 live listings on the marketplaces, calibration from 34 sales)". Never a single unqualified number.

Only the calibration factor and the non-eBay inputs are stored. An eBay search's asking prices feed the estimate only as the 6-hour summary they're part of, and are discarded (§7.7).

### 8.3 Suggested offers

From the typical gap between asking and accepted prices (`offer_accepted` observations, and local listings whose price dropped before they disappeared), plus the comparable range, Dealscope suggests an opening offer: the asking price less the usual gap, no higher than the comparable, rounded to $5 ($1 under $100), and never at or above asking (then to the cent). The comparable is one product's price with shipping, so for a "2 Pack" of a single it's twice that, and a listing's shipping comes off it, since it's paid on top of the offer: at $36 plus $8.52 shipping against $30, the offer is $21. When the shipping alone costs as much as the comparable, there's no offer to suggest. The gap is the median of at least 3 examples; until then it's a stated default of 10%. A want's suggested offer is the same calculation for a typically priced listing (the asking median). For example: "listed at $560; these usually go about 12% under asking, and sold around $520: offer about $495". It's shown in the drawer, returned by `get_listing`, and used by Claude. A possible scam (§11's outlier or scam-pattern warnings) gets none: an offer reads as advice to buy it.

### 8.4 Rules

- Comps are classified with the same pipeline as listings. A 47mm doesn't pollute 51mm comps, and a kit doesn't pollute body-only comps: they're other products.
- **Excluded:** accessories; for parts, damaged or scam-flagged listings; disputed listings; listings that could be one of several products; and stale observations.
- **A multi-pack is judged per unit.** A "2 Pack" of a single product is compared with the single's comparables at half its shipped total ("$126 for 2, $63 for 1, is $0 under …"), and the scam check uses the same per-unit cost. A reported scam price or fast-selling price (§7.9) is about one product too, so a multi-pack is held to it per unit. Counts sellers write include "(2) New …", "2 New Genuine …", "2 - " before the product's own brand, "Two New …", "Two Pack" and "2 Pack3.5Ah"; a listing offering "2/4 Pack" is priced for the smaller. A count beside a size or capacity in a kit's title is of what's in it ("Starter Kit 2x 5.0Ah Batteries"), so that's one kit unless it says "kits"; "Repair Kit 2 Pack" is two.
- **Outliers stand out.** Far below the range (under 70% of its low end, or of the second-cheapest price when the estimate rests on fewer than 10; §11) is flagged as a possible scam or broken unit, unless a reported low bound covers it, or another listing of the product, seen in the last 30 days and not gone, asks within 15% of it, measured on the higher of the two shipped prices so two listings vouch for each other or neither does (`pricedLikeOthers`; eBay's count here for the 30 days too, `askedByOthers`: no price is made from them, and at 6 hours every cheap pair turned into two scams overnight): then it's what the market asks. The same title at the same price is taken for the same seller posting twice and doesn't count.

## 9. Operations and MCP parity

**Rule: anything you can do in the UI, the agent can do through MCP.**

Each operation is declared once in `src/ops/registry.ts`:

```ts
op({
  name: "mark_listing",
  summary: "Set or clear your verdict or target on a listing",
  input: MarkListingIn,          // Zod schema
  output: ListingOut,            // Zod schema
  rest: { method: "PUT", path: "/api/listings/:id/mark" },
  mcp: { tool: "listings", action: "mark" },
  permission: "member",
  writes: true,
  handler: listings.mark,
});
```

- The REST adapter registers a Hono route per operation. The MCP adapter **groups operations into a small set of tools** (§9.1), still generated from the registry.
- Every operation runs as the calling user: the session in the UI, or the token or OAuth grant over MCP. Each operation declares a permission: `member` (default) or `owner`.
- Writes record an `activity` row with the user, the actor (`user` from REST, `agent` from MCP), and which token or client it came through (`local` on loopback without sign-in). A write that doesn't touch the network runs in one transaction with its activity row.
- **REST conventions:** reads are `GET` with query parameters, typed by the operation's schema (`limit=5`, `includeHidden=true`, `fields=name,query`); writes take a JSON object; path parameters fill in ids. Refusals are 400 (with the field and why), 403, 404 (also for anything belonging to someone else), 409 (a conflict, such as a search already running) and 502 (a marketplace failed); anything unexpected is a plain 500 that's logged, never shown.
- **Parity test:** every operation is reachable through both adapters: as a REST route, and as an MCP tool or a tool action. The only REST-only exceptions are listed in one place:
  - `GET /api/image` and the static files
  - security steps that must stay with the person: signing in and out (and out of other sessions), accepting an invite or a reset link, changing a password, creating a token, and the OAuth consent screen. These aren't operations at all: they're routes of their own under `/auth` and `/oauth` (`auth/http.ts`), with OAuth's protocol endpoints and the `/.well-known` metadata.

  MCP-only operations are fine: `find_deals`, and returning photos as images (`get_listing_photos`). They declare no REST route.
- **Isolation test:** for every operation, with two users, A's call never returns or changes B's personal data. Owner operations reject members.
  - It runs both ways (a member against the owner, the owner against a member), calls each operation with A's own ids and, where it takes ids, with B's, and fails when an operation has no row in it.
  - Two things are facts, not personal data: shared market knowledge, which the owner moderates (§7.9), and change-log rows that shared facts produce for B (a price change, or a friend's claim bringing a listing into B's want, §5.1). B's existing rows must stay as they were.
- Owner operations live in a separate `admin` tool that's **only listed for owner sessions**, and is marked sensitive so clients ask before calling it.
- Tool descriptions are written for an agent, and every list operation supports `limit`, `cursor` and a compact `fields` option.

### 9.1 How MCP presents the operations

About 60 operations as 60 tools would be unwieldy for an agent: long tool lists make tool choice less reliable and cost context on every turn. So the MCP adapter presents them the way current agent-tool practice recommends: **a few task-shaped tools for the common workflows, plus one tool per resource for everything else.**

**Workflow tools**, each its own tool, because these are what conversations actually use:

| Tool | Purpose |
|---|---|
| `get_context` | Start of every conversation (§10.3) |
| `find_deals` | "Did you find anything good for me?" (§10.1) |
| `whats_changed` | Catch up since a cursor |
| `get_results` | Ranked results for a search or want (or, with neither, your marked listings), with filters |
| `get_listing` | Everything about one listing, including pricing, suggested offer and seller questions; `include_photos` returns images |
| `give_feedback` | 👍/👎 with reasons, Claude's main way to record judgments |

**Resource tools**, one per area, with an `action` parameter, generated from the registry. Each action keeps its own typed fields and validation errors: the tool's description lists every action with its fields, and each call is checked against its action's own schema. The input schema itself is one flat object (`action` plus every action's fields, each saying which actions use it), because the API that serves Claude refuses a union at the top of a tool's schema:

| Tool | Actions |
|---|---|
| `searches` | list, create, update, delete, restore, run, run_all, list_runs |
| `wants` | list, create, update, delete, run, restore, matches, from_listing, from_search |
| `listings` | details, mark, hide, unhide, add_note, delete_note, clear_feedback |
| `claims` | add, withdraw, resolve (owner) |
| `catalog` | search, get_product, lookup, find, add_product, list_new |
| `market` | add_observations, list, update, delete, add_note, list_notes, update_note, retire_note |
| `comparables` | get (for a listing, a want for one product, or a product) |
| `comparisons` | list, create, update, delete |
| `preferences` | get, update, suggest, list_suggestions, resolve_suggestion |
| `activity` | list, undo |
| `settings` | list_sources, test_source, get, update, account, list_tokens, revoke_token, list_connected_apps, revoke_connected_app |
| `admin` (owner sessions only) | users, invites, status, password reset, usage, instance settings, catalog merge, split, rename, move line, reject, restore, delete, recheck, report |

That's 17 tools for members (18 for the owner), covering every operation. `get_listing` takes `includePhotos` (with `maxPhotos` and `photoOffset`), which also runs `get_listing_photos` and returns the photos as image content.

**Design rules for the MCP surface:**
- **Descriptions are written for the model:** when to use the tool, what it returns, and one example. The server instructions (§10.3) name the workflow tools first.
- **Compact output by default.** Lists return a short summary row per item with `fields`, `limit` and `cursor`; the details come from `get_listing`. Large pages are the main cost driver for an agent.
  - `get_results` gives an assistant short rows (an operation's `brief`): what a shortlist needs, without what's empty, false or unchanged. `fields` names others, such as `scoreParts`, or `"all"`. The web UI gets every field. (January 2027: about 470 to 600 characters a listing instead of 1,250 to 1,480.)
  - eBay's listing addresses are kept without their query string, which was two thirds of their length and describes the search that found them. `var`, which picks a size or color, stays.
- **Each call's time is logged,** in milliseconds and split into database, comparables, scoring, serializing, waiting (for a marketplace or a run) and other, with the answer's size (`db/timing.ts`). The tool and action are named, never what was asked.
- **Errors explain how to fix the call** ("unknown product; use `catalog` with action `lookup`"), so the agent can recover by itself.
- **Tool annotations** mark read-only vs destructive tools (`readOnlyHint`, `destructiveHint`), so clients can auto-approve reads and ask before deletes. They're derived from the tool's operations: read-only when none writes; destructive when one deletes, retires, rejects, merges, splits, revokes, clears, withdraws or undoes, and always for `admin`; `openWorldHint` when one waits on the marketplaces.
- **Operation names in descriptions** are shown the way Claude sees them ("`catalog` → `get_product`"), translated by the adapter.
- **The tool list depends on who's signed in.** `admin` appears only for the owner.
- **Measure, then adjust.** A small eval set of realistic requests ("anything good?", "I want a Fenix 8 51mm under $600", "here's a screenshot of sold prices", "hide the bands in my garmin search") checks that Claude picks the right tools. Promote a resource action to its own workflow tool if Claude often misses it.

**Naming:** elsewhere in this plan, operation names such as `add_claim`, `create_want` or `add_market_observations` refer to registry operations. Over MCP they're the matching tool and action (`claims` → `add`, `wants` → `create`, `market` → `add_observations`). The workflow tools keep their own names.

Clients like Claude Code increasingly load tool definitions on demand, which makes large tool sets cheaper than they used to be. The grouping still helps tool choice and keeps the surface understandable for people.

### 9.2 Operations (UI and MCP)

| Area | Operations |
|---|---|
| Context | `get_context`: preferences, wants with best matches, saved and passed listings with notes, targets, recent searches with counts, source health, pending suggestions |
| Searches | `list_searches`, `create_search` (saved or scratch), `update_search` (rename, query, params, schedule, archive, promote scratch), `delete_search`, `restore_search` (an archived search: runs again, and now), `run_search`, `run_all`, `list_runs` |
| Results | `get_results` (a search, a want, or neither: the listings you marked, for the Saved view), with filters (`new_only`, `dropped_only`, `hide_passed`, `hide_too_much`, `saved_only`, `include_hidden`, `include_gone`; hidden and gone listings are left out unless asked for), sort (score, price ↑↓, biggest drop), `group_by_product`, `limit`, `cursor`, `fields` |
| Wants | `list_wants` (each with its match counts by level; archived ones only when asked, with their snapshot), `create_want` (`productIds`, any of which will do, or `lineId` for a whole line, or `spec` in plain words, or a temporary want with a text filter), `update_want` (products, line, target, status, generated queries, schedule), `delete_want`, `run_want`, `restore_want` (an archived want: queries regenerated, then run), `get_want_matches` (by level), `want_from_listing` (its product, some of its candidates, or `wholeLine`), `want_from_search` (a scratch search's words become a want; §7.1) |
| Listings | `get_listing` (history, checks, notes, marks, classification with claims and disputes, condition signals, feedback including friend warnings, want matches, comparable range), `get_listing_details` (fetches if stale), `mark_listing`, `hide_listing` / `unhide_listing`, `mark_wrong_product` / `unmark_wrong_product` (per search, §7.5), `add_note`, `delete_note` |
| Feedback and claims | `give_feedback` (👍/👎 plus reasons), `clear_feedback`, `add_claim` (which product a listing is, with evidence), `add_claims` (the same claim about up to 200 listings with one piece of evidence, one undoable action: bulk pruning with model `none`), `withdraw_claim`, `resolve_attribute` (owner) |
| Market knowledge | `add_market_observations` (one or many), `list_market_observations`, `update_market_observation`, `delete_market_observation`, `add_model_note`, `list_model_notes`, `update_model_note`, `retire_model_note` |
| Catalog and comps | `search_catalog` (products with their line, by name, line, seller name or part number; every word somewhere, in any order), `get_product` (line, part numbers, barcodes, seller names, status, listings), `request_catalog_lookup` (mine a phrase now), `find_product` (exact, by part number or by the name it was added under), `add_product` (by hand, when a lookup learned nothing: brand, name, line, part number), `list_new_models`, `reject_model` (owner), `list_rejected_models` / `restore_model` (owner: rejected products stay listed on the Catalog page, with Restore), `delete_model` (owner: forget a product for good; refused while wants or price notes use it), `recheck_listings` (owner: re-check every listing against the catalog now), `merge_models` (owner), `split_model` (owner, by part number), `rename_product` (owner; listings are sorted again, since a name is how titles match a product; the same name changes and logs nothing), `move_product_line` (owner), `catalog_report` (owner), `get_comparables` (for a listing, a want for one product, or a product: sources, estimated sale price, bounds, suggested offer; with no range, a note saying what there is and what it takes) |
| Agent | `find_deals` (MCP), `get_listing_photos` (MCP, through `get_listing` with `includePhotos`; returns image content). Claude's judgments use `give_feedback` and `add_claim`. |
| Comparisons | `list_comparisons`, `create_comparison`, `update_comparison` (add or remove items, notes, rename), `delete_comparison` |
| Changes | `whats_changed` (since a cursor; returns the new cursor) |
| Preferences | `get_preferences`, `update_preferences` (replace or append), `suggest_preference`, `list_suggestions`, `resolve_suggestion` |
| Activity | `list_activity` (each row says whether undo can take it back now: not when a later change to the same thing stands), `undo` |
| Sources and settings | `list_sources` (with each source's settings schema), `test_source` (one small search with your settings, nothing saved; a success clears a blocked source, a failure isn't counted), `get_settings`, `update_settings` (home location as a city or ZIP, radius, per-source settings, default schedule), `find_places` (city or ZIP autocomplete), `list_craigslist_regions` (nearest first) |
| Account | `get_account`, `list_tokens`, `revoke_token`, `list_connected_apps`, `revoke_connected_app` (creating tokens and changing passwords are UI-only) |
| Admin (owner) | `list_users`, `create_invite`, `list_invites`, `revoke_invite`, `set_user_status` (disable or enable), `create_password_reset`, `get_usage`, `get_instance_settings`, `update_instance_settings` (sources, source limits, rate limits, quotas, trusted hosts, ranking weights; never secrets) |

## 10. The agent

### 10.1 "Did you find anything good for me?"

When you ask, Claude calls **`find_deals`** once. Server-side, it:
1. starts refreshing active wants and saved searches whose last run is older than a threshold (default 2 h), the oldest first, **behind the answer**: it answers at once from the listings already found, says when the least recently run search last ran (`asOf`) and which are running now (`refreshing`). What those runs find comes after the saved cursor, so it's news for the next call. They go with the scheduled runs, at their pace (§12): a site that's had its share of requests this hour is left out of a run (`without`) while the others are searched, and goes first to the searches that have gone without it longest. A search waits (`notRefreshed`) only when no other site is left for it. With `wait: true` it runs them first, two at a time, and stops starting new ones after about a minute (until January 2027 it always waited, one search after another: 35 seconds for five)
2. collects candidates: new or likely want matches, new and dropped listings, top-ranked listings Claude hasn't given feedback on, targets met. It excludes passed, gone, thumbs-downed and scam-flagged listings (flagged by you, by your assistant, or by Dealscope's own warnings, §11: far below the comparable range, a scam pattern, look-alike letters), whatever the news about them, and from a search the ones marked the wrong product for it, and marks friend warnings.
3. attaches each candidate's comparable range, want match level and score reasons
4. returns a compact shortlist, plus the new change-log cursor. Candidates are chosen wants first and then broad searches. Of those chosen, the ones with a judged price are listed first: one with comparable prices, or that meets your target. The others follow, and their `why` says "price not judged: no comparable prices for it yet" (until January 2027 a $14 thumbstick kit was listed as a deal because it was cheap next to a search's consoles). Each want or search gives its first 5 candidates first, so one busy want can't fill the list; under the limit (at most 50), the rest fill up in the same order, and `more` counts what didn't fit. An item on two sites, or posted again, is listed once (§8.2), and `why` names the other site

What counts as news is what the change log says happened since Claude last asked (the cursor in `agent_state`), so nothing is reported twice. The best few listings in each saved search that Claude hasn't given feedback on keep coming back until it does.

Claude then fetches details and photos only for promising candidates, resolves "likely" matches, records its take with `give_feedback` and any facts with `add_claim` (with evidence), and answers. The MCP server **instructions** describe this routine.

### 10.2 Starting a product search from chat

"I want a Fenix 8 51mm AMOLED under $600" → Claude finds the product with `search_catalog` (by name or part number). If it's missing, it calls `request_catalog_lookup`, which mines eBay for it. Then Claude calls `create_want` with its `productIds` (several when any of them will do; `lineId` for "any Fenix 8") → Dealscope generates the queries, runs them, and matches the whole shared listing pool → Claude reports the matches and the comparable range. If the product still can't be found, Claude creates a temporary want with a text filter and says so. The want shows up in the UI sidebar, marked "created by Claude".

### 10.3 Instructions text

The MCP server's instructions text should tell the agent to:
- Call `get_context` once per conversation before answering shopping questions.
- For "anything good?", use `find_deals`.
- Follow the preferences, and skip passed and gone listings unless asked.
- Prefer existing searches and wants over creating near-duplicates. Use scratch searches to explore.
- Turn a specific product request into a want, not a broad search.
- Explain scores using `reasons`, and say which kind of comparable a price is judged against: sold, asking or local gone.
- Record judgments with `give_feedback` (reasons, not just a vote), product facts with `add_claim` plus the evidence you saw, listing-specific thoughts with `add_note`, and "too much" verdicts with `mark_listing`.
- When a product isn't in the catalog, use `request_catalog_lookup`. Use `add_product` only when that learned nothing and the user named the product. Never invent products or part numbers.
- When the user shares a screenshot or a statement about the market (sold prices, offers, retail sales, how fast things sell, known issues, scams), extract the facts, map them to catalog products (or a product's whole line), **show what you understood and save only after the user confirms**, using `add_market_observations` or `add_model_note`. Never invent figures.
- When presenting a listing, include the suggested offer, the questions to ask the seller (from `issue` notes), timing advice from active `event` observations, and any scam-pattern warnings.
- Seller-specific remarks go in personal notes with topic `seller`, never in shared observations.
- Resolve "likely" and disputed listings by reading details and photos, then add evidence-backed claims.
- Propose lasting taste changes with `suggest_preference` rather than editing preferences silently, unless you say it directly.
- Store the `whats_changed` cursor in `agent_state` (handled by `find_deals`).

### 10.4 Guardrails

- Each person's agent acts only as that person, and sees only their data plus the shared facts.
- The agent can hide, mark, give feedback, add claims and archive, all through the activity log with undo.
- It can delete only its own scratch searches. Deleting saved searches or wants requires you, in the UI or by asking explicitly.
- Claude's feedback and claims affect ranking only through visible reasons ("Your assistant: likely 47mm, not 51mm"). They never act silently.
- A member's agent can't merge, split, rename, move or reject catalog products; those are owner operations. The owner's own Claude sees them in the `admin` tool, which is marked destructive so clients ask first, and the instructions say to use it only when the owner asks.

### 10.5 Photos

`get_listing_photos` returns cached photos as MCP image content, a few per call (4 by default, at most 8), so Claude can check condition, lens type, size or model. They aren't resized: that would need an image codec, and there are no native add-ons. Photos over 3.5 MB are skipped and named. Without fetched details there's only the thumbnail, and the result says to fetch the details first.

## 11. Ranking

Ranking is one pure function, `rank(listing, observations, classification, condition_signals, comps, marks, feedback, friend_warnings, want_match, context) -> Score(value, base, reasons[], warnings[])`. It has no I/O, takes its weights as an argument (the default set lives with it and carries a version; the owner overrides any weight in the `[ranking]` table of `config.toml`, through `update_instance_settings`), and returns warnings separately from reasons.

**Base deal score, 0–100:**
- relevance to the query (title similarity, model-token match). In a want's view, which has no query, the title is matched against what the want is for: its products' names, else its line's, else its words (not its searches, which are broad on purpose); only where there's neither (your saved listings, `get_listing`) is relevance a flat part ("no search words to match").
- **price against comparables** (§8): the strongest available source for the listing's product (or its line) and condition, from local sales down to the estimated sale price. Without any, compare against the other results in the search, and say so.
- **A low price only counts as much as Dealscope knows what the item is.** A known product gets the price's whole swing from neutral. "One of these products" is compared with the middle of their typical prices and gets half the swing (`candidatesPriceShare`), "counting 50%: one of several products". Priced under 70% of the cheapest of them (`candidatesFloorShare`), it earns the outlier's points instead, "likely another item, a part or a broken unit", without being called a possible scam: a $10 charger read as one of the M12 batteries isn't a bargain. A listing of unknown product, in a search, gets the share its title matches the search; without a search (a want, your saved listings) its price isn't judged ("not judged: the product isn't known"), since what it'd be compared with is too mixed: a $20 charger in a want for a battery isn't half price.
- **Cheap parts don't outrank the item** (`readPrices`, in `domain/peers.ts`). Without a comparable, a price is compared with the middle of the other results. But a search often brings several kinds of things: until January 2027 the first 25 results for "ps5" had no console and for "bob duallie stroller" no stroller, because next to those a $40 game or a $15 inner tube looked like a bargain. So when the results are of several kinds, their titles and prices first say which:
  - **What's sold for the item:** the word right before "for" in two titles or more ("Inner Tube for BOB Duallie", "Adapter for Graco Car Seats") names a part, and so it does in titles without the "for" ("BOB Duallie Snack Tray"), up to what comes "with" the item. Not when such titles cost at least 60% of what the item does: then it's another name for it ("Tail Light Assembly"). A part's price isn't compared; a cheap one earns nothing for it, with the reason "not compared with the other results: the title says “tray”, which these sell for the item".
  - **What the search is for, when that goes with something:** a battery "for" a vacuum or a console "with" controller, in two titles or more, means "dyson v10 battery" and "ps5 controller" are compared with the titles that name the battery or the controller.
  - **Two kinds that only prices tell apart** (consoles and games): when the upper quartile is at least twice the lower one, the prices are split where the two groups are closest within themselves (`dearerFrom`), and the dearer group, when it's at least a fifth of them, gives the typical price. What's for the item by its phrasing ("Headset for PS5", in three results or more) must bear that out: it costs less than 60% of the dearer ones, and the cheaper ones cost less than eight times as much as it does. So in "canon eos r6" the $1,100 R6 isn't taken for a part of the $2,300 Mark II. A lower price then counts as far as the result is likely to be one of the dearer kind (`twoKinds`), which three things say together, as odds: how many of the results are; how it's worded; and how near its price is to what each kind costs. At first the prices alone sort the results, at half the typical price, but the cheap whole ones then teach that what the item is called ("tilt-head") is said of cheap things, so each result is sorted again by what that gives, and the words are learned from that. A word counts as if it were in four more titles, spread as all titles are, so one cheap "vintage" mixer says little and a word that nearly only cheap ones have ("hand") a lot. Words that no other title has count too: games have names of their own, consoles hardly, so a power supply at $315 isn't a cheap PS5. A part's name in the title counts heavily against it up to half the typical price, and less from there to none at the typical price, as a part costs less than the item; not after a number, which says what the item has ("2 Seat", "3 Attachments"). Surely one of the dearer, a lower price counts for 80% of what it would (`variedPriceShare`; over the typical one 40%, `variedOverShare`, since a dearer one is often a better one). Surely not, it earns an outlier's points at most, and less the cheaper it is. In between it's in proportion, and the reason gives the share ("counting 63%: prices vary a lot, so as far as it's likely one of the dearer ones"). Under half the typical price and less than one in three likely, it's "priced and worded like the cheaper of these results: likely a part or another kind of item". An auction's bid says nothing of what it is.
  - **Few of the item among many parts:** the item costs more than what's sold for it. When the typical price found says otherwise ($27 in "bob duallie stroller", where organizers and adapters for it cost $45), those results are mostly parts that don't say so, like buckles and hinges. The item's price is then the median of the ones that cost more, if there are three or more and they cost at least twice as much.
  - **Only where kinds mix:** at least 8% of the results that match the search well must be accessories or parts, or 3% where the prices are of two kinds as well, and there must be 8 prices. Otherwise nothing changes, so a cheap table, couch or bike stays on top of its search however much those vary.
  - Measured on what the app fetches for a search (100 eBay results, one page of OfferUp and Craigslist), in 11 live searches with two kinds: the right ones in the first 25 went from 111 of 275 without this to 220: 0 to 21 consoles in "ps5", 0 to 21 in "nintendo switch", 5 to 22 robots in "roomba" and 0 to 14 strollers, which is nearly all there were. In 12 other searches it wasn't made with, only parts fell by 5 points or more. (Beta.43 was measured on twice as many eBay results, which hid two faults: with six strollers among 140 accessories, the accessories came first; and with just under 8% of accessories, "ps5" had no console in the first 25.) **Known limits:** dear things that go with the item, worded like it (a headset at $470 or a graded game at $280 in "ps5", a storage card in "xbox series x"), stay among the consoles, and a very cheap whole one may be taken for a part: a $100 stroller, or a plain "Vintage KitchenAid Mixer" at $100, which scores about 40.
- condition and shipping: free shipping adds a little, and a price comparison uses the shipped total when the site gave a shipping cost. Results and `get_listing` show `shipping` (0 is free, null unknown or local pickup).
- accessory or model mismatch penalties. A **model mismatch** is a title that's a different model than the query names. The word right before a model number is its product line ("fenix" in "fenix 8"; only words of three or more letters), and a title without it is a different product ("Instinct 2s", "eTrex 20", "Garmin watch" for "fenix 8"). Written apart, run together or in the plural it's the same name ("Quiet Comfort 35" for "quietcomfort 35", "Monitors" for "monitor 27"); a number right before a plural is a count ("2 Monitors"). (In a live search for "monitors 27", 173 of 196 titles were marked as another product until December 2026, because they say "Monitor".) **A name of two words needs both when the second is another model's edition:** "iPhone 18 Pro Max" isn't the "macbook pro 14" (`familySearched`). The first word is part of the name when at least 40% of the results that have it have one same word before it ("Apple MacBook"; in 87 live searches 49% and up, and at most 33% for makers and words sellers leave out, as in "DJI Mavic 3" and "Air Jordan 4"), and a title is another product when it lacks that word and has the second one only right after another short number. **A generation right after the name is its number:** "AirPods 4th Generation" and "AirPods Gen 4" are the "airpods 4", and "Kindle Paperwhite 10th Gen" isn't the "kindle paperwhite 11" (`byGeneration`). So are several ("12th/11th Gen"), one after the name's year or size ("Paperwhite 2022 11th Gen", "iPad 10.2 9th Gen"), and one before the name ("9th Gen iPad"). Further on it may be another part's ("Surface Pro 7 i7 11th Gen"). **So is a Roman numeral there:** "Final Fantasy VII" is the "final fantasy 7", and "Rocky III" isn't the "rocky 2" (`byNumeral`); an "I" or "X" on its own counts only when that number was searched for ("Air Jordan X Off-White"). (Until December 2026, 55 of 191 live titles for "final fantasy 7" and 38 of 173 for "the last of us part 2" were "not stated".) A name numbered so has no other number further on: the 2 of "Rocky III / Rocky IV (2 DVD Set)" counts discs, and "Grand Theft Auto VI - PlayStation 5" isn't the "grand theft auto 5" (`inNumerals`; 20 of 186 live titles there). **A word that only says a number follows may be written another way or left out** (`byNumbering`): part, volume, season, series, episode, chapter, issue and number. "Kill Bill Vol. 2" is the "kill bill volume 2", and "The Last of Us 2" the "the last of us part 2". (Until December 2026, 47 right titles of 189 for "kill bill volume 2" were a different product.) Its number may be a word or a place ("Volume Two", "The Complete Second Season"; `numbersOf`), and a set's discs aren't it: "Third Season (2 DVD Set)" isn't the second. Left out, the two words before it must be the search's: "Apple Watch 9" is the "apple watch series 9", "Galaxy Watch 9" isn't. (Until December 2026, 146 of 189 live titles for "airpods pro 2" were "not stated" for this, and 64 of 186 for "kindle paperwhite 11" were marked as another model.) **A range has every model or size in it:** "iPhone 13-16 Case" is for the "iphone 15", and a 32" to 75" TV mount for a 65" (`modelRange`, `sizeRange`; sizes in inches only, since a 24-70mm lens isn't a 50mm). So has a list of inches that go up or down ("Case for MacBook Pro 13 14 16 inch"; `listedInInches`), a list with one unit ("128/256/512GB"; `slashedSizes`), and a range of years ("2005-2015" or "05-15" for a 2015; `yearRange`). A year in the search is never contradicted, only not stated, and a range or list of inches without the size is another size. A range in millimetres that ends at the size counts as that size ("16-50mm" for "50mm"): it's another lens, but in a live search for "50mm hose clamp" 87 of 150 titles gave the clamp's own range so, and nothing in the wording tells them apart. A size may have a letter or two on it ("RF50mm"). **A maker and a code with letters say enough without it:** "Canon R6" is the "canon eos r6", because local sellers often leave the line out. The maker must come right before the code: "Apple MacBook Air M4" isn't the "apple ipad m4". Makers are the search's own words before the line and, for a search without one ("galaxy s24"), the word that at least 40% of its results have right before the line, from 5 results that name it (`makersSearchedFor`; in 20 live searches it was 53% and up for makers, and at most 11% where the line is the maker, as in "audi s4", so "Galaxy S4" stays a different product there). A bare number isn't enough ("Garmin 8"). **A name's short form is the name:** "PS5" is the "playstation 5" and the other way round, learned from the search's own results and never from a list (`shortNameSearched`). The short form is two to four letters of the name in order, starting with its first, before the same number; at least 20% of the titles with the full name and number must give it too, from 5 such titles. (In 33 live searches it was 47% to 84% for "PS5", "PS4" and "QC35", and at most 5% for anything else, like "M3" for the "Mavic 3".) Each title is then read with both, so "Dock for PS5" is still an accessory and "PS4" another number, and so is the search (`withFullName`): in "ps5", a title with neither name is a different product, as it is in "playstation 5". **A count isn't a model number** (`onlyCounts`), and neither is a price ("$5") or a percentage ("93% Battery"). A number before a plural counts something when the name has its own number ("PlayStation 4 + 5 Games"), and so does one with a hyphen ("Spider-Man 3 Blu-ray 2-Disc") or after "buy", "lot of" or "size" then ("Air Jordan 5 Size 11"), or when it's four or more words from the name ("Mavic Pro 4K Drone Combo 3 Batteries" for "mavic 3", which then isn't stated); nearer, it may be the model ("Jordan Retro 4 Shoes"). "Size 11" and "Qty 2" never give a model, wherever they stand, and "Men's 11" and "US 11" don't when the name has another number or is four or more words away. Nor does a list of sizes ("Sizes 9, 10, 11", "Sizes 7-11"), or a last word that far from a name with a number of its own, unless it's joined to another ("Air Jordan 2 High Top Leather Sneakers 11", not "Air Jordan 4 Bred + 11"). **X's on a number are no other model's** (`withoutXs`): "501XX" is the "levis 501", as "501 XX" is; not in a part number ("48-11-18XX"). **An "s" may only make a number plural** (`numbersInPlural`): "Jordan 11s" are the "air jordan 11", and an "iPhone 6s" isn't the "iphone 6". The results tell: from 40 that number the name, at most 10% have an "s" and none has a capital one among small letters. (In 6 live searches it was 14% to 45% for models, a fifth and more of them written "6S", and at most 1% for shoes. Until December 2026 all 194 live titles in "jordan 11s" were another model.) **Nor is it another word's number, as the results teach** (`numberedWords`): in "grand theft auto 5", titles say "Grand Theft Auto V - PlayStation 5", so "playstation" has a number of its own and "Grand Theft Auto 6 - PlayStation 5" is another game. A word is one when at least 85% of the titles with it number it, and 5 titles number both it and the search's name (in 62 live searches 89% and up for "PlayStation", and at most 77% for what a number only often follows, like "GTA"). A word of three or more letters written onto a model number is the next word: "15pro" is "15 pro", "s24ultra" is "s24 ultra" (`gluedWord`, which the classifier uses too); one or two letters make another model ("15e", "3080ti"). A title also mismatches when it gives a model number that starts with a digit another short number after its name ("Fenix 5" or "Fenix 7s" for "fenix 8", "Pocket 4" for "pocket 4P", "A7 III" for "a7 IV"), has a code of the same shape ("M12" for "M18", "1000XM4" for "1000XM5"; a number alone isn't a shape, so a year never conflicts), or has the same code with letters after it, and maybe its own number, a sibling model ("A7R" or "A7R3" for "a7", "X100F" for "x100v"). **A code of letters and several digits is compared whole** ("WH-1000XM5", "DCD771C2", "UN55TU7000"; `codeInTitle`), however it's written: "WH1000XM5" and "1000XM5" are the "WH-1000XM5". A version written apart counts when it has its own number ("WH-1000 XM5", "DCD771 C2", "(DCD771) C2"). More letters after it are its colour, kit or region, so it's the same model, and so is a digit in front of a maker's prefix ("5KSM150PSER"): "WH-1000XM5SA", "DCD771C2" and "DCD771B" for "dcd771", "KSM150PSER" for "ksm150", "UN55TU7000FXZA". With one or two letters and a number alone it's a name, where a letter more is a sibling ("X100F" for "x100"). Another number after the same letters ("DCD794" for "dcd771c2"), other letters before the same number ("WF-1000XM5") or another generation ("WH-1000XM6", "OLED55C2" for "oled55c3") is another model; the code without its version ("DCD771" for "dcd771c2") isn't stated. (Until December 2026, 148 of 191 live titles for "kitchenaid ksm150" and 30 of 185 for "dewalt dcd771" were marked as another product, because sellers write "KSM150PS" and "DCD771C2".) A part number of digits alone (6 or more) conflicts with another of its series: as long, and with the same first half ("48-11-1840" for "48-11-1850"), unless the title gives the right one too. A letter after it is a version of the same part ("48-11-1850R"), and dots after it end it ("48-11-1840...", where a title was cut off). A code that starts with letters ("M18") isn't contradicted by a number after the word before it, which may be a brand: "Milwaukee 48-11-1865 6Ah" and "Milwaukee 8.0" just don't state it. A size in the query ("51mm") isn't a model number: a title with another size of that unit ("47mm") mismatches, with the reason "a different size: 47mm, not 51mm"; its number as a decimal states it ("XC6.0" or "6.0" for "6ah"), and so do the inches a whole size from 10 up is rounded from (14.2" for "14 inch", 54.6" for "55 inch"). **A size typed without its unit gets the one its results give it** (`withUnits`): "monitor 27" is read as "monitor 27in" when at least 5 titles, and twice as many as give the number alone, say 27" or have it in a range or list of inches ("TV mount for 32-75 inch" for a 65). (In 65 live searches it was over 3 times as many for sizes and at most 1.3 for model numbers. Until December 2026, 158 of 194 live titles for "macbook air 13" and 173 of 196 for "monitor 27" were marked as another model, because 13" isn't "13".) A model number ("gopro hero 12") and a piece of a part number ("48-11-1850") stay as they are. **A fraction is a size** (`checkMeasures`): 1/2" and "1/2-inch" are the "1/2 impact wrench" and 3/8" is a different size. (Until December 2026 1/2" was read as 2 inches, and 103 of 168 live titles there were "not stated".) So is the size of clothes a search asks for with the word "size" ("nike dunk low size 10"; `clothingSize`): "Men's 10", "US 7-12" and "Size 9, 10, 11" have it, "Size 11" and a child's "10C" are another, and a title without one doesn't state it. (65 of 200 live titles scored 0 there, because they don't say "size".) Queries without a model number ("garmin watch") never mismatch. The reason says which: "a different product", "a different model number" or "a different size". The penalty is −65, and the base is capped at 35, so a cheap older generation sinks below the model searched for. Marketplaces pad results with similar items (Facebook does this a lot), and this is what keeps those down.
- **Sizes written another way:** where the search has gigabytes, "256G" is 256GB (not "5G", a network). Where three results or more add a size up ("32GB (2x16GB)"), "16GB DDR5 x2" and "2x16GB" have the total too (`totalSearched`); two 128GB phones don't make a 256GB one, and no title says so. What a title calls the long part of what comes with an item isn't the item's size ('with Extra Long 40.9" Extension Arm').
- **Not stated:** a title that doesn't give the query's model number ("Garmin Fenix", "Garmin Fenix E", "Milwaukee 6.0 Ah battery" for "milwaukee m18 6ah") or size ("Garmin fenix 8" for "fenix 8 51mm") may be the right one, so it isn't a mismatch; it costs −20 ("model number not stated") or −8 ("size not stated"), so titles that say so rank above it. A bare decimal in the query ("milwaukee m12 3.0 battery") is a size without its unit, never a model number: the same number with a unit ("3.0Ah", "3.0 Ah") or on a code ("CP3.0") states it, another decimal ("2.0Ah") is another size, and none is "size not stated".
- **Only the first word left out** (`openingSearched`, `leftOut`): local sellers write "4070 12GB Gaming PC" for an "rtx 4070" and "501 original fit 34x32" for "levis 501 34x32". That isn't a different product when the title has every other word of the search, so it costs −10 (`nameNotStated`) with the reason "the title doesn't say “rtx”", and the base is capped at 40 (`nameNotStatedCap`), so a cheap one stays below those that say everything. It takes a search that opens with a maker or a line and its number, and how much else the title must say depends on that number. A part number or a model of three digits or more is enough ("75192", "4070"). A shorter one ("14") must have what the search has after it ("14 Pro"), and a size ("20V") may be any maker's, so there every other word of the title must be one that at least three results say of the searched one: "20V Max XR Lithium-Ion Battery" is for the "dewalt 20v battery", and "Waitley 20V Battery" and "Meike 50mm Lens" stay different products. So must every word and number in a title that lacks the part number too, which then costs the −20 above and not both. Words that say nothing of the maker ("like new", "sealed", "for sale", "2 pack") don't count against it. Not covered, because the wording can't tell: another word than the first ("GTA 5" for "grand theft auto 5", "iPhone 14 Pro" typed as "apple iphone 14 pro"), and a short number with nothing after it in the search ("15 Pro Max" for "iphone 15"). (Until January 2027 all of these scored 0 as a different product.)
- **outliers:** far below the comparable range is flagged as a possible scam or broken unit, not rewarded as a great deal. Only the product's own range counts. An estimate from fewer than 10 asking prices (`OUTLIER_MIN_ASKING`) has a shaky low end, since one of five being a 2-pack moves it, so there the listing must be under 70% of the second-cheapest price instead: the cheapest can be the listing itself. (With no warning at all under 10, a product whose eBay search found 8 one day and 10 the next would lose and regain its warnings.) Real sales always count. Another live listing of the product within 15% of the price makes it the market's price, not an outlier. Without a comparable, a price under 30% of the search's typical price (the median of the other results) is treated the same way, with "far below the other results: a placeholder price, another item, a scam or a broken unit": a $1 placeholder, or a $3 holder in a search for $60 batteries. **Where prices vary a lot, a cheap one is often just a cheaper kind,** so it must also stand out from the cheaper ones (`usualLow`, from 8 prices): 1.5 times the middle half's spread below its low end, on ratios. Otherwise it earns the same price points without the warning, with the reason "much cheaper than most of these results, whose prices vary a lot: maybe another kind of item". In live results the warning fell from 61 of 452 mountain bikes to 2 and from 12 of 72 dining tables to none, and stayed on all 6 stray items among 49 iPhone 15s. An item given away isn't one: at $0 or $1, with a title that says "free" (not "free shipping", "hands-free" or "Free People"), it's credited as the cheapest there can be, with the reason "free". A known product's own range still warns. The typical price leaves out accessories, wanted ads and $0.
- **auctions:** an eBay listing that's only an auction (no Buy It Now) has its current bid as its price. Far from its end, that says little about what it'll sell for; near the end it's close.
  - **The ramp:** the price part of the score is neutral until the last `auctionRampHours` (24 by default, an owner-adjustable weight), then counts more and more, linearly: half at 12 hours left, in full at the end. The reason says how much it counts ("an auction ending in 6h: its bid counts for 75%"). With no known end, it stays neutral. Once its end has passed the listing is gone (§5.2): it leaves results, find_deals, wants and the live market at once, not after the next run. (Until December 2026, find_deals recommended auctions that had ended the day before, "at its end: the bid counts in full".)
  - **What doesn't apply:** price drops, targets, the near-retail adjustment and the outlier warning (a low bid isn't a sign of a scam).
  - **The baseline:** its bid is left out of the other results' price baseline.
  - **The usual price:** when the listing's product has a comparable price, the score carries it, and the auction's badge says "usually ~$X".

**Adjustments** (starting values, to be tuned with use):

| Signal | Adjustment |
|---|---|
| Price drop since first seen (at least $1 and 1%) | up to +12, scaled by percent dropped |
| Too much (your feedback), target not met | −35 |
| Too much, target met | +15 |
| Passed / not interested | −50 |
| Your 👍 | +10 |
| Your 👎 | at least −40: its reasons' own adjustments when they cost more, otherwise topped up to −40. A 👎 only for "too expensive" stops counting once the price meets your target. |
| Your (or your assistant's) "wrong product for this search" | −40, then kept at most 0, in that search's results only (§7.5), so a marked listing sorts below everything not marked whatever its price; the reason says who |
| Damaged, for parts or bad condition (your feedback, or a condition signal) | −30 |
| Your "scam" | −60, plus a warning |
| Each friend's factual reason | −5, capped at −15, plus a warning ("flagged damaged by 2 people") |
| Your assistant's feedback | 👍 +6, 👎 −15, plus its reasons, treated like yours but at half weight |
| Want: match / likely / mismatch | +10 / +3 / −30 (only in that want's view and in `find_deals`) |
| Accepted preference rules | as stated in the rule, for example "−25 for 'for parts'" |
| Matches a scam-pattern note, or spells words with look-alike letters from another alphabet ("MіІwaukеe": a Latin letter right against a Cyrillic or Greek one, as counterfeits do; "α7" isn't) | −40, plus a warning |
| Near or above the retail price | −20 ("new is $649 this week") |
| Fast-selling price band (velocity observation) | +5, plus "priced to go" |
| Saved | +0. Shown first through a filter, not by inflating the score. |
| Preferences note | No automatic effect. The agent applies it. |

Every adjustment adds a human-readable reason, such as "↓ $50 (14%) since first seen", "$90 under eBay sold median (12 sales)", "below your $600 target", "flagged damaged by 2 people", or "Claude: likely 47mm, not 51mm". The score also lists how it was reached, part by part with its points: the base deal score's parts (title match, price, condition, shipping, penalties with their caps), then the adjustments. The parts always add up to the score. The UI shows that breakdown on hover over the score, and MCP returns the reasons as `reasons` and the breakdown as `scoreParts`.

**Ranked results are kept for the next call** (`services/remember.ts`), since an assistant asks for the same search several times within minutes. What's kept is the whole ranked list of a search, a want or your marked listings, per person and ranking weights; filters, sorting and paging are worked out each time.
- **A write ends it.** The database counts every write to a table results depend on, with temporary triggers on Dealscope's connection (`db/version.ts`), so a new run, mark, claim, or catalog or settings change can't be missed by code that forgets to say so. Tables that don't matter are listed there; a new table counts until it's added. Noting that a search was used doesn't count, or reading it would end it.
- **So does the clock:** after 15 minutes, or a twelfth of the time its next auction has left (at least a minute); when an auction in it ends; and when an eBay price it may have used turns 6 hours old (§7.7).
- **Ready before the next call** (`services/warm.ts`): `find_deals` sets runs and price searches going behind its answer, which change the scores after it. Once they're done, everything it reads is ranked again, then kept ranked for 2 hours after the last call, looked at every 5 minutes. On a small server that's seconds of work nobody waits for. Only the prices the runs' finds are missing are asked of eBay, as the next call would.
- Ranking itself reads each table once for all the listings, and each product's listings once for all that are priced by them (`PricingData`). `find_deals` and `get_context` rank one search at a time and let other requests in between.

## 12. Runs, the scheduler and availability

- **Scheduler:** a timer loop inside the daemon. **Off by default**, so nothing reaches the marketplaces or eBay unless someone asks; the owner turns it on with `[scheduler] enabled = true` in `config.toml` (needs a restart). While it's off, schedules can still be set and are kept, but nothing runs them, no search or want shows a next run, and the UI says the scheduler is off (`get_settings` returns `schedulerEnabled`). Background catalog lookups (§7.2) also run only while it's on.
  - Every 60 s it finds saved searches and active wants whose schedule has passed since their last run (of any status), adds ±10% jitter, and queues them, most overdue first. The jitter is fixed per search and run, so a due time doesn't move between ticks. A want counts as old as its least recently run search, and queues all its generated searches; a search that never ran is due at once. Scratch searches, archived searches and paused or found wants aren't scheduled.
  - At most one run per search at a time: asking for a search that's queued or running joins that run.
  - Runs execute one after another, or at most 2 at once overall, to stay polite. Runs someone is waiting for (UI, Claude, `find_deals` with `wait`) start before scheduled ones and those `find_deals` starts behind its answer; a waiting scheduled run that someone asks for moves up and takes their trigger.
  - After a want's scheduled runs, the eBay asking prices that top up its products' live markets are refreshed if they've expired, or were added to a market that has changed since, and it's still short of 10 listings: its products', then those of its matches and likely ones still up, most listings first, at most 10 products (one eBay request each) at a time. A line want, or one with several products, has no single price, but each of its listings is priced by its own product.
  - **Fetched on view** (decided December 2026): showing listings (`get_results`, `get_want_matches`, `get_listing`, `get_context`, `find_deals` even with `refresh: false`) first fetches the asking prices their products are priced against when they've expired, the same way, at most 10 per view, so a listing never loses its comparison just because 6 hours passed. Two views at once, or a view and `get_comparables`, share one refresh per product (two requests when its part number is searched too); a product eBay has nothing to add for isn't asked about again for 6 hours, and its old prices are dropped rather than kept as if fresh; after eBay fails (down, or the request budget used up), views don't ask for 10 minutes and the comparables say there are no asking prices. These requests count against the eBay budget as the viewer's. Without eBay keys nothing is fetched. After a restart, which may be to another release, the stored summaries are used for the rest of their 6 hours, and eBay is asked again behind the first view. A release that changes the summary's shape raises `ASKING_SHAPE`, and older rows are dropped. Prices are grouped as the owner's condition rule says: new is new, and open box, refurbished and every other grade is used, for asking prices and for the condition points in a score alike. Facebook's and Craigslist's search results don't give a condition, nor does OfferUp for some listings, so the title decides there (`conditionFromTitle`); a site's own condition (eBay's, OfferUp's when given) always wins over the title: a plain sign ("Brand New", "Sealed", "NIB", "New in box", "(New)", or "NEW" shouted in a title that isn't all capitals) is new, and "Like new", "Open box" or nothing is used. "New" that starts a title (a count may come first) is one only right before a brand the catalog knows ("New Garmin Fenix 8"; runs pass the catalog's brands to the sites' parsers): in "New Balance 990" it's part of the name. "Never used" isn't "used", and "like brand new" and "practically new" are used. A Craigslist posting's own condition, once its details are fetched, replaces it.
  - **A view waits only for products with no eBay prices at all,** and only among the 10 most of its listings are. Prices 5 hours old (`ASKING_RENEW_MS`), ones from before a restart and the remaining products are fetched behind the answer, which says so (`pricesPending`). eBay's license allows no prices over 6 hours old, so after a longer break there are none to answer with. An assistant waits at most 1.5 seconds; with many products they can take 10. Those fetched together are put to use together, so the results are ranked again once. Until then a listing whose product has no prices yet says so ("eBay's prices for it are still loading") instead of "no comparables yet", and `find_deals` says "price not judged yet". They're fetched three products at a time. The web UI waits for the missing ones however long they take.
  - **eBay's API gets up to 3 requests at once,** still at least 0.25 s apart: with one at a time, a slow answer held up every search and every price behind it. The other sites get one at a time, 1.5 s apart.
  - Each search and want shows when it next runs (`nextRunAt`).
  - **Spread out for a site that refuses fast requests** (`services/pacing.ts`): Facebook has refused requests after about 20 in an hour, and a run of 4 pages makes 5 (it asks for a token first). Runs nobody waits for don't bring the last hour over 15, which leaves one run's worth for someone who asks. That's the last 60 minutes, not the clock hour: 17 requests just before 8:00 and 16 just after are 33 in Facebook's eyes. The table keeps hour totals, so the last hour's times, one entry a minute, are kept in `source_reference`, restarts included. Where there are none yet, each hour's total counts as sent as late as it can have been, so the wait may be too long but never too short. Scheduled runs stay due for a later tick, and then search every site. Those behind `find_deals` run now without that site (source status `skipped`, so its listings aren't called missing); someone who asks for that search meanwhile gets a run with every site. A want's searches may then run in parts, the least recently run first; those run within three quarters of its interval wait for their own turn. Runs someone asks for aren't held back: the owner's budget below is their limit. Their checks on missing listings are (step 7 below): at up to 10 requests, two runs' would pass 20. The log says how many requests each run's search and its checks sent each site.
  - **Fair across users:** within each lane (runs someone waits for, then scheduled ones), the queue takes runs round-robin by user: the one served longest ago goes next, so one person's many searches can't starve the others.
  - **Shared request budget:** each source has an hourly and daily request budget for the whole instance (`hourly_requests`, `daily_requests` per source in `config.toml`; 0 means no limit), set by the owner. Every request to the site counts, retries included, whatever made it: runs, availability checks, details, source tests, lookups. The hour is the last 60 minutes, counted the same way as the pace above, and the day is the site's own where it has a daily limit (`dayZone`: eBay's resets at midnight Pacific), else UTC. **A site's own limit counts too:** when eBay answers 429, its Analytics API is asked how the Browse limit stands (that doesn't count against it), and once it's used up nothing asks eBay again until the reset it gives, restarts included (`usedUpUntil`); the keys may be used elsewhere, so Dealscope's own count can't tell. A burst (some left) is an ordinary failure, and without an answer eBay is asked again in an hour. When it's used up, the source is skipped (status `skipped`, with when it resets; it doesn't count against its health): scheduled runs wait (with no source left, the scheduler queues nothing), and runs someone asked for go on without it and say so. A request that hits the limit mid-run stops that source there. Each request is also counted for the person it was for (user 0 for background work); usage per user shows in the admin page.
  - Quotas from §4.5 are enforced when searches and wants are created or rescheduled.
  - On startup it catches up on overdue searches at a gentle pace. It never bursts: the first tick is 30 s after startup, and while 2 scheduled runs are waiting in the queue it adds no more, so at most 2 run and 2 wait; the rest stay due for later ticks.
- **Default schedule:** manual only. New searches and wants suggest every 6 h, which you can change in the UI or through MCP.
- **Run steps:**
  1. Create the run, with the next `seq`.
  2. Parse the query. Send only the positive terms to sources.
  3. Fetch from each enabled source, with paging, in isolation from the others.
  4. Normalize and dedupe within the run, by (source, listing id) only. Filter titles with the operators, and prices with the search's range (also sent to sources that take it; a listing with no price is kept). Count what each filter dropped.
  5. Upsert listings. Record each sighting: the listing's current price, shipping and newest run, a price-history row when it's new or its price or shipping changed (§5.1), and the search's link to it, with the distance to a local listing's place. A local site's run also drops the search's earlier links whose place is now beyond its radius.
  6. Classify the run's listings against the catalog and extract condition signals; suggest a catalog lookup for the query's words when at least 10 listings came back and half are unrecognised (no product, and not "one of" several; §7.2). Want matches are recalculated for every active want that could include those listings, and new ones are written last in step 8.
  7. **Availability pass:** take up to 10 of this search's *missing* listings (skipping hidden and already-gone ones, and those found still up in the last hour) and check them. Those not checked since they were last seen come first, then the longest ago, then the oldest seen: one that's still up stays missing, so by oldest-seen alone the same 10, often all eBay's, were checked after every run and the rest never. They're checked with sources that can, are on and are set up. Listings confirmed gone feed `local_sold` comparables and the calibration factor (which is re-learned). It runs after the run has answered and no run is left, because checks go to the network: on a small server they took 5 to 8 seconds of a 12 to 15 second run. So its `gone` rows follow the run's other changes, and the run says how many listings it has still to check, at most (`availability.pending`), counting no more of a site's than it has room for; the others' fill the 10. Whoever asked for the run, a site that's had its share of requests isn't sent checks, and checks on such a site stop when another run starts, whose requests come first; the search's next run checks the rest. One whose own end has passed is recorded gone without a request, so those following it hear too. "Already sold" feedback checks that listing at once.
  8. Write `changes` rows: new, price drop or rise, target met, want match, gone, back.
  9. Finish the run with its status and per-source results. Steps 5, 6, 8 and 9 are one transaction, so a run's sightings appear only with its final status.
- **Run status:** `failed` if no source returned a page (the run then writes nothing, and the previous good run stays the latest); `partial` if any source hit an error or a block; otherwise `ok`. A source that is turned off or not set up (no location, no regions, no eBay keys), or that a run skipped because it's paused (§6.1), is reported in the run's results but doesn't make the run partial, and doesn't touch source health.
- Runs left `running` when the process stops are marked `failed` at the next startup.
- Manual runs (UI, agent) go through the same queue and return when the run finishes, or return the run id if they're async.
- **Scratch cleanup:** at startup and daily, delete expired scratch searches (including ones turned into wants) and their orphaned data. This is local, so it happens whether the scheduler is on or off.
- **Image pre-warm:** after a run, fetch thumbnails for new listings in the background, one at a time, to beat Facebook's link expiry.
- **Image pruning:** at startup and daily. Delete images not shown in N days (default 30): serving a cached photo updates its file time, which records when it was last shown. Keep images for listings that have marks, notes, feedback or comparisons, or that match a want, at any age. Photos of listings that no longer exist go; leftover `.part` files older than an hour go; files that aren't the cache's are left alone.
- **eBay summaries:** expired asking-price summaries are deleted at startup and hourly (§7.7).

## 13. Web UI

The UI is split into TypeScript modules: `api.ts`, `dom.ts`, `views/search.ts`, `views/want.ts`, `views/listing-drawer.ts`, `views/preferences.ts`, `views/activity.ts`, `views/sources.ts`, `views/settings.ts`, `views/catalog.ts`, `views/admin.ts`.

Routes are hash-based (`#/search/3`, `#/want/2`, `#/saved`, `#/compare/1`, `#/preferences`, `#/activity`, `#/catalog`, `#/catalog/7`, `#/sources`, `#/settings`, `#/admin`); the home page is "What changed". Every operation is called from the UI except `get_context` (Claude's one-call summary), `suggest_preference` (Claude's to make; you answer suggestions) and `get_want_matches` (the want page uses `get_results`, which adds the listing data); a test keeps it that way.

### Core features
- [x] Sidebar with saved searches, Saved, Comparisons, Preferences.
- [x] New search bar with operator hint ("e.g. garmin fenix -band +sapphire").
- Results table:
  - [x] 72 px thumbnails through the image proxy.
  - [x] Title badges: new, gone, not in latest results, also on another site or posted twice (likely the same item, §8.2; `sameItem` in `get_results`), ↓ $X this run, too much, at or under your $X.
  - [x] Price with drop or rise tag.
  - [x] Score with "was N" and the reasons on hover.
- [x] Price column header cycles: low→high, high→low, biggest drop.
- Filters:
  - [x] Price dropped
  - [x] Hide too much
  - [x] Hide passed
  - [x] Saved only
  - [x] New only (N)
  - [x] Dropped this run (N)
  - [x] Show hidden (N)
- Row actions:
  - [x] Save or pass
  - [x] "$" too much
  - [x] ✕ hide in this search
- Drawer:
  - [x] Opens on row click; clicking the same row again closes it.
  - [x] Price target section.
  - [x] Price history list with summary.
  - [x] Availability ("still up", "sold or removed").
  - [x] Notes from you and the agent.
- [x] Refresh button runs the search in place, keeps hides, and shows a toast: new, drops, at target, and how many missing listings are being checked.
- [x] Delete search, with confirmation.
- [x] Header: "removed by -/+ filters: N" and "refreshed X ago".
- [x] Preferences page: textarea, Ctrl/Cmd+S to save, "last updated by agent/you", and unsaved edits survive the reload on window focus.

### More features
- [x] **Wants** group in the sidebar, above searches. Each shows its match count, and "created by your assistant" where it applies. Archived wants and saved searches sit in a collapsed **Archived** group; an archived want's page shows its snapshot with **Restore** and Delete, an archived search's page has **Restore** (§5.3).
- [x] **Want view:**
  - spec chips you can edit
  - target price
  - matches grouped as match, likely and mismatch (mismatch collapsed)
  - the comparable range with its source labels
  - the generated queries, editable
- [x] **"Group by product"** toggle on searches, with a count and price range per catalog product.
- [x] **"Want this kind"** action on any listing.
- [x] **Drawer additions:**
  - what it is: the product and its line, or "could be one of these" with the candidates; claims with their source (rules, Claude, you, a friend), a "disputed" badge with every claim and its evidence, and "Say which product it is…" to add or withdraw your claim
  - condition signals
  - feedback: your 👍/👎 with reason tags, Claude's take, and friend warnings
  - want matches
  - the comparable range
  - full details and photos
- [x] **Scratch searches** shown in a collapsed "Assistant's scratch" group, with a Promote action.
- [x] **Activity view:** who did what, newest first, with Undo.
- [x] **Suggestions:** pending preference suggestions with Accept and Dismiss.
- [ ] **Sign-in page**, and an **invite acceptance page** for choosing a username and password. *(Milestone 11, with sign-in.)*
- [x] **Account page:** set up sign-in (the owner's first password and username) or change password, a **Connect an AI assistant** section (for the address the page is open at: first what any MCP client needs, the address to copy, OAuth or a token, and a generic file config; why apps connecting from their maker's servers can't reach this address, when they can't; a local mcp-remote bridge on a local install; copy buttons; it names no particular assistant), personal access tokens (create, name, revoke; shown once, as the header and the bare token to copy), connected apps (OAuth grants), sign out of other sessions, sign out. **Sign out** is also at the bottom of the sidebar, on every page, whenever you signed in (not on this computer before sign-in is set up).
- [x] **Sign-in, invite and reset pages**, and the **OAuth consent screen** (`#/authorize`), which opens after sign-in when someone arrives from claude.ai.
- [x] **Settings page:** home city (autocomplete) and radius in miles, default schedule, and a **Sources** section: one row per source the owner enabled, each with on/off, an optional location and radius, and the options generated from the source's settings schema; Craigslist adds the region picker with nearby regions suggested.
- [x] **Source settings on searches and wants:** an "Options" panel to override the source settings for that search or want, and the effective-settings summary line in the header.
- [x] **Admin page (owner):** users (disable, reset link), invites (create, copy link, revoke), usage per user, request budget per source, quotas, instance settings.
- Shared values don't name who set them: per §7.4 the drawer says "you", "your assistant", "a friend" or "someone's assistant".
- [x] **Feedback buttons** on every row (👍/👎); 👎 opens the reason tags, and "too expensive" asks for a target price.
- [x] **eBay results mixed in** with the other sources (the owner's §8.1(b) decision, §7.7), labelled eBay, with Auction (bids, time left), Buy It Now and Best Offer badges in the row and in the details panel.
- [x] **Drawer pricing panel:** comparable range with its source labels, the estimated sale price with range and confidence, the suggested offer, retail ceiling and trade-in floor, timing advice, and questions to ask the seller.
- [x] **"Bought it"** marks the listing bought, like Save or Pass.
- [x] **Distance** under a local listing's place in results and the drawer ("12 mi", or "distance unknown").
- [x] **"Add market info"** forms on want and product pages, for each observation kind and note kind (about this product, or every product in its line); the product page lists notes and recent observations with who reported them.
- [x] **Seller notes** in the drawer: personal, with a "private" label.
- [x] **Catalog page:** products grouped by line, each with its listing count; find one by name or part number; "look it up on eBay" (mines now). A **product page** with its line, part numbers, barcodes, the names sellers use, its newest listings and its market info. Owner extras: the new-products list with Reject, Merge and Delete; Rename, Move to another line, Split by part number; the rejected list with Restore; the catalog check report.
- [x] Schedule control on each search and want: manual, or every N hours. The search page shows the next run ("Every 6 h, next in 3 h"); the want page too.
- [x] Sources page: health status, last error, and a "test now" button.
- [x] "What changed" view built from the change log.
- [x] Run history per search: runs, per-source counts, errors.
- [x] **"Source" link** in the footer to the running version's repository (AGPL §13).

## 14. Open-source readiness

- **License:** **GNU AGPL v3.0** (`AGPL-3.0-or-later`), decided December 2026. Put the full text in `LICENSE`, set `"license": "AGPL-3.0-or-later"` in `package.json`, and add the short SPDX header (`// SPDX-License-Identifier: AGPL-3.0-or-later`) to source files.
  - Anyone who runs a modified copy as a network service has to offer its source to their users. The web UI footer has a "Source" link to the running version's source (the exact commit for a build from a clean checkout, otherwise the repository in `package.json`, which a fork points at its own), so instances stay compliant without extra work.
  - All dependencies (Hono, Zod, the MCP SDK, cheerio, smol-toml and what they pull in) and Bun itself use permissive licenses that are compatible with AGPL. A test walks the production dependency tree and fails on any license outside an allowlist (MIT, ISC, BSD, Apache-2.0 and similar).
  - **Third-party notices:** the executable bundles those dependencies and the Bun runtime, whose licenses require their notices to travel with copies. The release build writes `THIRD-PARTY-NOTICES.txt` (each package's license text, Bun's runtime licensing, and the Census places data, which is public domain) into every archive (`scripts/notices.ts`).
  - CONTRIBUTING states that contributions are accepted under the same license (inbound = outbound).
- **README:**
  - what it is
  - downloading the executable for your platform, running it from its own folder, and the first-run warnings on Windows and Linux
  - first-run setup of the home location
  - connecting an AI assistant: any MCP client (OAuth or a token), naming no particular assistant
  - running it on a server: systemd, reverse proxy, HTTPS, sign-in, backups
  - inviting friends, quotas, and what's shared between users
  - each source's limits
  - eBay setup: **production** keys (not sandbox), the account-deletion **exemption**, what the catalog mines, and applying for Marketplace Insights for sold prices
  - a short disclaimer: personal use, respect each site's terms, no getting around blocks
- **CONTRIBUTING:**
  - how to add a source plugin
  - how catalog mining works, and how to improve the generic normalization rules
  - how to record and **sanitize** fixtures: strip real names, seller ids, phone numbers and exact locations
  - running the tests
  - reporting a security problem privately (GitHub's private vulnerability reporting, not a public issue)
- **CI:** GitHub Actions running Biome, `tsc --noEmit`, dependency-cruiser and `bun test`, plus the release workflow in §4.6. Live tests are never run in CI.
- **No personal data in the repo:**
  - no default coordinates
  - `.gitignore` covers `.env`, `dev-home/`, `data/`, `logs/`, `.test-tmp/`, `.cache/`, `node_modules/` and `dist/`
  - a pre-commit check (`.githooks/pre-commit`, turned on per clone with `bun run hooks`) that refuses those files, and files whose content looks like an eBay production key, a Dealscope token or a private key; `bun run check` runs the same check over every tracked file
- `.env.example` and `config.example.toml` hold placeholders only.

## 15. Project layout

```
dealscope/
  package.json              # name "dealscope"; scripts: dev, start, test, test:live, eval:tools, check,
                            #   format, hooks, build, notices, smoke
  bunfig.toml               # package cache inside the project
  tsconfig.json  biome.json  .dependency-cruiser.cjs
  README.md  CONTRIBUTING.md  LICENSE
  .env.example  config.example.toml  .gitignore
  .githooks/pre-commit      # refuses secrets and personal data (bun run hooks turns it on)
  .github/workflows/ci.yml  .github/workflows/release.yml
  docs/
    design/                 # this design and its diagram: for people to read
    claude/                 # Claude Code's working notes: build plan, progress, reference notes
  scripts/
    build.ts                # release executables and archives for all four platforms
    notices.ts              # dependency licenses and THIRD-PARTY-NOTICES.txt
    check-repo.ts           # the commit check (file names and secret-looking content)
    smoke.ts                # start, /health, stop, nothing written outside the home
    build-places.ts         # the embedded US places list, from the Census Gazetteer
    eval-tools.ts           # the tool selection eval
  src/
    main.ts                 # the dealscope executable: --home/--version, config, migrate, serve
    cli/set-password.ts     # `dealscope set-password`: the owner's password from a terminal
    cli/upgrade.ts          # `dealscope upgrade`: the latest GitHub release (or beta), checked, swapped in
    cli/archive.ts          # reading .tar.gz and .zip release archives
    home.ts  config.ts  log.ts  version.ts
    app.ts                  # Hono app: host check, JSON-only writes, /api, /mcp, /auth, the UI
    db/
      connection.ts         # single writer, WAL, pragmas
      migrations/0001_init.sql
      migrate.ts            # numbered migrations, backup first, schema guard
      repo/                 # all SQL: listings, searches, wants, runs, catalog, claims, feedback,
                            #   comps, marks, activity, changes, users, auth, oauth, usage …
    domain/                 # pure logic, no I/O
      query-syntax.ts       # search operators
      derive.ts             # derived-state queries (§5.2)
      normalize.ts          # generic text, unit and generation-marker normalization
      classify.ts           # listing → product or "one of these", line, confidence, flags
      claims.ts  conditions.ts  feedback.ts  market.ts
      matching.ts           # want match levels, query generation
      ranking.ts            # pure rank() (§11)
      estimate.ts           # estimated sale price, calibration, suggested offers (§8)
      text.ts               # prices, similarity, accessory terms
      location.ts  places.ts  data/   # miles, distances, the embedded places list (§6.3)
      source-settings.ts    # the three-layer settings merge
      instance-config.ts    # config.toml's schema, exposure, quotas, budgets
      schedule.ts  images.ts
    catalog/
      mining.ts             # products from part numbers, barcodes and ePIDs; lines and names (§7.2)
    sources/
      types.ts  errors.ts   # Source interface, SourceQuery, SourcePage, errors
      registry.ts
      facebook.ts  craigslist.ts  offerup.ts  ebay.ts
      http.ts               # fetch wrapper: per-source pacing (1.5 s apart, one at a time; eBay's API 0.25 s, 3 at once), retries, blocks, request metering
      test-source.ts        # the one-query check behind "test now" and the live tests
    services/
      env.ts                # what services share: db, config, sources, queue, clock
      runs.ts               # the run executor, classification, availability pass, change log
      queue.ts              # the run queue: one run per search, 2 at once, fair between people
      scheduler.ts          # due searches and wants, catch-up, scratch cleanup
      lookups.ts            # catalog lookups in the background
      usage.ts              # request counting per person, the shared request budget
      pacing.ts             # spreading out runs nobody waits for (§12)
      remember.ts           # ranked results kept for the next call (§11)
      warm.ts               # ranking ahead of the next find_deals (§11)
      quotas.ts  housekeeping.ts (daily backups and pruning)
      searches.ts  wants.ts  listings.ts  results.ts  comparables.ts  comps.ts  ranking.ts
      catalog.ts  catalog-admin.ts (merge, split, reject, report)  classification.ts  claims.ts
      feedback.ts  market.ts  preferences.ts  comparisons.ts  agent.ts (find_deals)
      activity.ts  settings.ts  images.ts  availability.ts  setup.ts …
    auth/
      accounts.ts           # passwords, sessions, tokens, invites, resets, disabling
      oauth.ts              # the authorization server for /mcp: registration, codes, grants
      http.ts               # who's calling; /auth and /oauth routes; .well-known; trusted proxies
    ops/                    # the operation registry (§9): one file per area, registry.ts lists them
    api/rest.ts             # REST built from ops
    mcp/adapter.ts          # MCP tools built from ops (§9.1), served at /mcp
    mcp/tools.ts            # each tool's title, when to use it, one example
    mcp/instructions.md     # the server instructions (§10.3)
    ui/                     # index.html, app.css, views/*.ts; bundled and embedded at build time
  tests/
    fixtures/<source>/…     # sanitized or synthetic responses, each folder with a README
    *.test.ts               # bun test
    ui/                     # web UI tests (happy-dom) and the parity test
    live/*.live.test.ts     # real network checks, run only with `bun run test:live`
    evals/tool-selection.yaml  # realistic requests and expected tools; run on demand
  deploy/
    install.sh              # installs a release as a systemd service (§4.3)
    dealscope.service       # hardened systemd unit
    Caddyfile.example
    apache.conf.example
```

## 16. Testing

- **Sources:** parse recorded fixtures for every source and every page shape: Facebook paging and cursor, the Craigslist JSON-LD images, the OfferUp feed, item pages for details, the gone and live pages. Tests never touch the network.
- **Derived states:** build runs and observations by hand and assert new, missing, gone, dropped and target met, including same-second cases. These are the easiest states to get wrong.
- **Normalization:** generation markers ("a7 II" = "A7M2" = "ILCE-7M2" = "Mark Ⅱ"), units ("51 mm", "51MM"), accents ("fēnix"), MPN cleanup (`ILCE-7RM2/B` → `ILCE7RM2`, split double values).
- **Mining**, on **synthetic fixtures** for batteries, cameras and watches, shaped like live eBay data: invented listings that reproduce the patterns found, such as duplicate ePIDs, two spellings of one part number, colours with their own part numbers, messy Model fields, missing part numbers and listings without details. **Real eBay responses are never committed to the repo**, because the license limits storing and redistributing eBay content (§7.7). Real-data checks run only as opt-in `live` tests.
  - one product per part number: the single battery, its 2-pack and the starter kit apart, all in the line Milwaukee M18
  - two ePIDs with one barcode are one product; colours merge
  - a code shared by three or more part numbers joins nothing; a Model field typed as a part number isn't one
  - accessories are excluded by category and phrasing
- **Classification:** a part number or barcode is exact; "one of these" when the title fits several; words only a sibling has count against a product; a contradicted size or capacity, another generation, a sibling's part number or a sibling's edition right after the line rules a product out; unknown products create nothing.
- **Catalog integrity:** UNIQUE key under concurrent creates, a known part number is the same product whatever a sample calls it, merge and undo, split by part number, rename and move, reclassification after a catalog change.
- **Claims:** your claim wins in your view, the shared-value order, disputed becomes unknown, disputed listings are left out of comps, withdraw and owner resolve.
- **Feedback:** personal reasons stay private; factual reasons write claims and condition signals; friend warnings are capped; Claude's feedback is attributed; pattern detection produces a suggestion, never a silent rule.
- **Matching:** each level, including unknown, disputed and provisional becoming "likely", and wants matching listings found by other users' searches.
- **Comps and estimates:**
  - source order and the 5-point threshold
  - the product's own comparables first, then its line's, named, with the confidence lowered
  - exclusions: accessories, for parts, disputed, "one of these", stale
  - eBay cache expiring at 6 hours, with nothing per-listing kept
  - lower-percentile estimate with freshness weighting
  - calibration factor learned across products, split by category when there's enough data
  - retail ceiling and low bounds
  - suggested offer
- **Market knowledge:**
  - observations age and expire
  - private items never reach other users; seller notes are always private
  - `issue` notes produce seller questions
  - `scam_pattern` notes produce warnings
  - only the reporter or the owner can edit
- **No eBay-derived prices or counts in the catalog tables** (a schema-level test).
- **Locations and source settings:**
  - city and ZIP lookup from the embedded places list, including ambiguous names (the same city in two states)
  - miles converted per source (Facebook km); fixed radius steps snap
  - the three-layer merge, clamped to owner limits; unknown options rejected
  - the Craigslist region cap, and nearest regions suggested first
  - per-source settings are personal: user A's never reach user B's runs
- **Ranking:** table-driven tests, one per adjustment, plus checks on the reasons text.
- **Runs:**
  - a fake source that returns scripted pages and errors
  - a partial failure gives status `partial` and records source health
  - extraction and matching after a run
  - the availability pass and the change log rows
- **Scheduler:** a fake clock; jitter bounds; no overlapping runs per search; wants queue all their searches; gentle catch-up after downtime; manual runs ahead of scheduled ones; health backoff; scratch cleanup; background lookups and their cooldown.
- **Title rules:** a closed list of 30 searches (`tests/title-searches.test.ts`), each with the kinds of titles it brings, scored through the app. A rule is fixed only when real items score near 0, a wrong model or size ranks near the top, or a title that was right is now badly wrong; the rest is left to pruning. A new search gets in only when real shopping exposes a serious bug, and replaces a weaker one. **What the wording can't tell,** by design: later versions and editions written apart pass ("RTX 4070 Ti" for "rtx 4070", like "R6 Mark II" for "r6"); another number of three digits or more after a name is only "not stated" ("RTX 4080", "Levi's 505"); "2x16GB" without its total states 32GB only where three results add it up; carrier locks, bed sizes in words and wrong kinds of item that don't say "for" (a mattress topper) aren't read; another number after "Retro" or another word is only "not stated" ("Air Jordan Retro 2" for "air jordan 11"); the size of something on an item may be read as its own ("with 22" Extension Arm", worded like "with 15" Display"), unless the title calls it long; "Kit with 1/2 Batteries" gives a 1/2; jeans whose model comes after a size they fit can read as an accessory ("(Fits 34x32) Black 501"); and a title without one of the searched words that tell a product by its name scores 0, unless it's only the first one and the rest says enough (§11): "GTA 5" for "grand theft auto 5", "15 Pro Max" for "iphone 15".
- **Kept results:** after every kind of write they equal a fresh ranking; every table either counts or is listed as one that doesn't matter.
- **find_deals:** candidate selection, the staleness threshold, answering before the refresh is done, passed and gone listings excluded, and cursor handling.
- **Activity:** every agent write is logged, and undo restores the before state.
- **Parity:** every operation is reachable through REST and through an MCP tool or tool action, apart from the listed exceptions. The `admin` tool is listed only for owner sessions.
- **Tool selection eval:** a small set of realistic requests, run against Claude with the MCP tools and instructions, checks that the right tools and actions get chosen first (`tests/evals/tool-selection.yaml`, `bun run eval:tools`). Run it on demand, not in CI.
- **Auth:**
  - The app refuses to start exposed (a non-loopback address, a trusted proxy, an outside host name or a public URL) without sign-in configured.
  - Every route, including `/api/image` and `/mcp`, rejects unauthenticated requests when exposed.
  - Token revocation takes effect immediately.
  - Cover the OAuth flow: PKCE, client registration, refresh, revocation.
  - Forwarded headers are trusted only from the configured proxy.
- **Isolation:** over the whole operation registry, two users with overlapping searches; nothing personal crosses over. Owner operations reject members. The repository guard rejects personal queries without a `user_id`.
- **Users:**
  - invites are single-use and expire
  - disabled users lose sessions, tokens and OAuth grants at once
  - local convenience mode is refused once a second user exists
- **Fairness and budget:** round-robin queueing across users; scheduled runs wait when a source's shared budget is used up, and runs someone asks for skip it and say so; requests count per person, retries included; quotas are enforced; daily backups keep 7.
- **API and MCP:** an in-process client. The same operation returns the same model through both.
- **Live checks:** tests marked `live` run one tiny real query per source. They live in `tests/live/` and run only with `bun run test:live`, never in CI. The same check is exposed as `test_source` for the Sources page and the agent.
- **Tooling:** `bun test`, Biome (lint and format), `tsc --noEmit` (strict), dependency-cruiser.
- **Environment:** tests must not depend on the developer's `.env`.
