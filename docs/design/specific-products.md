# Proposal: one catalog entry per specific product

**Status:** approved and built as milestone 13 (December 2026), and folded into design §7, §8 and §9. This document stays for the reasoning and the live checks; where the two differ, [the design](design.md) is current. Differences from the proposal are in §6.

## 1. Why

The catalog stores **models with variants** (design §7.2): "Garmin Fenix 8" with size 43 / 47 / 51mm, display AMOLED / Solar and so on. A listing is a model plus variant values. That fits watches and cameras, and it's what the spikes were run on. It doesn't fit much else, and it doesn't match what people expect a catalog entry to be.

What happened in practice (December 2026):
- **The model can be a whole product line.** Adding "Milwaukee M18 6.0 High Output Battery" from a listing produced **"Milwaukee M18"**: Milwaukee's entire 18-volt range of batteries and tools, with "battery capacity: 5 / 6 / 8 / 12 Ah" as a variant.
- **What makes the product specific was lost.** "High Output" changes the price and is how the battery is known, but it wasn't learned.
- **The variants were noisy:** "5 ah" and "5.0 ah" apart, "batteries" and "battery" as capacities, "18 5" as a voltage.
- **People expect the specific item.** The person adding it expected "M18 6.0 High Output battery", not "Milwaukee M18".

The owner chose **one catalog entry per specific product** over repairing models and variants.

## 2. What eBay's data offers

Checked with live Browse API samples on 2026-12-23. Each search took 200 listings; the item details were fetched for the most common eBay products among them:

| Search | Listings linked to an eBay product (ePID) | Distinct ePIDs | Top products with a name and part number |
|---|---|---|---|
| Milwaukee M18 6.0 battery | 115 of 200 | 22 | 3 of 6 |
| garmin fenix 8 | 87 of 200 | 37 | 0 of 6 |
| sony a7 iv | 89 of 200 | 28 | 3 of 4 |

What that means:
- **eBay's own product IDs (ePIDs) can't be the identity.**
  - **Coverage:** only about half of listings have one.
  - **Duplicates:** one real product often has several. The Sony a7 IV body is under two ePIDs with the same barcode, and Milwaukee 48-11-1865 is under at least three.
  - **Empty ePIDs:** many carry no product data at all.
- **Part numbers (MPN) and barcodes (GTIN) can.** They're in item specifics and eBay product data, and often in titles too ("48-11-1865", "ILCE-7M4/B", "010-02905-20"). The spikes found MPNs on 37–53% of listings (design §7.8).
- **eBay's product titles are good names when they exist:** "Milwaukee M18 REDLITHIUM HIGH OUTPUT XC6.0 Li-Ion Battery Pack (2 Pk) - 48-11-1862", "Sony Alpha a7 IV 33MP Mirrorless Camera - Black (Body Only)".

## 3. The new shape

### 3.1 What a product is

- **A product is one specific item** you could buy new by its part number: "Milwaukee 48-11-1865 M18 HIGH OUTPUT XC6.0 battery", "Sony a7 IV body", "Garmin Fenix 8 51mm AMOLED".
- **Its identity** is its **part numbers** and **barcodes**. Several part numbers or barcodes are one product when the same listings carry them, as with eBay's duplicate ePIDs, or the Sony body's `ILCE-7M4/B` and `ILCE7M4B` with one barcode. eBay ePIDs only help connect listings to part numbers.
- **Colour doesn't make a separate product.** Garmin and others give each colour its own part number, but people shop "Fenix 8 51mm AMOLED", not "in Slate Gray". Two candidates that differ only in eBay's Color field are one product, keeping all their part numbers. See open question 3.
- **Multipacks, kits and bundles are their own products** when they have their own part number: the 2-pack 48-11-1862, the starter kit 48-59-1862S, a camera body vs a camera with a kit lens.
- **Its name** comes from eBay's product title when there is one, shortened: condition words ("NEW", "Good"), seller wording and colour come off. Otherwise it's the most common listing title, cleaned the same way. The owner can rename it.
- **Its line** groups it with its siblings: "Milwaukee M18", "Garmin Fenix 8", "Sony a7 IV", from the eBay Model field most of its listings share. Lines are for browsing and for wants like "any Fenix 8". They aren't matched against listings on their own.
- **Names sellers use:** the phrases that pick out this product among its line's siblings ("high output xc6.0", "51mm amoled"), and every spelling of its part numbers ("48-11-1865", "48111865").
- **Status:** "Still learning" or "Confirmed", as now, plus rejected and merged.

