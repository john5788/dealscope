# Dealscope

Dealscope collects search results from used marketplaces (Facebook Marketplace, Craigslist, OfferUp, eBay) and puts them in one place. It works out which product each listing is, compares prices against comparable sales, and ranks results using your own preferences. It has a web UI and an MCP interface, so an agent like Claude can do everything the UI can.

It's self-hosted and open source, for one person or a small invite-only group.

> **Status:** early development. The design is in [docs/design/design.md](docs/design/design.md).

## Running it

Download the archive for your platform from the releases page, unpack it into its own folder, and run `./dealscope` (or `dealscope.exe` on Windows). That folder becomes Dealscope's home: its config, database and logs all stay there, and nothing is written anywhere else. Then open <http://127.0.0.1:8780>.

The executables are unsigned for now:

- **Windows SmartScreen:** click "More info", then "Run anyway".
- **macOS Gatekeeper:** right-click the executable, then choose Open.
- **Linux:** run `chmod +x dealscope` if the executable bit was lost.

`dealscope --home <folder>` uses another folder as the home. `dealscope --version` prints the version.

## Development

Requires [Bun](https://bun.sh) 1.4.

```sh
bun install
bun run dev        # server with file watching, using dev-home/
bun test
bun run check      # Biome, tsc, dependency-cruiser, repo checks
bun run build      # release executables for all platforms in dist/
```

## License

[GNU AGPL v3.0 or later](LICENSE). If you run a modified copy as a network service, you must offer its source to its users; the "Source" link in the web UI footer points to it.

Use Dealscope for personal shopping, respect each site's terms, and don't use it to get around blocks.
