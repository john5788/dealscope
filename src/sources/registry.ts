// SPDX-License-Identifier: AGPL-3.0-or-later
// Every source plugin, by name (design §6.1).
import { craigslist } from "./craigslist.ts";
import { ebay } from "./ebay.ts";
import { facebook } from "./facebook.ts";
import { offerup } from "./offerup.ts";
import type { Source, SourceName } from "./types.ts";

export const SOURCES: Readonly<Record<SourceName, Source<unknown>>> = {
  facebook: facebook as Source<unknown>,
  craigslist: craigslist as Source<unknown>,
  offerup: offerup as Source<unknown>,
  ebay: ebay as Source<unknown>,
};

export const SOURCE_NAMES: readonly SourceName[] = Object.freeze(
  Object.keys(SOURCES) as SourceName[],
);

export function isSourceName(name: string): name is SourceName {
  return Object.hasOwn(SOURCES, name);
}
