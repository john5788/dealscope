// SPDX-License-Identifier: AGPL-3.0-or-later
// Feedback, preferences, market knowledge permissions and ranked results through the services
// (design §7.5, §7.9, §11, §16).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { getModelByKey } from "../src/db/repo/catalog.ts";
import { signalsFor } from "../src/db/repo/conditions.ts";
import { factualReasonsFor, getFeedback } from "../src/db/repo/feedback.ts";
import { visibleObservations } from "../src/db/repo/market.ts";
import { getMarks } from "../src/db/repo/marks.ts";
import { listNotes } from "../src/db/repo/notes.ts";
import { getPreferences, listSuggestions } from "../src/db/repo/preferences.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { applyMining } from "../src/services/catalog.ts";
import { clearFeedback, FeedbackError, giveFeedback } from "../src/services/feedback.ts";
import {
  addListingNote,
  addMarketObservations,
  deleteMarketObservation,
  MarketError,
  updateMarketObservation,
} from "../src/services/market.ts";
import {
  feedbackSuggestions,
  resolveSuggestion,
  suggestPreference,
} from "../src/services/preferences.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { executeRun } from "../src/services/runs.ts";
import { searchResults } from "../src/services/search-results.ts";
import { createWant, wantMatches, wantResults } from "../src/services/wants.ts";
import type { RawListing } from "../src/sources/types.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

const NOW = "2026-12-15T10:00:00.000Z";
let db: Database;
let me: number;
let friend: number;
let f8: number;
let n = 0;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  f8 = getModelByKey(db, "garmin|fenix|8")?.id ?? 0;
});

async function observe(
  userId: number,
  listings: RawListing[],
  query = "garmin",
): Promise<{ ids: number[]; searchId: number }> {
  const cl = fakeSource("craigslist");
  cl.script = [page(...listings)];
  const searchId = insertSearch(db, {
    userId,
    kind: "saved",
    name: query,
    query,
    createdBy: "user",
    createdAt: T0,
  });
  await executeRun(fakeDeps(db, [cl]), { userId, searchId, trigger: "ui" });
  const ids = listings.map(
    (l) =>
      db
        .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
        .get(l.sourceListingId)?.id ?? -1,
  );
  return { ids, searchId };
}
const fenix = (price: number, title = "Garmin Fenix 8 51mm Sapphire") =>
  item(`f${++n}`, price, title);
const score = (userId: number, id: number) =>
  scoreListings(db, userId, [id], { query: "garmin fenix 8", now: NOW }).get(id);