### 3.2 Learning products (replaces most of design §7.2)

Sampling stays as it is: about 200 eBay listings, with item details for about 100. Then:
1. **Collect identities.** Each detailed listing gives its part numbers, barcodes, ePID, Color field, Model field and title. Part numbers are normalized as now (punctuation and colour suffixes stripped).
2. **Group them into products.** Listings sharing a part number, barcode or ePID belong together. Groups whose eBay products differ only by Color merge.
3. **Pull in the listings without details** (the other ~100). A listing whose title contains a group's part number joins it. Otherwise it joins by its title's distinctive phrases (step 5), or it's left out.
4. **Keep a product** when at least 3 listings support it, or 1 listing with eBay product data and a part number (open question 1).
5. **Learn the names sellers use.** For each product: the title phrases common in its listings and rare in its siblings' listings, plus its part numbers.
6. **Set its line** from the Model field most of its listings share, with brand.
7. **Nothing about prices is stored,** as now (design §7.7).

What goes away: axes and their values, price-cluster axis discovery, and the "configuration" axis. Body vs kit is now two products, with their own part numbers.

Without eBay keys, products come from listing titles alone, as now: a looked-up phrase that recurs in at least 5 titles becomes a product with that phrase as its only name. Adding a product by hand works as now, and can also take a part number.

### 3.3 Recognising listings (replaces design §7.3's model and axis rules)

- **A part number or barcode in the title or description** identifies the product exactly.
- **Otherwise by name:** the product whose seller names the title contains, longest first as now.
  - **When one product is clearly ahead,** the listing is that product.
  - **When several fit equally,** the listing is "**one of these**", with a short list of candidates. "Milwaukee M18 6.0 battery" from Facebook could be the XC6.0 or the High Output XC6.0, and the title doesn't say which. That's honest, and it's where a claim or the assistant looking at the photos helps.
- **Its line** is known whenever any of its candidates share one.
- **Accessories:** the phrasing rules stay as they are.
- **Claims:** "this listing is product X" stays, people's own claims win in their view, and disputes work as now. Claims about variants go away.

### 3.4 Wants (replaces design §7.1's want column and the match rules in §7.3)

- **A want targets** one product, several products ("the 48-11-1865 or the 2-pack"), or a whole line ("any Fenix 8"), plus a target price.
- **Match levels:**
  - **match:** the listing is one of the want's products, or for a line want, any product in the line
  - **likely:** one of the listing's candidates is in the want, or only its line is known
  - **mismatch:** none of the above. As now, a provisional product or a dispute keeps a match at likely.
- **Queries:** each product's best seller name and its main part number, at most 5 per want as now.
- **"Want this kind"** from a listing: its product, or its candidates to choose from.

### 3.5 Prices (changes design §8)

- **Comparables are per product.** Same sources as now (local sales, reported sales, the estimated sale price, eBay asking prices), split by used and new.
- **Too little data for one product:** fall back to its line, saying so: "based on all Fenix 8 products; only 2 sales of this one".
- **Listings that are "one of these":** left out of comparables, like disputed ones are now.

### 3.6 The Catalog pages

- **The Catalog page lists lines,** each with its products and how many listings each has. Search finds products by name or part number.
- **A product's page:** its name, line, part numbers, barcodes, the names sellers use, recent listings and its prices.
- **Owner tools:**
  - **Kept as now:** reject, restore, delete, merge, re-check all listings.
  - **New:** rename, and move a product to another line.
  - **Changed:** split now works by part number.
- **"Add this product to the catalog"** keeps its flow (look up first, ask only if needed). Its choices become specific products.

### 3.7 Operations and the assistant (changes design §9.2)

