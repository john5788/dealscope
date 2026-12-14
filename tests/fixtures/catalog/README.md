Synthetic eBay catalog samples for the mining tests (design §7.2, §7.8, §16). Every title, MPN,
id and price is invented. They reproduce the patterns the December 2026 spikes found, not their
data, which is never committed (design §7.7):

- messy Model fields: brand prefixes, accents, sizes and display words inside the Model field,
  family-only values ("Fenix"), and a few Model fields that contradict the title
- sellers dropping the generation from the Model field ("a7" for an a7 II)
- generation-marker spellings: II, Mark II, M2, Ⅱ, ILCE-7M2
- MPNs on about half the items, with placeholders ("Does Not Apply") and a junk value
  (`ALPHAA7II`) shared by several models
- the Garmin shape seen live: size split across "Size" and "Case Size" (sometimes as package
  dimensions), display and sapphire only in titles, "Display Type" filled on a few items, edition
  words in Model fields ("Fenix 8 AMOLED Sapphire Edition"); body vs kit only in titles and
  prices (cameras)
- accessories (bands, batteries, lenses) in their own eBay categories
- only the first `DETAILS` items carry item specifics, as in a real sample

`samples.ts` builds the items; `tests/helpers/ebay-catalog.ts` serves them as Browse API
responses so the acceptance test goes through the real eBay source.
