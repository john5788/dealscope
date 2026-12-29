<img src="src/ui/logo.svg" alt="" width="64" height="64">

# Dealscope

Dealscope collects search results from used marketplaces (Facebook Marketplace, Craigslist, OfferUp and eBay) and puts them in one place. It works out which product each listing is, compares prices against comparable sales, and ranks results by your own preferences, with the reasons shown. It has a web UI and an MCP interface, so an AI assistant (Claude, ChatGPT, or any other that supports MCP) can do anything the UI can: "did you find anything good for me?", "I want a Fenix 8 51mm sapphire under $600".

It's self-hosted and open source, for one person or a small invite-only group: you, plus a few friends. It runs on your own computer or on your own server. No telemetry, no public sign-up.

> **Status:** early releases. Release notes are in [docs/releases/](docs/releases/); the design is in [docs/design/design.md](docs/design/design.md).

**Contents:** [Installing](#installing) · [First run](#first-run) · [Connecting an AI assistant](#connecting-an-ai-assistant) · [Running it on a server](#running-it-on-a-server) · [Friends](#friends) · [Sources and their limits](#sources-and-their-limits) · [eBay setup](#ebay-setup) · [Configuration](#configuration) · [Development](#development) · [License](#license)

## Installing

Dealscope is one executable and the folder it lives in. That folder is Dealscope's **home**: its settings (`config.toml`), secrets (`.env`), database, image cache, backups and logs all stay there, and nothing is written anywhere else.

Install it one of two ways:

- **[In a folder](#in-a-folder):** unpack it anywhere and run it. Works on Windows and Linux, on your own computer or on a server, kept running however you like.
- **[As a system service](#as-a-system-service):** on Linux with systemd, a hardened service with its own user that starts at boot. Suits a server.

Either way, see [Running it on a server](#running-it-on-a-server) to reach it from other machines.

### In a folder

Download the archive for your platform from the [releases page](https://github.com/john5788/dealscope/releases), unpack it into its own folder, and run it: double-click `dealscope.exe` on Windows, or on Linux, in that folder:

```sh
$ ./dealscope
```

Then open <http://127.0.0.1:8780>. To move or remove Dealscope, move or delete the folder. Other commands:

```sh
$ ./dealscope --home <folder>   # use another folder as the home
$ ./dealscope --version         # print the version
$ ./dealscope set-password      # set the owner's password from the terminal
```

The executables aren't signed yet, so the first start needs one extra step:

- **Windows:** SmartScreen says it protected your PC. Click "More info", then "Run anyway".
- **Linux:** if the archive tool dropped the executable bit, run `$ chmod +x dealscope`.

**What's in each archive:**

- the license (`LICENSE`)
- the licenses of the software bundled in the executable (`THIRD-PARTY-NOTICES.txt`)
- a commented `config.example.toml`
- an `.env.example` to copy to `.env` for your secrets
- on Linux, also `install.sh` and `dealscope.service`, for the [system service](#as-a-system-service)

**Upgrading:** run this, then restart Dealscope:

```sh
$ ./dealscope upgrade
```

- It downloads the latest release for your platform from GitHub, checks it against the release's `SHA256SUMS`, makes sure it runs, and only then replaces the executable. Your settings and data aren't touched, and it's fine to run while Dealscope is running: the new version takes over at the restart.
- `$ ./dealscope upgrade --check` only says whether there's a newer version. Nothing checks for updates unless you run one of these.
- **Betas:** `$ ./dealscope upgrade --beta` installs the newest beta or release, whichever is newer. Betas are test builds of the next version, tagged like `3.2.0-beta.1`, and plain `upgrade` never installs one. Once that version's release is out, `upgrade --beta` (or plain `upgrade`) moves a beta on to it.
- By hand instead: stop Dealscope, unpack the new archive over the folder (`$ tar -xzf dealscope-<version>-<platform>.tar.gz --strip-components=1`; the archive holds no settings or data), and start it.
- Either way, Dealscope backs up the database before changing its layout (`data/backups/pre-migrate-*.db`). Keep the folder's name free of the version number: it's the home, and the next version lives there too.

### As a system service

On Linux with systemd, [`deploy/dealscope.service`](deploy/dealscope.service) runs Dealscope as a hardened service:

- **Who it runs as:** its own `dealscope` system user.
- **Where:** its home is `/opt/dealscope`, and it can write only to that folder.
- **Restarts:** at boot, and after a crash (`Restart=on-failure`).

[`deploy/install.sh`](deploy/install.sh) sets it up. Run it as root (a minimal Debian needs curl installed first):

```sh
# apt install -y curl
# curl -fsSLO https://raw.githubusercontent.com/john5788/dealscope/main/deploy/install.sh
# sh install.sh
```

- **What it installs:** it downloads the latest release for the machine and checks it against the release's `SHA256SUMS`. Linux release archives include `install.sh` too; run from an extracted archive, it installs that release.
- **Setup:** it creates the user and folder and installs the unit.
- **Where it listens:** on a fresh install it asks how Dealscope should be reachable:
  - **Only on this machine** (127.0.0.1): the default, and what a reverse proxy on the same machine needs.
  - **On your network:** at one of the machine's addresses, over plain http, so keep it to a network you trust. It listens on all addresses (`0.0.0.0`), so the machine itself still reaches it on 127.0.0.1, and answers only under that address and localhost.
  - **Another address** you type.

  Later, `# sh install.sh --listen 192.168.1.20` does the same, and trusts that address.
- **Sign-in:** on a fresh install, it asks for the owner's username and password.
- **Starting:** it starts Dealscope and checks that it answers.
- **From anywhere:** `--proxy` and `--public-url` set those lines of `config.toml` once HTTPS is in front of it (see [Running it on a server](#running-it-on-a-server)), for example `# sh install.sh --proxy 127.0.0.1 --public-url https://deals.example.com`.
- **Running it again** is safe: it keeps the executable, settings and data. If a newer release is out, it says so and gives the `dealscope upgrade` command; it doesn't upgrade by itself.
- **Moving from another machine:** copy `config.toml`, `.env` and `data/` into `/opt/dealscope` first. The script then keeps your accounts and fixes the files' owner.

To do it by hand instead, follow the steps in the unit file's comments.

Under the service, run Dealscope's commands as root, through `runuser` so they act as its user, and see its log with journalctl:

```sh
# runuser -u dealscope -- /opt/dealscope/dealscope set-password --home /opt/dealscope
# runuser -u dealscope -- /opt/dealscope/dealscope upgrade && systemctl restart dealscope
# runuser -u dealscope -- /opt/dealscope/dealscope upgrade --beta && systemctl restart dealscope
# journalctl -u dealscope -f
```

**Removing the service:** as root:

```sh
# systemctl disable --now dealscope
# rm /etc/systemd/system/dealscope.service && systemctl daemon-reload
# userdel dealscope
```

`/opt/dealscope` still holds your data until you delete it.

## First run

1. Open <http://127.0.0.1:8780>. On your own computer you're the owner straight away, with no password, because nothing else can reach it. If you set a password (the system service asks for one), sign in with it.
2. Open **Settings** and type your **home city or ZIP** and a **radius in miles**. Dealscope has no default location and never asks for coordinates; it looks the city up in an offline list of US places. In the **Sources** section, turn sources on or off and pick your **Craigslist regions** (the nearest are suggested).
3. Optional: add eBay keys ([eBay setup](#ebay-setup)). Without them, Dealscope still searches the other three sites, but its product catalog is much weaker.
4. Create a **search** ("garmin") to browse a category, or a **want** ("Fenix 8 51mm sapphire under $600") for one product. Press Run, or ask your AI assistant.

**Searches run when you ask.** Dealscope doesn't contact the marketplaces in the background unless you turn the scheduler on: set `enabled = true` under `[scheduler]` in `config.toml` and restart. Then searches and wants with a schedule (every 6 h, say) refresh on their own, politely spaced, and back off from a site that's failing.

## Connecting an AI assistant

Dealscope is a remote MCP server: its endpoint is `/mcp` on the same address as the web UI. Any AI assistant that supports remote MCP servers can use it (Claude, ChatGPT, editors such as Cursor and VS Code, command-line agents). The **Account** page's **Connect an AI assistant** section has the steps for the address you're on, with buttons to copy what you need.

An assistant signs in one of two ways:

- **OAuth**, for apps that sign in for you, such as chat apps on the web. Add `https://your-domain/mcp` as a remote MCP server (or "custom connector") and choose OAuth; if the app asks how it identifies itself, choose automatic (dynamic) client registration. The app registers itself with Dealscope and sends you to Dealscope's sign-in page, where you approve it. Each person who adds it connects as themselves and sees only their own data. Connected apps are listed on the Account page, where you can disconnect them.
- **A personal access token**, for apps you configure yourself: command-line agents, editors, scripts. Create one on your **Account** page and have the app send it as `Authorization: Bearer <token>`. Each token is named, so the activity log shows which one did what; revoke it there too. On your own computer, before sign-in is set up, no token is needed.

Apps configured with a file usually take something like this (the file and the exact keys differ between apps):

```json
{
  "mcpServers": {
    "dealscope": {
      "url": "https://your-domain/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**Apps that connect from their maker's servers** (most chat apps on the web and phone) need Dealscope at a public https address on the standard port (443), so they work with Dealscope on a server, not on your own computer. A desktop app whose connectors work that way can still reach a local Dealscope through a local bridge such as [mcp-remote](https://github.com/geelen/mcp-remote), a community tool that needs Node.js, added as a local MCP server:

```json
{
  "mcpServers": {
    "dealscope": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://127.0.0.1:8780/mcp", "--allow-http"]
    }
  }
}
```

Once it's connected, ask: "did you find anything good for me?" Everything an assistant changes shows in the **Activity** page under its name, and can be undone.

## Running it on a server

Run Dealscope on a server (a VPS, or a machine at home) to reach it from anywhere, and from assistants that connect from their maker's servers. Install it [in a folder](#in-a-folder) or [as a system service](#as-a-system-service); only settings differ from running it on your own computer. [`deploy/`](deploy/) has Caddy and Apache configs for the HTTPS part.

**Sign-in comes first.** Dealscope refuses to start reachable from other machines until the owner has a password. "Reachable" means any of: a listen address other than loopback, a trusted reverse proxy, a non-loopback name in `trusted_hosts`, or a `public_url`.

1. **Set your password** in a terminal in Dealscope's folder, as the user that will run Dealscope, so the files it creates belong to that user:

   ```sh
   $ ./dealscope set-password
   ```

   It asks for a username and the password, and creates the database and `config.toml`. Sign-in is now on, for everyone. The same command replaces a forgotten password later, with Dealscope running or not. The system service's `install.sh` already asked for it.

2. **Put HTTPS in front of it.**
   - **Caddy:** use [`deploy/Caddyfile.example`](deploy/Caddyfile.example). Caddy gets and renews the certificate itself.
   - **Apache:** use [`deploy/apache.conf.example`](deploy/apache.conf.example) and certbot.

   Dealscope keeps listening on `127.0.0.1`. Only ports 443 (and 80, for renewals) are open in the firewall.

3. **Tell Dealscope about the proxy and the domain** in `config.toml`, then start it, or restart it if it's running. With the system service, `# sh install.sh --proxy … --public-url …` does this and restarts it. Both lines are already in its `[server]` section (`public_url` commented out): edit them rather than adding a second `[server]`, which Dealscope would refuse.

   ```toml
   [server]
   trusted_proxies = ["127.0.0.1"]           # believe X-Forwarded-For/-Proto from the proxy only
   public_url = "https://deals.example.com"  # used by OAuth sign-in and invite links
   ```

   **With the proxy on another machine,** for example a VPS forwarding over a tunnel to Dealscope at home:
   - Set `host` to this machine's address on that network.
   - Put the proxy's address, as Dealscope sees it, in `trusted_proxies`.

   Until this is done, the proxy's address shows a page saying Dealscope isn't set up for it yet, with these steps.

   `public_url`'s host name is trusted automatically; add other names in `trusted_hosts` only if people reach Dealscope under more than one.

4. **Check the sources from the server:** Sources page → "test now" for each. Marketplaces sometimes block or challenge datacenter addresses even at personal volume. A blocked source shows as blocked, and Dealscope doesn't try to get around it. If one matters to you, run Dealscope on a home machine instead and give your assistants access through the reverse proxy or a tunnel.

**Sessions:** sign-in cookies are `HttpOnly`, `SameSite=Strict` and `Secure` over HTTPS, and last 30 days from their last use. Failed sign-ins are rate-limited per username and per address. Changing your password signs out your other sessions.

**Backups:** Dealscope copies its database to `data/backups/dealscope-YYYY-MM-DD.db` at startup and daily, keeping the last 7. To restore one: stop Dealscope, delete `data/dealscope.db` and its `-wal` and `-shm` files, copy the backup to `data/dealscope.db`, and start it. The image cache doesn't need backing up. To keep copies off the server, copy `data/backups/` elsewhere with your usual tools.

**Logs** are in `logs/`, rotated. The owner can also read them on the Admin page.

**Moving to another machine:**

1. Stop Dealscope.
2. Copy its folder to the new machine. `config.toml`, `.env` and `data/` are enough: the rest comes with any release. For the system service, copy them into `/opt/dealscope`, then run `install.sh`.
3. Change `host`, `trusted_proxies` or `public_url` if the new machine's network differs.
4. Start it there.

## Friends

**Inviting:** on the **Admin** page, invite someone. You get a link that works once, for 7 days; send it yourself (Dealscope has no email). Your friend picks a username and password, and has their own searches, wants and assistant connection. Invites need sign-in set up first.

**Managing:** the Admin page lists everyone, can disable and re-enable people (disabling ends their sessions, tokens and connected apps at once), makes one-use password-reset links (valid 24 hours), and shows usage per person: runs, requests to each site, searches and wants. If you forget your own password, run `$ ./dealscope set-password` in Dealscope's folder on the machine it runs on (with the system service, the `runuser` command in [As a system service](#as-a-system-service)).

**Quotas** apply to members; the owner has none. Change them on the Admin page or in `config.toml`'s `[quotas]`:

|                                                                  | Default   |
| ---------------------------------------------------------------- | --------- |
| Saved searches per member                                        | 20        |
| Wants per member                                                 | 10        |
| Active scratch searches (an assistant's explorations) per member | 10        |
| Schedules no more often than                                     | every 2 h |

**Everyone's requests come from the same server address,** so politeness is shared. Each site has an hourly and a daily **request budget** for the whole instance (in `config.toml`; 0 means no limit), and the Admin page shows how much of it each person used. When a budget runs out, scheduled runs wait, and runs someone asks for skip that site and say so. The same goes for eBay's own daily limit (5,000 requests for a new app's keys), which resets at midnight Pacific: anything else that uses those keys counts against it too, and when eBay says it's used up, Dealscope stops asking until the reset. Showing a product with few live listings also looks up its eBay asking prices, even for a search that leaves eBay out. Runs are taken in turn by person, so one person's many searches can't hold up everyone else's.

**What's private to each person:** searches and wants, hides, verdicts and target prices, notes, preferences, feedback reasons marked personal, activity, settings (home city, sources), tokens and connected apps. Nobody sees anyone else's, the owner included.

**What's shared, because it's about the world rather than about you:** the listings themselves and their price history, availability checks, the product catalog and how listings are classified (with who claimed what; your own claim wins in your view), condition signals, comparable prices and source health. Factual feedback ("this is a scam pattern", "already sold") shows to others as a warning; personal reasons ("too far for me") stay private.

## Sources and their limits

| Source                   | How                        | Limits                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Facebook Marketplace** | Its search API, logged out | Up to 4 pages of 15–24 results per run. Logged out, details are only the title, a summary, category and main photo; the seller's description and other photos need a login, which Dealscope doesn't do. Photo links expire after about 5 days, so photos are cached early. The search query id (`doc_id` in `config.toml`) changes now and then; a newer release brings the new one.    |
| **Craigslist**           | Search pages, per region   | One request per region per run, up to 5 regions per person (the owner sets the cap). Full details and photos from the posting page.                                                                                                                                                                                                                                                     |
| **OfferUp**              | Its search page            | One page of up to 50 results per run. Item pages are behind Cloudflare, so there are no details and no availability checks: whether an OfferUp listing is still up shows as unknown.                                                                                                                                                                                                    |
| **eBay** (optional)      | The official Browse API    | Needs your own production keys. Up to 2 pages of 50 per run. Powers the product catalog and live asking-price comparables. eBay listings are kept at most 6 hours and mixed into your results, labelled eBay, with how they're sold: Auction (bids and time left), Buy It Now or Best Offer. An auction's current bid doesn't count toward its score. Never stores seller names or IDs. |

Every source is paced (one request at a time, at least 1.5 s apart; 0.25 s for eBay's official API, which has its own call limits) and backs off after errors. A source that blocks Dealscope (403, a challenge page, a login wall) is marked **blocked** on the Sources page and left alone until a manual "test now" succeeds. Dealscope never spoofs, solves CAPTCHAs, or uses proxies to get around a block.

**Sold prices:** none of these sites offers real sold prices to a tool like this. Dealscope's comparables are, strongest first: local listings that disappeared, sales people report (you can tell your assistant "it sold for $450"), an estimate calibrated from eBay asking prices, and live eBay asking prices. Each is labeled for what it is. An asking price is never shown as a sold price.

## eBay setup

eBay is optional, but it's where Dealscope learns its product catalog: specific products with their part numbers and barcodes, grouped into product lines (a Milwaukee M18 High Output XC6.0 battery, 48-11-1865, in the line Milwaukee M18), mined from eBay's structured listings. Without it, the catalog is built from listing titles alone, which works noticeably worse.

1. **Create a developer account** at [developer.ebay.com](https://developer.ebay.com) and create an application keyset. Use the **Production** keys. Sandbox keys are refused: the sandbox has almost no real listings.
2. **Apply for the Marketplace Account Deletion exemption.** eBay disables production keys until you either run an endpoint for its account-deletion notices or are exempt. In the developer portal, under your production keyset's Alerts & Notifications, choose the exemption and the reason "I do not persist eBay data". Dealscope never stores eBay member data (no seller names, IDs or feedback), and keeps eBay listing data at most 6 hours. Check that the keyset shows as enabled afterwards.
3. **Put the keys in `.env`** in the home folder (see `.env.example`), and restart:

   ```ini
   DEALSCOPE_EBAY_CLIENT_ID=your-production-client-id
   DEALSCOPE_EBAY_CLIENT_SECRET=your-production-client-secret
   ```

4. Check it on the Sources page with "test now".

**What Dealscope keeps from eBay:** plain product facts (product names, product lines, the names sellers use, part numbers and barcodes). eBay counts are used in memory while mining and never stored; live eBay listings are cached at most 6 hours, then dropped. This follows eBay's API License Agreement as read in December 2026; the details are in [design §7.7](docs/design/design.md#77-ebay-data-rules).

**Marketplace Insights** (eBay's sold-price API) is partner-only, and its terms don't allow passing its data to an AI tool. Dealscope doesn't use it. You can apply through the developer portal, but don't count on it.

## Configuration

- **`config.toml`** in the home folder: listen address, trusted hosts and proxies, `public_url`, the scheduler, quotas, and each source's on/off, page limits and request budget. Dealscope writes a commented copy on first run; [`config.example.toml`](config.example.toml) is the same file. Restart after editing it by hand. The Admin page changes sources, budgets, quotas and trusted hosts in the same file, without a restart.
- **`.env`** in the home folder: secrets only (the eBay keys). See [`.env.example`](.env.example). Secrets are never shown in the UI or to an assistant.
- **Environment variables** override `config.toml`: `DEALSCOPE_HOST`, `DEALSCOPE_PORT`, `DEALSCOPE_TRUSTED_HOSTS`, `DEALSCOPE_TRUSTED_PROXIES` and `DEALSCOPE_PUBLIC_URL` (lists comma-separated), and `DEALSCOPE_HOME` for the home folder.
- **Per person**, in Settings: home city and radius, default schedule, and each source's on/off, location, radius and options. Searches and wants can override them.

## Development

Requires [Bun](https://bun.com) 1.4.5 or later. See [CONTRIBUTING.md](CONTRIBUTING.md) for how the code is organized, adding a source, the catalog, fixtures and tests.

```sh
$ bun install
$ bun run hooks      # once per clone: refuse commits with secrets or personal data
$ bun run dev        # server with file watching, using dev-home/ as the home
$ bun test
$ bun run check      # Biome, tsc, dependency-cruiser, repo checks
$ bun run build      # release executables for all four platforms in dist/
```

## License

[GNU AGPL v3.0 or later](LICENSE). If you run a modified copy as a network service, you must offer its source to its users. The web UI's footer has a "Source" link to the running version's source; a fork should point `repository` in `package.json` at its own repository.

**Use it for your own shopping.** Respect each site's terms, keep request rates low, and don't use Dealscope, or change it, to get around blocks or to collect other people's data. Dealscope isn't affiliated with Facebook, Craigslist, OfferUp or eBay.