describe("feedback", () => {
  test("too expensive records the verdict and target; the ranking says so", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(640)]);
    giveFeedback(
      db,
      me,
      {
        listingId: id as number,
        vote: -1,
        reasons: ["too_expensive"],
        targetPrice: 560,
        by: "user",
      },
      NOW,
    );
    expect(getMarks(db, me, [id as number]).get(id as number)).toMatchObject({
      targetPrice: 560,
      priceAtVerdict: 640,
      tooMuchAt: NOW,
    });
    expect(score(me, id as number)?.reasons).toContain("above your $560 target");
  });

  test("not interested is a pass", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    giveFeedback(
      db,
      me,
      { listingId: id as number, vote: -1, reasons: ["not_interested"], by: "user" },
      NOW,
    );
    expect(getMarks(db, me, [id as number]).get(id as number)?.verdict).toBe("passed");
  });

  test("personal reasons stay private; factual ones warn friends, counted once a person", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    giveFeedback(
      db,
      me,
      { listingId: id as number, vote: -1, reasons: ["too_expensive", "damaged"], by: "user" },
      NOW,
    );
    expect(factualReasonsFor(db, [id as number]).get(id as number)).toEqual([
      { userId: me, reasons: ["damaged"] },
    ]);
    const theirs = score(friend, id as number);
    expect(theirs?.warnings).toContain("flagged damaged by 1 person");
    expect(theirs?.reasons.some((r) => r.includes("target") || r.includes("expensive"))).toBe(
      false,
    );
    // A factual reason also writes a condition signal, attributed.
    expect(
      signalsFor(db, [id as number])
        .get(id as number)
        ?.map((s) => [s.signal, s.source, s.userId]),
    ).toContainEqual(["damaged", "user", me]);
  });

  test("wrong product makes it a mismatch for your wants", async () => {
    const w = createWant(db, me, { spec: "Fenix 8 51mm", createdBy: "user" }, NOW);
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    expect(wantMatches(db, me, w.wantId)[0]?.level).toBe("match");
    giveFeedback(
      db,
      me,
      {
        listingId: id as number,
        vote: -1,
        reasons: ["wrong_product"],
        note: "it's a Fenix 7",
        by: "user",
      },
      NOW,
    );
    expect(
      wantMatches(db, me, w.wantId).find((m) => m.listingId === id)?.level ?? "gone from the list",
    ).not.toBe("match");
  });

  test("the assistant's feedback is attributed, needs evidence for facts, and counts at half weight", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    expect(() =>
      giveFeedback(db, me, { listingId: id as number, reasons: ["damaged"], by: "agent" }, NOW),
    ).toThrow(FeedbackError);
    giveFeedback(
      db,
      me,
      {
        listingId: id as number,
        reasons: ["damaged"],
        note: "photo 3 shows a cracked bezel",
        by: "agent",
      },
      NOW,
    );
    expect(getFeedback(db, me, id as number, "agent")?.author).toBe("agent");
    const after = score(me, id as number);
    expect(after?.reasons).toContain("damaged");
    expect(after?.reasons).toContain("Your assistant: damaged");
  });

  test("new feedback replaces the old, effects included; clearing removes them", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    giveFeedback(
      db,
      me,
      { listingId: id as number, vote: -1, reasons: ["damaged"], by: "user" },
      NOW,
    );
    giveFeedback(db, me, { listingId: id as number, vote: 1, reasons: [], by: "user" }, NOW);
    expect(
      signalsFor(db, [id as number])
        .get(id as number)
        ?.some((s) => s.source === "user"),
    ).toBe(false);
    giveFeedback(
      db,
      me,
      { listingId: id as number, vote: -1, reasons: ["for_parts"], by: "user" },
      NOW,
    );
    clearFeedback(db, me, id as number, "user", NOW);
    expect(
      signalsFor(db, [id as number])
        .get(id as number)
        ?.some((s) => s.source === "user"),
    ).toBe(false);
    expect(() => clearFeedback(db, me, id as number, "user", NOW)).toThrow(FeedbackError);
  });

  test("already sold asks for an availability check", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    expect(
      giveFeedback(db, me, { listingId: id as number, reasons: ["sold"], by: "user" }, NOW),
    ).toEqual({
      checkAvailability: true,
    });
  });

  test("unknown reasons are refused, with the list", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    expect(() =>
      giveFeedback(db, me, { listingId: id as number, reasons: ["meh"], by: "user" }, NOW),
    ).toThrow("Unknown reason meh");
  });
});

describe("preferences learned from feedback", () => {
  test("a pattern becomes a suggestion; accepted, it's a visible rule; dismissed, it's not proposed again", async () => {
    const { ids } = await observe(
      me,
      [1, 2, 3].map(() => fenix(150, "Garmin Fenix 8 51mm for parts")),
    );
    for (const id of ids) giveFeedback(db, me, { listingId: id, vote: -1, by: "user" }, NOW);
    const [s] = feedbackSuggestions(db, me);
    expect(s?.body).toBe("You usually skip listings for parts");
    // Nothing applies until accepted.
    const id = ids[0] as number;
    expect(score(me, id)?.reasons).not.toContain("You usually skip listings for parts");
    const sid = suggestPreference(db, me, s as NonNullable<typeof s>, NOW);
    expect(feedbackSuggestions(db, me)).toEqual([]);
    resolveSuggestion(db, me, sid, "accept", NOW);
    expect(score(me, id)?.reasons).toContain("You usually skip listings for parts");
    expect(getPreferences(db, me)?.body).toContain("You usually skip listings for parts");
    // My rule is mine.
    expect(score(friend, id)?.reasons).not.toContain("You usually skip listings for parts");
    expect(listSuggestions(db, friend)).toEqual([]);
  });
});

