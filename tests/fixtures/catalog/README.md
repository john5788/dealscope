Synthetic eBay catalog samples for the mining tests (design §7.2, §16). Every title, part
number, barcode, ePID and price is invented. They reproduce the patterns live samples showed in
December 2026, not their data, which is never committed (design §7.7):

- **batteries** ("milwaukee m18 6.0 battery"): one product under two ePIDs with two spellings of
  its part number; a 2-pack and a starter kit with their own part numbers; Model fields that are
  the line ("M18"), the product line's long name, or the part number; adapters phrased "for
  Milwaukee M18"; chargers in their own category
- **cameras** ("sony a7 iv"): the body under two ePIDs, two part number spellings and one barcode;
  the kit with its own part number; the a7 III that comes up too; batteries phrased "for Sony"
- **watches** ("garmin fenix 8"): sizes and displays as separate products, each in two colours
  with their own part numbers and colour-named eBay product titles; both colours' sellers use
  both title styles, some naming the listing's own colour; varied Model fields ("Fenix 8",
  "Garmin Fenix 8", "Fenix 8 47mm"); the Fenix 7; bands in their own category
- seller mistakes, built inline in `tests/mining.test.ts`: a typo'd part number beside the
  product's barcode, an eBay product attached to two editions, an MPN field naming two products,
  listings eBay links only by product ID, noisy item specifics, a word one seller put in Color
- only the first items of each product carry item details (item specifics, barcode, eBay product
  data); the rest are summaries, as in a real sample

`samples.ts` builds the items; `tests/helpers/ebay-catalog.ts` serves them as Browse API
responses so the acceptance test goes through the real eBay source.
