# Reference notes from the old repo

Written 2026-12-12 from the old Python prototype (`/home/john5788/bin/shopping-deals-mcp-server`, branch `local-ui`, working tree including its uncommitted changes). This file is **everything the build still needs from the old repo**. Once the user has reviewed it, the old repo can be deleted.

Rules for using these notes (build plan §1, §4):
- These are **descriptions of behavior**, not code. Build new tests from the scenarios here, then write new TypeScript to pass them. No line-by-line translation.
- **The old repo has no fixture files.** Its tests build small inline HTML/JSON snippets. Milestone 2 needs new fixtures: sanitized live captures, or synthetic ones shaped like the structures described here.
- Facts about third-party sites (URLs, field names, the `doc_id`) are as the old code had them, so they may already be stale. Milestone 2's live checks are the real test.
- Personal defaults in the old config (a default city, ZIP and coordinates) are **deliberately left out**.

Items marked **⚠ Review** are places where the old behavior conflicts with the design, or where I recommend changing it. Those need your decision.

---

## 1. Shared listing shape (what every source produced)

Each source returned normalized listings with: source-local id, source name, a display marketplace name, title, URL, price, shipping cost, total price (price plus shipping), currency (always USD in practice), condition, image URL, seller (eBay only), seller rating (eBay only), location text, a shipping description ("Local pickup", "Shipping offered", "Free shipping", "Shipping $X.XX"), an availability hint ("pending" on Facebook, the buying option on eBay), posted date (unused in practice), and the raw item JSON.

Conventions worth keeping:
- **Listing identity is (source, source-local id).** The old key was the string `source:id`, e.g. `facebook_marketplace:123`. Dealscope uses `UNIQUE(source, source_listing_id)`.
- Every source **dropped results with no id, no title or no URL**.
- Every source **de-duplicated by id within one search** before returning.
- Price filters (min/max) were applied twice: in the request where the site supports it, then again on parsed prices. **A listing with no price passed the filter.**
- `max_results` capped each source's output. Default results per source came from config.
- Condition: Facebook, Craigslist and OfferUp listings were always "used". eBay mapped its condition text (see §5).

## 2. Facebook Marketplace

**Request flow, per search:**
1. **Get an `lsd` token** by fetching a public Marketplace page and reading the token from the HTML. It tried, in order: the city search page `https://www.facebook.com/marketplace/<city-slug>/search/?query=<q>` (the old code used a fixed slug), then `https://www.facebook.com/marketplace/search/?query=<q>`, then `https://www.facebook.com/marketplace/`. It went through that list up to twice. The final URL after redirects becomes the **Referer** for the GraphQL calls. If no page yields a token, the search fails with an error naming the last HTTP status and URL.
   - The token appears in one of three forms; try each in turn: (a) inside a script, as the `"LSD"` entry followed by an object whose `token` field holds it; (b) as a hidden form input named `lsd`; (c) as a JSON field `"lsd": "<token>"`.
2. **POST the GraphQL search** to `https://www.facebook.com/api/graphql/` as a form-encoded body.
3. **Page** with the cursor, up to **4 pages**, until `max_results` is reached or there's no next page. If a page after the first returns a non-200 status, **keep the pages already fetched** and stop. A non-200 on the first page is an error.

**Headers:** a **mobile Safari (iPhone) User-Agent** and `Accept-Language: en-US,en;q=0.9` on every request. On the GraphQL POST, also send `Accept: */*`, the form content type, `Origin: https://www.facebook.com`, `Referer: <the page the token came from>`, and `x-fb-lsd: <token>`. Redirects were followed. The timeout was at least 20 s.

**Form fields of the POST:** `av=0`, `__user=0`, `__a=1`, `__req=1`, `__comet_req=15`, `lsd=<token>`, `jazoest=21000`, `fb_api_caller_class=RelayModern`, `fb_api_req_friendly_name=CometMarketplaceSearchContentContainerQuery`, `server_timestamps=true`, `doc_id=7111939778879383` (**keep in config**; it changes), and `variables` as compact JSON:
- `count`: the requested number, clamped to 1–24.
- `params.bqf`: `callsite` = `COMMERCE_MKTPLACE_WWW`, `query` = the search text.
- `params.browse_request_params`: `commerce_enable_local_pickup` true, **`commerce_enable_shipping` false** (local results only), `commerce_search_and_rp_available` true, `commerce_search_and_rp_condition` null, `commerce_search_and_rp_ctime_days` null, `filter_location_latitude` / `filter_location_longitude` (the search centre), `filter_price_lower_bound` 0, `filter_price_upper_bound` 214748364700 (effectively no cap; price filtering happens after parsing), `filter_radius_km` (config, default 16).
- `params.custom_request_params.surface` = `SEARCH`.
- `cursor`: **only present when paging**; absent on the first page.