describe("market knowledge permissions", () => {
  test("only the reporter or the owner can change an observation; private ones are invisible", () => {
    const [mine] = addMarketObservations(
      db,
      friend,
      [{ kind: "sold", modelId: f8, price: 500 }],
      NOW,
    );
    const [secret] = addMarketObservations(
      db,
      friend,
      [{ kind: "sold", modelId: f8, price: 400, visibility: "private" }],
      NOW,
    );
    // The owner can edit a member's shared observation...
    updateMarketObservation(db, me, mine as number, { price: 510 });
    // ...but not see their private one.
    expect(() => deleteMarketObservation(db, me, secret as number)).toThrow("No such observation");
    expect(visibleObservations(db, me).map((o) => o.price)).toEqual([510]);
    // A member can't edit someone else's.
    const [owners] = addMarketObservations(
      db,
      me,
      [{ kind: "retail", modelId: f8, price: 649 }],
      NOW,
    );
    expect(() => updateMarketObservation(db, friend, owners as number, { price: 1 })).toThrow(
      MarketError,
    );
  });

  test("observations are checked against the catalog", () => {
    expect(() => addMarketObservations(db, me, [{ kind: "sold", modelId: f8 }], NOW)).toThrow(
      "needs a price",
    );
    expect(() =>
      addMarketObservations(
        db,
        me,
        [{ kind: "sold", modelId: f8, price: 500, constraints: { size: "52mm" } }],
        NOW,
      ),
    ).toThrow("Known: 47mm, 51mm");
  });

  test("seller notes are personal", async () => {
    const {
      ids: [id],
    } = await observe(me, [fenix(600)]);
    addListingNote(
      db,
      me,
      { listingId: id as number, body: "relists weekly", topic: "seller", by: "user" },
      NOW,
    );
    expect(listNotes(db, me, id as number).map((x) => x.topic)).toEqual(["seller"]);
    expect(listNotes(db, friend, id as number)).toEqual([]);
  });
});

describe("ranked results", () => {
  test("a search's results carry scores and reasons, best first", async () => {
    addMarketObservations(
      db,
      me,
      [500, 510, 520, 530, 540].map((price) => ({
        kind: "sold" as const,
        modelId: f8,
        constraints: { size: "51mm", sapphire: "sapphire" },
        price,
      })),
      NOW,
    );
    const { searchId } = await observe(
      me,
      [fenix(560), fenix(480), fenix(25, "Garmin Fenix 8 51mm Sapphire band")],
      "garmin fenix 8",
    );
    const r = searchResults(db, me, searchId, { now: NOW, sort: "score" });
    expect(r.listings.map((l) => l.currentPrice)).toEqual([480, 560, 25]);
    expect(r.listings[0]?.reasons).toContain("$40 under reported sales ($520, 5 points)");
  });

  test("a want's view ranks by match level, then score", async () => {
    const w = createWant(db, me, { spec: "Fenix 8 51mm sapphire", createdBy: "user" }, NOW);
    await observe(friend, [fenix(600), fenix(550), fenix(500, "Garmin Fenix 8 51mm")]);
    const r = wantResults(db, me, w.wantId, NOW);
    expect(r.map((m) => [m.level, m.score > 0])).toEqual([
      ["match", true],
      ["match", true],
      ["likely", true],
    ]);
    expect((r[0]?.score ?? 0) >= (r[1]?.score ?? 0)).toBe(true);
    expect(r[0]?.reasons).toContain("matches your want");
  });
});