- **Renamed or reshaped:**
  - `get_model` → `get_product`: identity, line, names, listings
  - `search_catalog` returns products with their line
  - `add_model` → `add_product`, taking a name, a line and optionally a part number
- **Wants:** `create_want` takes `productIds` or `lineId` instead of a model and constraints.
- **Claims:** `add_claim` takes a product. Variant claims go.
- **Unchanged:** the catalog owner tools (reject, restore, delete, merge), plus split by part number.
- **The MCP instructions** change to match: find products by name or part number, and want specific products or a line.

### 3.8 Upgrading

It's a new database layout, so it's a fresh install, as the owner's standing rule says. The release notes say so, and the catalog starts empty.

## 4. Open questions (defaults in brackets)

1. **When is a product real?** [At least 3 listings in a sample, or 1 listing with eBay product data and a part number. Tune on live samples.]
2. **Keeping eBay product titles as names.** The facts-only reading of eBay's licence (design §7.7) already keeps model names and part numbers. [A product title used as a name counts as a plain product fact. Owner's call, as with the §8.1(b) decision.]
3. **Colour.** [Merge products that differ only in eBay's Color field. A want can't then say "only the black one", which seems fine for second-hand shopping.]
4. **Sizes as separate products.** A Fenix 8 47mm and 51mm have different part numbers, so they're separate products in one line. ["Any Fenix 8" is a line want; "Fenix 8, 47 or 51mm AMOLED" is a want for two products.]
5. **A listing that names several products** ("lot of 2: XC6.0 and XC5.0"). [Treat as "one of these" and leave it out of comparables.]
6. **Lines from the Model field are sometimes too broad** ("M18" covers drills too). [Keep them; a line is only for browsing and line wants. The owner can move products between lines.]

## 5. Acceptance (milestone 13)

- **Batteries:** a lookup for "Milwaukee M18 6.0 battery" (live, opt-in) produces separate products for:
  - the High Output XC6.0 (48-11-1865)
  - the XC6.0 (48-11-1860)
  - the High Output 2-pack (48-11-1862)
  - the starter kit (48-59-1862S)

  All four are in the line "Milwaukee M18", and none is called "M18" alone.
- **Cameras:** "sony a7 iv" produces one a7 IV body product (two ePIDs, one barcode) and a separate kit product.
- **Watches:** "garmin fenix 8" produces products like "Fenix 8 51mm AMOLED", with colours merged.
- **Facebook titles:** "Milwaukee M18 6.0 battery" is "one of" the 6.0 products. "Milwaukee 48-11-1865 battery" is exactly the High Output XC6.0.
- **Wants:** a want for "any Garmin Fenix 8" matches a Fenix 8 51mm listing found by another user's broad "garmin" search, the acceptance case from milestone 4 restated.
- **Tests:** synthetic fixtures for watches, cameras and batteries replace the current mining fixtures. The existing suites for wants, prices, claims, ranking and the UI move to products.

## 6. As built

- **Open questions:** every default in §4 was taken.
- **Want queries** are each product's line and seller names ("fenix 8 51mm amoled"), plus the line written without spaces when it ends in a number. Part numbers aren't queries: they're stored normalized (`48111865`), without the hyphens sellers type, and marketplaces search on words.
- **"Likely: only its line is known"** applies to line wants, and to listings a want's own searches found. A product want doesn't take every listing in its line whose product is unknown: classification already decided none fits ("Milwaukee M18 5.0 battery" for a 6.0 want).
- **Name scoring** came out of the live checks: words every product in a line shares don't count, words only a sibling has count against a product ("2 pack" against the single), and a contradicted capacity ("5.0" for 6.0) rules a product out, as a contradicted size already did.
- **Market observations and notes** take a scope of `product` or `line`; the `valid_combo` note kind went with variants.
- **Title-only discovery from runs** (recurring leftover words becoming provisional models) went with models: with specific products, a run that's mostly unrecognised asks for a lookup instead.
- **Owner tools** added `rename_product` and `move_product_line`; `get_model`, `find_model` and `add_model` became `get_product`, `find_product` and `add_product`.