**Response:** the body may start with the anti-JSON-hijacking prefix `for (;;);`; strip it, then parse JSON. A top-level `error` field means failure; report `errorSummary`, else `errorDescription`, else the error value.
- Results are at `data.marketplace_search.feed_units.edges[]`. Use only edges whose `node.__typename` is `MarketplaceFeedListingStoryObject`, and take `node.listing`.
- **Id:** `listing.id`. **Title:** `marketplace_listing_title`, else `title`.
- **Price:** `listing_price.amount` is a string in **cents** (`"19900"` means $199). If it's absent or unparseable, fall back to parsing `listing_price.formatted_amount`, then a top-level `price` or `currentPrice`.
- **Image:** `primary_listing_photo.image.uri`, else `primary_listing_photo.uri`.
- **Location text:** `location.reverse_geocode.city_page.display_name`, else `location.city_page.display_name`, else `location.single_line_address`.
- **Shipping text:** `is_shipping_offered` true → "Shipping offered", else "Local pickup".
- **Pending:** `is_pending` true → availability hint "pending".
- **URL:** `https://www.facebook.com/marketplace/item/<id>` (built, not taken from the response).
- **Next cursor:** `feed_units.page_info.end_cursor`, but only when `page_info.has_next_page` is true and the cursor is a non-empty string.

**Availability check:** GET `https://www.facebook.com/marketplace/item/<id>/` with the same headers.
- 404 or 410 → gone. Any other non-200 → unknown.
- 200: if the HTML has an `og:title` meta tag with non-empty content → **live**. Else, if the `<title>` is exactly "Facebook" (trimmed) → **gone**. Otherwise (a login page, for example) → **unknown**.

**Details:** **not implemented in the old repo.** The design (§6.2) says the item page also gives the description and photos. Learn the page structure from a live capture in milestone 2.

**Location input:** the old code accepted a location string as either `lat,lon` (decimal, optional minus sign, spaces allowed around the comma) or a city name looked up in a **built-in table of about 20 big US city centres** (lowercased, punctuation collapsed to spaces; included aliases such as "nyc" and "sfbay"). With neither, it used configured default coordinates. With no coordinates at all, the source returned **no results** (not an error), and its status said a location was required. ⚠ **Review:** Dealscope has a per-user home location (design §4.5), so I suggest dropping the city table and taking `lat,lon` or the user's saved home. A city table isn't a product list, but it's hand-maintained data that serves only a few cities.

**Status text:** "experimental public parser; needs a search centre; may fail if Facebook changes or blocks anonymous requests".

## 3. Craigslist

**Search:** one request per **site** (a subdomain such as `newyork` or `sfbay`): `https://<site>.craigslist.org/search/sss?query=<q>&sort=date`, plus `min_price` / `max_price` as whole dollars when given. Sites came from config (a comma-separated list; the old default was five big metros). A location argument replaced the list with that single site.
- Sites are fetched **one after another**. A failing site is skipped. Only if **every** site fails does the search raise an error that combines the per-site messages.
- `per_site_limit` = `max_results` ÷ number of sites, minimum 1. Results from all sites are concatenated, price-filtered, then capped at `max_results`.
- **Keep the whole page:** the photo data (JSON-LD) comes before the result cards, so truncating the HTML loses it.

**Headers:** a **desktop Chrome on macOS** User-Agent, a browser-style `Accept` (`text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8`) and `Accept-Language: en-US,en;q=0.9`. Redirects were followed. These are ordinary browser headers, not a workaround for a block.

**HTML parsing (the path actually used):**
- Result cards are `<li>` elements whose class includes `cl-static-search-result`. Within each card:
  - **title**: the text of the `div` with class `title`
  - **link**: the first `<a href>`
  - **price**: the text of `div.price`; the word "Free" (case-insensitive) means **0**
  - **location**: the text of `div.location`
- HTML entities are decoded and tags stripped in every field.
- **Id:** the last path segment of the link (newer URLs end in an opaque token such as `8RVoiJRvuGzSuvFXGxpcZo`; older ones end in a number plus `.html`).
- **Location text:** `<site>: <location>` when a location is present, else just the site.
- Image: see photos below. Shipping text is always "Local pickup".

**Photos (JSON-LD):** the cards carry no images. The page embeds a `<script id="ld_searchpage_results">` holding a schema.org `ItemList`. Each `itemListElement[].item` has a `name` and an `image` (a list, or a single string).
- Build a map from the **decoded, trimmed name** to a queue of first-image URLs, in page order. Only `https://` image URLs are accepted, so a `javascript:` URL is dropped.
- For each card in order, **pop the next image from its title's queue**. This handles repeated titles correctly. A card with no match gets no image.
- The JSON-LD has no URLs and its length can differ from the number of cards, which is why matching is by title.
- **Bad JSON in that script is ignored**: the cards still parse, just without images.

**RSS parsing:** the old code still had an RSS parser (`<channel><item>` with title, link, description, pubDate; price parsed from the title, else from the description; id from the link's last segment minus `.html`), but **search never used it**. ⚠ **Review:** I believe Craigslist retired search RSS. Suggest not building it unless a live check shows it still works.

**Availability check:** only for `https://…craigslist.org/…` URLs, otherwise unknown. GET the posting with the same headers.
- 404 or 410 → gone. Any other non-200 → unknown.
- 200: the page text says "This posting has been deleted", "This posting has expired" or "flagged for removal" → **gone**. Otherwise, if the HTML contains `id="postingbody"` → **live**. Otherwise → unknown.

**Details:** not implemented in the old repo. The design says the posting page gives them; `#postingbody` is the description. Learn the rest from a live capture.

## 4. OfferUp

**Search:** GET `https://offerup.com/search?q=<q>&radius=<miles>` (radius from config, default 30), with a desktop Chrome User-Agent and `Accept-Language`. **Location goes in a cookie** named `ou.location`, whose value is URL-encoded compact JSON with `city`, `state`, `zipCode`, `longitude`, `latitude` and `source` (`"user"` for an override, `"default"` for the configured default).
- A `lat,lon` override produced city "Custom", state "US", ZIP "00000" with those coordinates. A small built-in table mapped about 10 city names (with and without the state, e.g. "new york" and "new york ny") to city, state, ZIP and coordinates. Same ⚠ **Review** point as Facebook's city table.

**Parsing:** read the JSON in `<script id="__NEXT_DATA__">`. With no such script, return no results. **Walk the whole JSON tree** and collect every object whose `__typename` is `ModularFeedListing` and that has a non-empty `title`; the feed's nesting changes, so don't hard-code a path. (In the old test it sat at `props.pageProps.searchFeedResponse.tiles[]`.)
- **Id:** `listingId`, else `id`. **Title:** `title`. **Price:** `price`, a string such as `"949"`, parsed. **Image:** `image.url`. **Location text:** `locationName`.
- **URL:** `https://offerup.com/item/detail/<id>` (built).
- De-duplicate by id. Drop entries with an empty title.

**Availability and details:** none (design §6.2: item pages sit behind Cloudflare). Return unknown.

## 5. eBay (Browse API)

**Hosts:** production only, `https://api.ebay.com`. The old code had a sandbox switch; **Dealscope refuses sandbox keys** instead (design §6.2).

**App token:** POST `https://api.ebay.com/identity/v1/oauth2/token`.
- `Authorization: Basic base64(<app id>:<cert id>)`.
- Form body: `grant_type=client_credentials`, `scope=https://api.ebay.com/oauth/api_scope`.
- Cache the `access_token` until `expires_in` (default 7200 s) **minus 300 s** has passed, but always for at least 60 s.
- The old code also accepted a ready-made access token from config. Dealscope's design names only the client id and secret; adding a token option is optional.
- Missing credentials: the source is unavailable, and its status lists what's needed.

**Search:** GET `/buy/browse/v1/item_summary/search`.
- Headers: `Authorization: Bearer <token>` and `X-EBAY-C-MARKETPLACE-ID` (config, default `EBAY_US`).
- Params: `q`; `limit` (at most 200; the old code asked for max(requested, 50) up to 200); optional `sort=price`; optional `filter`, a comma-joined list of:
  - price: `price:[<min>..<max>]`, two decimals, with either side left empty when not given
  - condition: `conditions:{<ids>}`. Condition IDs: new → `1000`, open box → `1500`, refurbished → `2000,2010,2020,2030`, used → `3000`; "any" sends no filter.
- The old code ran **each query twice in parallel, once in best-match order and once sorted by price**, merged the results, de-duplicated them (§7.6), then sorted with likely accessories and model mismatches last, then by total price.
- Fields used from each `itemSummaries[]` entry:
  - id: `itemId`, else `legacyItemId`
  - `title`, `itemWebUrl`
  - price: `price.value` and `price.currency`
  - condition text
  - image: `image.imageUrl`
  - location: `itemLocation` city, stateOrProvince, country and postalCode, comma-joined
  - shipping: the **first** `shippingOptions` entry's `shippingCost.value`
  - `buyingOptions[0]`
- **Never store `seller.username` or `seller.feedbackPercentage`**: the old code did; Dealscope must not (design §7.7).
- **Shipping text:** cost 0 → "Free shipping"; a cost → "Shipping $X.XX"; no cost but an option → that option's `shippingCostType`; no options → none. **Total** = price + shipping (shipping counts as 0 when unknown); no price means no total.
- **Condition mapping** (case-insensitive text match, checked in this order): contains "certified" or "refurb" → refurbished; "open" → open box; "used" or "pre-owned" → used; "new" → new; else unknown.

**Item details:** GET `/buy/browse/v1/item/<itemId>`. 404 → none. It used the same fields, plus `estimatedAvailabilities[0].estimatedAvailabilityStatus`. The design adds `fieldgroups=PRODUCT` for item specifics, MPN and category (§7.2). The old code didn't use those, so there's nothing more to learn from it here.

**Don't carry over:**
- **Hand-written query variants** (DJI Pocket 4P aliases), which break the no-product-lists rule.
- The "sold comps" tool, which labelled active listings as sold.
- The eBay page scraper.

## 6. Search operators

Rules (all pinned by the old tests):
- A query is a list of tokens: a **quoted phrase** (`"…"`, optionally preceded by `+` or `-`; an unclosed quote runs to the end of the input) or a **bare word** (any run of non-spaces, optionally starting with `+` or `-`). Inside a term, runs of whitespace collapse to one space.
- `-term` → **excluded**. `+term` → **required**. A quoted phrase without a sign is **required too**. Plain words are neither, so they don't filter titles.
- **Sources are sent only the positive terms** (plain plus required, in order), joined by spaces. Excluded terms are never sent.
- A term that is nothing but signs or punctuation (a lone `-` or `+`) is ignored.
- **Only excluded terms → error:** "Add at least one search word; -words only exclude."
- Required and excluded lists are de-duplicated, keeping first-seen order.
- **Matching a title:** lowercase both, turn every non-alphanumeric run into a space, collapse spaces. Every required term must appear as a **substring** of the normalized title, and no excluded term may. So `-gps` also drops "GPSMAP", and "Vivosmart-4" matches `+vivosmart`.
- The raw query is kept as typed (for re-runs). Filtering happens after the sources answer, and the number of titles filtered out is reported.
- For scoring and similarity, use the positive text; if parsing fails, use the raw query.

Scenarios:
| Input | Sent to sources | Required | Excluded |
|---|---|---|---|
| `garmin -nuvi -gps +vivosmart "heart rate" -"apple watch"` | `garmin vivosmart heart rate` | vivosmart, heart rate | nuvi, gps, apple watch |
| `garmin fenix 7 x-large` | the same text | none | none (no filters; matches anything) |
| `garmin - + fenix` | `garmin fenix` | none | none |
| `-nuvi -gps` | error | | |

Title checks for `garmin -gps +vivosmart`: "Garmin Vivosmart-4 tracker" ✓; "Garmin Vivosmart with GPSMAP mount" ✗ (substring exclude); "Garmin Forerunner" ✗ (missing required).

End to end: a fake source returning "Garmin Vivosmart 4", "Garmin Nuvi 50", "Garmin GPS 60" and "Garmin Fenix" for `garmin -nuvi -gps +vivosmart` receives the query `garmin vivosmart`. Only "Garmin Vivosmart 4" is kept, filtered-out count 3, and the stored query is the original text.

## 7. Scoring helpers (pricing)

### 7.1 Price parsing
- No value → none. A number → itself if ≥ 0, else none.
- Text: remove commas, then take the **first** number, with an optional `$`, optional spaces, and an optional **two-digit** decimal part. No number → none.
- Scenarios: "$1,299.99" → 1299.99; "Free shipping" → none; 42 → 42.
- Known weaknesses to fix in the new version: "2 for $50" gives 2; "$1.5k" gives 1.5; one-digit decimals ("$9.5") lose the decimal. Craigslist's "Free" is handled by the source, not here.

### 7.2 Text normalization
Lowercase, replace every character that isn't a–z, 0–9 or a space with a space, then trim. (Inner spaces weren't collapsed; splitting on whitespace hid that.) Design §16 asks for much more: accents ("fēnix"), units ("51 mm"), generation markers. This is only the baseline.

### 7.3 Product key (old grouping)
Normalized title tokens, minus stop words (the, a, an, for, with, and, or, new, used, open, box) and single characters, first 8 tokens. "New Sony WH-1000XM5 Wireless Headphones" → "sony wh 1000xm5 wireless headphones". The catalog replaces this; record it only as a fallback idea.

### 7.4 Title similarity
On normalized text: **token overlap** = shared tokens ÷ query token count; **fuzzy** = a sequence-similarity ratio between the two whole strings (Python's difflib ratio), scaled by 0.8. Similarity = the larger of the two. Empty input → 0. Any reasonable string-similarity ratio will do; it doesn't need to match difflib exactly.

### 7.5 Accessory detection
Accessory terms: adapter, cable, case, charger, charging, clip, connector, cord, cover, earpad(s), filter(s), film(s), glass, grip, handle, hinge, kit(s), kickstand, lens, magnetic, mount, pads, part(s), protector, repair, replacement, shade, shield, skin, sleeve, stand, strap, sunshade, tripod, viewfinder, accessory, accessories. **Add "band"** (build plan; the old repo scored a Fenix 3 band at 86). "strap" was already there.

A title is an **accessory mismatch** when it contains at least one accessory term, **and** either:
- the title contains "compatible with" or "for " (with the trailing space), or
- some accessory term in the title isn't in the query.

Scenarios (query "Sony WH-1000XM5 headphones" or "DJI OSMO Pocket 4P"):
- "USB charging cable for Sony WH-1000XM5 headphones" → accessory
- "Split Filter Kit for DJI Osmo Pocket 4P" → accessory (exact model token present doesn't save it)
- "Genuine Osmo Pocket 4P(Pro) Vlog Combo Accessories" → accessory (plural)
- "2PCS … Tempered Glass Film For DJI Osmo Pocket 4P/4/3 Remote Viewfinder" → accessory
- "For DJI Osmo Pocket … Quick Release Folding Sunshade Sun Hood Shield" → accessory

⚠ **Review:**
- **"kit" and "lens" conflict with the camera configuration axis** (body vs kit, design §7.2): a "Sony a7 III kit with 28-70mm lens" is the product, not an accessory. Suggest dropping "kit", "kits" and "lens" from the generic list, and letting eBay's category tell accessories apart (design §7.2: "accessories are excluded by category").
- The bare "for " trigger is broad ("Fenix 8 for sale"). Suggest requiring "for" followed by a brand or model word, or relying on category.

### 7.6 Model-token mismatch
- Model tokens = query tokens of 2+ alphanumeric characters that contain a digit (e.g. "4p", "1000xm5", "fenix" is not one, "8" is too short).
- **Mismatch** when any model token from the query is missing from the title's tokens. "DJI OSMO POCKET 4 - CREATOR COMBO" mismatches query "DJI OSMO Pocket 4P"; "DJI OSMO Pocket 4P Creator Combo" doesn't.
- There was also a special case: "iphone <n>" in both query and title with different numbers → mismatch. ⚠ **Review:** that's a product-specific rule. Suggest generalizing it to "the same family word followed by a different number", or leaving it to catalog classification.

### 7.7 De-duplication
In order:
1. Drop later listings whose URL, with the query string and trailing slash removed and lowercased, was already seen.
2. Among listings with the same **(source, normalized title)**, keep the one with the lowest effective price (total with tax, else total, else price; no price counts as infinitely expensive).

Scenario: two eBay "DJI Osmo Pocket 4P Standard Combo" listings at 829 and 759 → only the 759 one is kept.

⚠ **Review:** step 2 **merges different listings that share a title**. On Craigslist two separate "Garmin gps" postings are distinct items (the old Craigslist photo test relies on that). In Dealscope, identity is (source, id), and observations should be recorded for every listing. Suggest URL/id de-duplication only within a run, with same-title collapsing (if any) done only for display.

### 7.8 The old deal score (for reference; design §11 replaces it)
Base 0–100:
- **Price part** (min, max and mean over priced listings that aren't accessory or model mismatches; over all priced listings if none qualify):
  - no price → 15, with a warning
  - min ≠ max → 55 × (1 − (price − min) ÷ (max − min))
  - else 45
- **Relevance**: similarity × 22.
- **Source bonus**: eBay 10, Craigslist 4, others 3.
- **Condition**: new, open box or refurbished +8; used +4.
- **Shipping**: "free" +5; "pickup" +2.
- **Penalties**: accessory −70 and score capped at 30; model mismatch −65 and capped at 35.
- **Warnings**: weak title match (similarity < 0.35); local listing ("verify seller identity and availability") on Craigslist.
- **Reason text** (joined with "; "):
  - "lowest observed price", or "below the observed average price of $X", or "price within the observed result range", or "price unavailable"; "price" reads "shipped total" when shipping was known
  - "strong title match" (≥ 0.75), "reasonable title match" (≥ 0.45) or "weak title match"
  - "condition: …"

Scenarios worth keeping as ranking tests:
- the cheaper of two identical listings ranks first
- an accessory ranks below the real product even when much cheaper
- the price baseline ignores accessories (a $9.98 film doesn't make a $759 camera look expensive)
- **a lower shipped total beats a lower item price**: 825.90 with free shipping beats 759 + 99.99 shipping, and the reason says "shipped total"
- a model-variant mismatch ranks below the exact model even when cheaper

### 7.9 The old personal score (for reference)
Starting from the deal score, clamped to 0–100, with notes like "+5 price down 10% from $200":
- **price-drop boost**: half a point per percent below the listing's highest recorded price, capped at +12
- **passed**: −50 ("you passed on it")
- **too much**: −35 ("too much (target $150)"); once the target is met, +15 ("at or under your $150 target", or "dropped since you said too much")

**Target met** = marked too much, has a current price, and either price ≤ target (+0.005 tolerance) or, with no target, price < the price when marked (−0.005). Scenario: deal score 80, marked too much at $220 with target $150 → 45. Seen later at $145 → target met: 80 + 15 + 12 (34 % drop, capped) → clamped to 100.

## 8. Image cache and proxy

- **Allowed hosts** (exact, or a suffix when written with a leading dot): `.fbcdn.net`, `images.craigslist.org`, `images.offerup.com`, `i.ebayimg.com`. The old list also had `m.media-amazon.com` and `.gstatic.com` for Amazon and Google Shopping, which are out of scope, so drop them.
- **URL rules:** `https` only, a non-empty host, and port 443 or none. Host comparison is case-insensitive. A suffix must match exactly at the end, so `evilfbcdn.net` fails `.fbcdn.net`, and `images.craigslist.org.evil.com` fails.
  - Rejected in the tests: `http://…`, `https://127.0.0.1/…`, `https://images.craigslist.org:8443/…`, `file:///etc/passwd`, `https://example.com/…`.
- **Cache key:** SHA-256 of **host + path, ignoring the query string**, because Facebook re-signs the same photo on every search. Requesting the same photo with a different signature hits the cache, with no second download.
- **Accepted types:** jpeg (`.jpg`), png, webp and gif, chosen by the response `Content-Type` (parameters after `;` ignored). File name = key + extension. Look for an existing file under any of the four extensions.
- **Fetch:**
  - 10 s timeout, **no redirects**, streamed with an **8 MB cap**
  - errors: non-200 → 502 "image host answered N"; non-image type → 502; over 8 MB → 502; network error → 502; disallowed or missing URL → 400
  - a redirect counts as a non-200, so nothing is followed
  - after a failure, nothing may be left in the cache folder
- **Write** to a temporary `.part` file in the same folder, then rename it into place. In Dealscope that folder is `data/images/`, inside the home.
- **Each time a cached photo is served, update its modification time.** The mtime then records when the photo was last shown, and pruning uses it.
- **Prune** (returns how many files were removed):
  - keep photos of "kept" listings (saved, noted, compared, or marked too much) **at any age**
  - remove photos of listings that no longer exist
  - remove photos not shown for N days (default 30)
  - remove `.part` files older than 1 hour
  - **leave files that aren't ours** (other extensions)
  - scenario: kept and 400 days old stays; shown 2 days ago stays; shown 45 days ago goes; listing gone goes; a 1-day-old `.part` goes; `notes.txt` stays → 3 removed
- Design §12 extends the kept set (feedback, want matches) and adds pre-warming after runs.
- The old page set `<meta name="referrer" content="no-referrer">`, and the UI always loaded photos through the proxy. Keep both.

## 9. Behavior scenarios from the old tests (history, refresh, marks)

These are the old repo's state rules, recast for Dealscope's facts-and-derived-states model (runs, observations, availability checks). Where the old repo stored a flag, Dealscope derives it.

**Searches and refresh**
1. Refreshing a search **merges into the same search**: same id, no new search row. Listings it didn't see before are **new**. Listings seen again get their current price. Listings not returned stay in the search.
2. **A fresh search has nothing flagged new or gone.**
3. A listing found by two searches is **one listing**, with its latest price, and "seen in" lists both searches.
4. **Results from a source that failed in this run are not marked missing.** They count as seen, so no false "gone" and no stale "dropped".
5. Re-running keeps hides, and the search's `-word` filters still apply on refresh.
6. Refreshed searches sort first in the recent list.
7. Refresh-all re-runs every search in place and summarizes each (new count, the new listings).

**Missing vs gone**
8. A listing not returned by the latest run is **missing** ("not in latest results"), **not gone**.
9. After each refresh, **check up to 10 missing listings**, skipping hidden and already-gone ones. The old code ordered them by result position; design §12 says oldest-seen first.
10. Check results:
    - **live** → it counts as seen this run (no longer missing; the UI shows "still up")
    - **gone** → gone **everywhere**, in every search
    - **unknown, or the check raised an error** → stays missing, never gone
    - a listing already known gone isn't checked again
11. **Seeing a gone listing in results again brings it back** (live).

**Prices**
12. Price history records **changes only**: an unchanged price on a later run adds no point. First price, peak price and number of price points are derived. "Changed at" stays empty while the price never changed. (In Dealscope every observation is stored and changes are derived; the outcome must be the same.)
13. **Dropped this run** is per search: compare the price in this run with the price **this search** last saw. A lower price seen by another search in between doesn't count. Up → not a drop. Unchanged → not a drop.
14. On the next run with no change, the "dropped this run" flag clears, but the **overall drop** (below the first price, or below the peak) stays.
15. Price drops of hidden listings aren't counted in the search's dropped count, though the row still knows its drop.
16. "Price drops" lists listings whose current price is below the **highest** price recorded.

**Hides, marks, notes**
17. **Hiding is per search**: hiding a listing in one search doesn't affect another. Hiding an already-hidden listing changes 0. Unhide works. **Hiding a listing that isn't in the search fails, and nothing is partly applied.**
18. Statuses: **interested, contacted, bought, passed**. Saving defaults to "interested". Unsaving keeps comments. Listing saved items filters by status. Dealscope's design narrows the verdict to saved, passed or bought (design §5); "contacted" isn't in it. ⚠ **Review:** add "contacted", or drop it.
19. **Too much** applies to the listing everywhere and **doesn't hide it**: it sinks until its target is met. Marking stores the price at the time. Updating the target **keeps the original price at verdict**. A negative target is rejected. Clearing removes the verdict. The price-target list puts met targets first.
20. Comments carry an author (user or Claude) and survive unsaving.
21. Deleting a search removes listings **only if nothing else uses them**: another search, a status, a comment, a comparison or a too-much target. A listing with only a target survives.
22. Comparisons: create with listings, reorder and replace items, add notes ("Claude: buy the 7 Pro"), count items, delete.
23. The preferences note starts empty. Replacing it records who did it. Adding a line appends it as a bullet ("- sapphire only") and records Claude as the author.
24. **Shopping context** collects the preferences, saved listings (minus passed), passed listings, price targets (with target met), listings that have notes but aren't saved, comparisons, and recent searches with their counts (results, hidden, new, dropped, at target, gone, location). Each listing carries its notes with author and time.
25. **Passed listings sink** in the personal ranking, and the ranking shows the reason.

**API conventions the old UI relied on**
26. Writes need a JSON body (415 otherwise). A foreign Host header was refused (400 in the old repo; Dealscope uses 421). An unknown listing returns 404. A bad status value returns 400 with "status must be one of …". Deleting a search returns 204, and a second delete returns 404. Comment creation returns 201 with author "user". Hide input must be a list of keys: a bare string is 400, an unknown key is 404.
27. UI static files were served with `Cache-Control: no-cache`.

## 10. Web UI behavior worth keeping

Design §13 "Core features" already lists most of it. Old details it doesn't spell out:
- **Routes** are hash-based: home, `#/search/<id>`, `#/compare/<id>`, `#/saved`, `#/preferences`.
- **The UI refreshes when the window regains focus** (Claude may have changed things), unless there are unsaved preference edits or a field has focus. It also re-polls the sidebar every 15 s. Escape closes the drawer.
- **Default filters:** hide passed **on**. Saved only, show hidden, new only, dropped this run and hide too much start off. The free-text filter matches title and location. Source dropdown. Min/max price filter, where a listing without a price fails a set bound. The counted toggles ("New only (N)", "Dropped this refresh (N)", "Show hidden (N)", "Hide too much") **appear only when N > 0**.
- **Sorting:** **missing values always sort last** whichever direction. Default sort is score, descending; the score shown is the personal score if any, else the deal score. Status sorts in the order interested, contacted, bought, passed. Notes sort by comment count.
- **Columns:** select, thumbnail, title, price, source, location, score (search view only), status, notes (💬 count), hide (search view only).
- **Row badges and classes:** new ("Found by the latest refresh"); gone, with "(checked X ago)"; "not in latest results"; drop or rise tags beside the price ("↓ $50", "↑ $20"); too much, and target met; rows styled differently when passed, hidden, gone or too much. Score cell: "Deal score N" with "was N" when personal adjustments changed it.
- **Hide shows a toast with Undo.** Status is a select on each row. The "$" button asks for a target price: empty means too much with no target, and cancel does nothing.
- **Compare bar:** select rows, then "New comparison" (with a name prompt) or "Add to existing…"; the sidebar shows "Select results to compare" when empty. Compare cards highlight the best price.
- **Drawer:** listing details (condition, shipping, shipping cost, location, first and last seen, the searches it appeared in), "Open listing ↗" (opened with `rel="noopener noreferrer"`), the too-much section, price history newest first with a summary of the overall change, and notes with "Add a note…". Clicking the open row again closes it.
- **Sidebar:** "★ Saved (N)", comparisons with item count and age, recent searches with location and age ("No searches yet" when empty).
- **Search form:** query (placeholder "e.g. garmin fenix -band +sapphire", with a tooltip explaining the operators), location, condition (any, used, new), min and max price, source picker.
- **Safety rules:** build the DOM with `h()`, never `innerHTML` with data; `safeUrl` allows only http(s) links. Both are already in the design.

## 11. MCP instructions: intent of the old text

The old instructions told the agent:
- the user keeps a shopping workspace in a web UI (saved listings with statuses and notes, too-much verdicts with targets, hides, comparisons, a preferences note), and it is **their standing instructions**
- **load the context once per conversation** before any shopping answer, and apply it:
  - follow the preferences
  - don't recommend passed or gone listings (say so if asked about one)
  - for too-much listings, say whether the current price meets the target
  - use the user's and Claude's earlier notes when describing listings
- **prefer refreshing an existing search over starting a near-duplicate**, so new listings, drops and hides carry over
- explain the personal ranking notes when they changed the order
- record lasting preferences stated in chat, notes on specific listings, and "too expensive" verdicts with the matching tools

Design §10.3 already contains all of this, adapted to the new tools (`get_context`, `find_deals`, wants, feedback, claims, suggestions). Nothing else needs carrying over. The old resources (source status, a scoring explainer) and the "deal hunter" prompt template have no counterpart in the design and aren't needed.

## 12. Config knobs the old repo had (names only)

These map onto Dealscope config or user settings in milestone 2:
- Facebook search radius in km (default 16)
- OfferUp radius in miles (default 30)
- Craigslist site list (comma-separated)
- HTTP timeout (default 15 s)
- default results per source
- image cache age in days (default 30)
- eBay app id, cert id, optional ready-made access token, marketplace id (default `EBAY_US`)

Location defaults move to the per-user home location. The sandbox flag isn't carried over (sandbox keys are refused).

## 13. Review decisions (2026-12-12)

1. **Location:** users type a city and a radius, never coordinates. Dealscope resolves the city itself, so the old hand-written city tables go. How the city gets resolved is still a proposal for the design, waiting on the user. (§2, §4)
2. **Craigslist RSS:** don't build it. (§3)
3. **Accessory terms:** remove "kit", "kits" and "lens"; narrow the bare "for " trigger; add "band". (§7.5)
4. **iPhone rule:** drop it. Product-specific rules break the no-product-lists rule, so classification handles this. (§7.6)
5. **Same-title de-duplication:** don't do it. De-duplicate only by (source, listing id); listings that share a title all show, in case they really differ. (§7.7)
6. **"contacted" status:** drop it. The design's verdicts (saved, passed, bought) stay as they are. (§9, item 18)
7. **Facebook and Craigslist details:** learn the page structure from live captures in milestone 2. (§2, §3)
