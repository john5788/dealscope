// SPDX-License-Identifier: AGPL-3.0-or-later
// The isolation test (design §9): for every operation, with two users, A's call never returns or
// changes B's personal data, and owner operations reject members. It runs both ways: a member
// against the owner's data, and the owner against a member's. Each operation is called with A's
// own ids, and, where it takes ids, with B's: those calls must be refused and change nothing.
// Adding an operation without a row here fails the test.
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createInvite, createToken, hashPassword } from "../src/auth/accounts.ts";
import { insertMember, setPasswordHash } from "../src/db/repo/auth.ts";
import { addAliases, addCodes, bumpCatalogVersion, insertModel } from "../src/db/repo/catalog.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { insertClient, insertGrant } from "../src/db/repo/oauth.ts";
import { putReference } from "../src/db/repo/source-reference.ts";
import type { Caller } from "../src/ops/op.ts";
import { OPS } from "../src/ops/registry.ts";
import { classifyListings } from "../src/services/classification.ts";
import { archiveWant } from "../src/services/wants.ts";
import { T0 } from "./helpers/db.ts";
import { item, page } from "./helpers/fake-source.ts";
import { type OpsWorld, opsWorld } from "./helpers/ops.ts";

const MARKER = "SECRET_B";
const B_PLACE = "Fairbanks";

/**
 * B's change log may grow from shared facts others discover (design §5.1: price changes, gone and
 * back reach everyone following a listing; a friend's claim can bring a listing into B's want).
 * What was there must stay as it was, and nothing else may be added.
 */
const FACT_NOTIFICATIONS = new Set([
  "want_match",
  "price_drop",
  "price_rise",
  "gone",
  "back",
  "target_met",
]);
function changeLogKept(
  db: Database,
  userId: number,
  before: { id: number; kind: string }[],
): boolean {
  const after = db
    .query<{ id: number; kind: string }, [number]>(
      "SELECT * FROM changes WHERE user_id = ? ORDER BY id",
    )
    .all(userId);
  const kept = JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before);
  return kept && after.slice(before.length).every((c) => FACT_NOTIFICATIONS.has(c.kind));
}
const changeLog = (db: Database, userId: number) =>
  db
    .query<{ id: number; kind: string }, [number]>(
      "SELECT * FROM changes WHERE user_id = ? ORDER BY id",
    )
    .all(userId);

/** Every personal row of one user (design §4.5), as text, to compare before and after. */
function personal(db: Database, userId: number): string {
  const q = (sql: string) => db.query(sql).all(userId);
  return JSON.stringify({
    searches: q("SELECT * FROM searches WHERE user_id = ? ORDER BY id"),
    hides: q(
      "SELECT h.* FROM search_hides h JOIN searches s ON s.id = h.search_id WHERE s.user_id = ? ORDER BY h.search_id, h.listing_id",
    ),
    runs: q(
      "SELECT r.* FROM runs r JOIN searches s ON s.id = r.search_id WHERE s.user_id = ? ORDER BY r.id",
    ),
    wants: q("SELECT * FROM wants WHERE user_id = ? ORDER BY id"),
    marks: q("SELECT * FROM listing_marks WHERE user_id = ? ORDER BY listing_id"),
    notes: q("SELECT * FROM notes WHERE user_id = ? ORDER BY id"),
    preferences: q("SELECT * FROM preferences WHERE user_id = ?"),
    suggestions: q("SELECT * FROM preference_suggestions WHERE user_id = ? ORDER BY id"),
    comparisons: q("SELECT * FROM comparisons WHERE user_id = ? ORDER BY id"),
    items: q(
      "SELECT i.* FROM comparison_items i JOIN comparisons c ON c.id = i.comparison_id WHERE c.user_id = ? ORDER BY 1, 2",
    ),
    feedback: q("SELECT * FROM feedback WHERE user_id = ? ORDER BY listing_id, author"),
    activity: q("SELECT * FROM activity WHERE user_id = ? ORDER BY id"),
    agentState: q("SELECT * FROM agent_state WHERE user_id = ? ORDER BY key"),
    settings: q("SELECT * FROM user_settings WHERE user_id = ?"),
    sourceSettings: q("SELECT * FROM user_source_settings WHERE user_id = ? ORDER BY source"),
    links: q(
      "SELECT sl.* FROM search_listings sl JOIN searches s ON s.id = sl.search_id WHERE s.user_id = ? ORDER BY 1, 2",
    ),
    // Shared market knowledge is a fact about the world the owner moderates (design §7.9); only
    // private items are personal.
    observations: q(
      "SELECT * FROM market_observations WHERE reported_by = ? AND visibility = 'private' ORDER BY id",
    ),
    modelNotes: q(
      "SELECT * FROM model_notes WHERE reported_by = ? AND visibility = 'private' ORDER BY id",
    ),
    claims: q("SELECT * FROM claims WHERE user_id = ? ORDER BY id"),
    signals: q("SELECT * FROM condition_signals WHERE user_id = ? ORDER BY rowid"),
    account: q("SELECT * FROM users WHERE id = ?"),
    tokens: q("SELECT * FROM api_tokens WHERE user_id = ? ORDER BY id"),
    sessions: q("SELECT * FROM sessions WHERE user_id = ? ORDER BY id"),
    grants: q("SELECT * FROM oauth_grants WHERE user_id = ? ORDER BY id"),
    resets: q("SELECT * FROM password_resets WHERE user_id = ? ORDER BY id"),
  });
}

interface Ids {
  /** A third person, for the owner's operations on someone else. */
  carol: number;
  invite: number;
  m1: number;
  m2: number;
  m3: number;
  m4: number;
  bListing: number;
  bListing2: number;
  aListing: number;
  aListing2: number;
  b: {
    search: number;
    want: number;
    note: number;
    comparison: number;
    suggestion: number;
    privateObservation: number;
    sharedObservation: number;
    modelNote: number;
    claim: number;
    activity: number;
    token: number;
    app: number;
  };
  a: {
    search: number;
    scratch: number;
    want: number;
    archivedSearch: number;
    archivedWant: number;
    note: number;
    comparison: number;
    suggestion: number;
    observation: number;
    modelNote: number;
    claim: number;
    activity: number;
    token: number;
    app: number;
  };
}

type Row = [name: string, own: (ids: Ids) => unknown, theirs?: (ids: Ids) => unknown];

// In call order: reads and edits first, deletions last.
const TABLE: Row[] = [
  ["get_context", () => ({})],
  ["whats_changed", () => ({ since: 0 })],
  ["list_searches", () => ({ includeArchived: true })],
  ["create_search", () => ({ query: "garmin venu", kind: "saved" })],
  [
    "update_search",
    (i) => ({ searchId: i.a.search, name: "mine" }),
    (i) => ({ searchId: i.b.search, name: "x" }),
  ],
  ["run_search", (i) => ({ searchId: i.a.search }), (i) => ({ searchId: i.b.search })],
  ["restore_search", (i) => ({ searchId: i.a.archivedSearch }), (i) => ({ searchId: i.b.search })],
  ["run_all", () => ({})],
  ["list_runs", (i) => ({ searchId: i.a.search }), (i) => ({ searchId: i.b.search })],
  ["get_results", (i) => ({ searchId: i.a.search }), (i) => ({ searchId: i.b.search })],
  ["list_wants", () => ({})],
  ["create_want", (i) => ({ productIds: [i.m1] })],
  [
    "update_want",
    (i) => ({ wantId: i.a.want, targetPrice: 300 }),
    (i) => ({ wantId: i.b.want, targetPrice: 1 }),
  ],
  ["run_want", (i) => ({ wantId: i.a.want }), (i) => ({ wantId: i.b.want })],
  ["restore_want", (i) => ({ wantId: i.a.archivedWant }), (i) => ({ wantId: i.b.want })],
  ["get_want_matches", (i) => ({ wantId: i.a.want }), (i) => ({ wantId: i.b.want })],
  ["want_from_listing", (i) => ({ listingId: i.aListing })],
  ["want_from_search", (i) => ({ searchId: i.a.scratch }), (i) => ({ searchId: i.b.search })],
  ["get_listing", (i) => ({ listingId: i.bListing })],
  ["get_listing_details", (i) => ({ listingId: i.bListing })],
  ["get_listing_photos", (i) => ({ listingId: i.bListing })],
  ["find_deals", () => ({})],
  ["mark_listing", (i) => ({ listingId: i.bListing, verdict: "saved" })],
  [
    "hide_listing",
    (i) => ({ searchId: i.a.search, listingIds: [i.aListing] }),
    (i) => ({ searchId: i.b.search, listingIds: [i.bListing] }),
  ],
  [
    "unhide_listing",
    (i) => ({ searchId: i.a.search, listingIds: [i.aListing] }),
    (i) => ({ searchId: i.b.search, listingIds: [i.bListing2] }),
  ],
  [
    "mark_wrong_product",
    (i) => ({ searchId: i.a.search, listingIds: [i.aListing] }),
    (i) => ({ searchId: i.b.search, listingIds: [i.bListing] }),
  ],
  [
    "unmark_wrong_product",
    (i) => ({ searchId: i.a.search, listingIds: [i.aListing] }),
    (i) => ({ searchId: i.b.search, listingIds: [i.bListing] }),
  ],
  ["add_note", (i) => ({ listingId: i.bListing, body: "my own note" })],
  ["give_feedback", (i) => ({ listingId: i.bListing, vote: 1 })],
  ["clear_feedback", (i) => ({ listingId: i.bListing })],
  ["add_claim", (i) => ({ listingId: i.aListing2, attr: "model", value: String(i.m1) })],
  ["add_claims", (i) => ({ listingIds: [i.aListing2], attr: "model", value: String(i.m1) })],
  ["withdraw_claim", (i) => ({ claimId: i.a.claim }), (i) => ({ claimId: i.b.claim })],
  ["resolve_attribute", (i) => ({ listingId: i.aListing2, attr: "model", value: String(i.m1) })],
  ["add_market_observations", (i) => ({ items: [{ kind: "retail", modelId: i.m1, price: 799 }] })],
  ["list_market_observations", () => ({})],
  [
    "update_market_observation",
    (i) => ({ observationId: i.a.observation, price: 780 }),
    (i) => ({ observationId: i.b.privateObservation, price: 1 }),
  ],
  ["add_model_note", (i) => ({ modelId: i.m1, kind: "identify", body: "51mm has a bigger bezel" })],
  ["list_model_notes", () => ({})],
  [
    "update_model_note",
    (i) => ({ noteId: i.a.modelNote, body: "edited" }),
    (i) => ({ noteId: i.b.modelNote, body: "x" }),
  ],
  ["search_catalog", () => ({ q: "fenix" })],
  ["get_product", (i) => ({ modelId: i.m1 })],
  ["request_catalog_lookup", () => ({ phrase: "garmin venu" })],
  ["find_product", () => ({ brand: "Garmin", name: "x", partNumber: "010-02904-00" })],
  ["add_product", () => ({ brand: "Garmin", name: "Venu 3S", partNumber: "010-02785-01" })],
  ["list_new_models", () => ({})],
  ["get_comparables", (i) => ({ modelId: i.m1 }), (i) => ({ wantId: i.b.want })],
  ["list_comparisons", () => ({})],
  ["create_comparison", (i) => ({ name: "mine", listingIds: [i.aListing] })],
  [
    "update_comparison",
    (i) => ({ comparisonId: i.a.comparison, name: "renamed" }),
    (i) => ({ comparisonId: i.b.comparison, name: "x" }),
  ],
  ["get_preferences", () => ({})],
  ["update_preferences", () => ({ body: "mine" })],
  ["suggest_preference", () => ({ body: "skip bands" })],
  ["list_suggestions", () => ({})],
  [
    "resolve_suggestion",
    (i) => ({ suggestionId: i.a.suggestion, decision: "dismiss" }),
    (i) => ({ suggestionId: i.b.suggestion, decision: "accept" }),
  ],
  ["list_sources", () => ({})],
  ["test_source", () => ({ source: "facebook", query: "garmin" })],
  ["get_settings", () => ({})],
  ["update_settings", () => ({ home: "Austin, TX" })],
  ["find_places", () => ({ q: "Austin" })],
  ["list_craigslist_regions", () => ({})],
  ["get_account", () => ({})],
  ["list_tokens", () => ({})],
  ["list_connected_apps", () => ({})],
  ["list_users", () => ({})],
  ["list_invites", () => ({})],
  ["get_usage", () => ({})],
  ["read_server_log", () => ({})],
  ["create_invite", () => ({})],
  ["create_password_reset", (i) => ({ userId: i.carol })],
  ["set_user_status", (i) => ({ userId: i.carol, status: "disabled" })],
  ["revoke_invite", (i) => ({ inviteId: i.invite })],
  ["revoke_token", (i) => ({ tokenId: i.a.token }), (i) => ({ tokenId: i.b.token })],
  ["revoke_connected_app", (i) => ({ appId: i.a.app }), (i) => ({ appId: i.b.app })],
  ["get_instance_settings", () => ({})],
  ["update_instance_settings", () => ({ ranking: { thumbsUp: 11 } })],
  ["catalog_report", () => ({})],
  ["reject_model", (i) => ({ modelId: i.m4 })],
  ["list_rejected_models", () => ({})],
  ["restore_model", (i) => ({ modelId: i.m4 })],
  ["recheck_listings", () => ({})],
  ["delete_model", (i) => ({ modelId: i.m4 })],
  ["merge_models", (i) => ({ from: i.m2, into: i.m3 })],
  ["split_model", (i) => ({ modelId: i.m3, codes: ["010-02809-01"], displayName: "FR965" })],
  ["rename_product", (i) => ({ modelId: i.m1, displayName: "Garmin Fenix 8 47mm AMOLED" })],
  ["move_product_line", (i) => ({ modelId: i.m1, line: "Fenix" })],
  ["list_activity", () => ({})],
  ["undo", (i) => ({ activityId: i.a.activity }), (i) => ({ activityId: i.b.activity })],
  ["retire_model_note", (i) => ({ noteId: i.a.modelNote }), (i) => ({ noteId: i.b.modelNote })],
  [
    "delete_market_observation",
    (i) => ({ observationId: i.a.observation }),
    (i) => ({ observationId: i.b.privateObservation }),
  ],
  ["delete_note", (i) => ({ noteId: i.a.note }), (i) => ({ noteId: i.b.note })],
  [
    "delete_comparison",
    (i) => ({ comparisonId: i.a.comparison }),
    (i) => ({ comparisonId: i.b.comparison }),
  ],
  ["delete_want", (i) => ({ wantId: i.a.want }), (i) => ({ wantId: i.b.want })],
  ["delete_search", (i) => ({ searchId: i.a.search }), (i) => ({ searchId: i.b.search })],
];

function listing(w: OpsWorld, id: string, title: string): number {
  return upsertListing(
    w.db,
    {
      source: "facebook",
      sourceListingId: id,
      url: `https://example.test/${id}`,
      title,
      imageUrl: null,
      location: null,
      condition: "used",
      seller: null,
      mpn: null,
      category: null,
      rawJson: null,
    },
    T0,
  );
}

function model(
  w: OpsWorld,
  line: string,
  name: string,
  aliases: string[],
  codes: string[],
): number {
  const { id } = insertModel(
    w.db,
    {
      key: `code:${codes[0]}`,
      brand: "garmin",
      line: { key: `garmin|${line.toLowerCase()}`, name: `Garmin ${line}` },
      displayName: name,
      status: "established",
    },
    T0,
  );
  addAliases(w.db, id, aliases);
  addCodes(w.db, id, codes);
  return id;
}

async function seed(w: OpsWorld, A: Caller, B: Caller): Promise<Ids> {
  w.env.sources = [w.facebook];
  const m1 = model(w, "Fenix 8", "Garmin Fenix 8 47mm", ["47mm"], ["0100290400"]);
  const m2 = model(w, "Forerunner 265", "Garmin Forerunner 265", [], ["0100281000"]);
  const m3 = model(
    w,
    "Forerunner 965",
    "Garmin Forerunner 965",
    ["fr965"],
    ["0100280900", "0100280901"],
  );
  const m4 = model(w, "Venu 3", "Garmin Venu 3", [], ["0100278500"]);
  bumpCatalogVersion(w.db, T0);
  putReference(
    w.db,
    "craigslist",
    "regions",
    [{ hostname: "austin", name: "Austin", state: "TX", lat: 30.27, lon: -97.74 }],
    T0,
  );

  // B's world, through the operations, every text carrying the marker.
  const call = <T>(name: string, input: unknown, as = B) => w.call<T>(name, as, input);
  const bSearch = await call<{ id: number }>("create_search", {
    query: "garmin fenix",
    name: `${MARKER} search`,
  });
  w.facebook.script = [
    page(item("b1", 500, "Garmin Fenix 8 47mm"), item("b2", 450, "Garmin Fenix 8 47mm sapphire")),
  ];
  await call("run_search", { searchId: bSearch.id });
  const id = (sid: string) =>
    (
      w.db
        .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
        .get(sid) as { id: number }
    ).id;
  const bListing = id("b1");
  const bListing2 = id("b2");
  const bWant = await call<{ want: { id: number } }>("create_want", {
    productIds: [m1],
    name: `${MARKER} want`,
  });
  await call("mark_listing", { listingId: bListing, verdict: "saved", targetPrice: 400 });
  const bNote = await call<{ id: number }>("add_note", {
    listingId: bListing,
    body: `${MARKER} note`,
  });
  await call("add_note", { listingId: bListing, body: `${MARKER} seller`, topic: "seller" });
  await call("give_feedback", {
    listingId: bListing2,
    vote: -1,
    reasons: ["too_expensive"],
    note: `${MARKER} feedback`,
  });
  await call("update_preferences", { body: `${MARKER} preferences` });
  const bSuggestion = await call<{ id: number }>("suggest_preference", {
    body: `${MARKER} suggestion`,
  });
  const bComparison = await call<{ id: number }>("create_comparison", {
    name: `${MARKER} comparison`,
    listingIds: [bListing],
  });
  await call("update_comparison", {
    comparisonId: bComparison.id,
    notes: { [bListing]: `${MARKER} item note` },
  });
  const priv = await call<{ ids: number[] }>("add_market_observations", {
    items: [
      {
        kind: "sold",
        modelId: m1,
        price: 480,
        visibility: "private",
        evidence: `${MARKER} evidence`,
      },
    ],
  });
  const shared = await call<{ ids: number[] }>("add_market_observations", {
    items: [{ kind: "sold", modelId: m1, price: 490 }],
  });
  const bModelNote = await call<{ id: number }>("add_model_note", {
    modelId: m1,
    kind: "issue",
    body: `${MARKER} model note`,
    visibility: "private",
  });
  await call("update_settings", {
    home: `${B_PLACE}, AK`,
    maxPages: 2,
    sources: { facebook: { options: { flavor: "x" } } },
  });
  await call("hide_listing", { searchId: bSearch.id, listingIds: [bListing2] });
  const bClaim = await call<{ claimId: number }>("add_claim", {
    listingId: bListing,
    attr: "model",
    value: String(m1),
  });
  const bActivity = (
    w.db
      .query<{ id: number }, [number]>("SELECT MAX(id) AS id FROM activity WHERE user_id = ?")
      .get(B.userId) as { id: number }
  ).id;

  // A's own things, to act on.
  const aListing = listing(w, "a1", "Garmin Fenix 8 47mm");
  const aListing2 = listing(w, "a2", "Garmin Fenix 8 solar");
  classifyListings(w.db, [aListing, aListing2], T0);
  const aSearch = await call<{ id: number }>("create_search", { query: "garmin forerunner" }, A);
  const aScratch = await call<{ id: number }>(
    "create_search",
    { query: "garmin venu", kind: "scratch" },
    A,
  );
  const aWant = await call<{ want: { id: number } }>(
    "create_want",
    { spec: "garmin vivoactive", name: "mine" },
    A,
  );
  const aArchivedSearch = await call<{ id: number }>("create_search", { query: "garmin epix" }, A);
  await call("update_search", { searchId: aArchivedSearch.id, archived: true }, A);
  const aArchivedWant = await call<{ want: { id: number } }>(
    "create_want",
    { spec: "garmin instinct", name: "old" },
    A,
  );
  archiveWant(w.db, A.userId, aArchivedWant.want.id, T0);
  const aNote = await call<{ id: number }>("add_note", { listingId: aListing, body: "mine" }, A);
  const aComparison = await call<{ id: number }>("create_comparison", { name: "mine" }, A);
  const aSuggestion = await call<{ id: number }>("suggest_preference", { body: "mine" }, A);
  const aObs = await call<{ ids: number[] }>(
    "add_market_observations",
    { items: [{ kind: "event", sourceLabel: "sale" }] },
    A,
  );
  const aModelNote = await call<{ id: number }>(
    "add_model_note",
    { modelId: m1, kind: "identify", body: "mine" },
    A,
  );
  const aClaim = await call<{ claimId: number }>(
    "add_claim",
    { listingId: aListing, attr: "model", value: String(m1) },
    A,
  );
  await call("mark_listing", { listingId: aListing, verdict: "saved" }, A);
  const aActivity = (
    w.db
      .query<{ id: number }, [number]>("SELECT MAX(id) AS id FROM activity WHERE user_id = ?")
      .get(A.userId) as { id: number }
  ).id;
  // A's runs see only A's own listing, so nothing B follows changes price.
  w.facebook.script = [];
  w.facebook.search = async () => page(item("a1", 300, "Garmin Fenix 8 47mm"));

  // Accounts: sign-in set up (so invites work), a third person, an open invite, and each of A
  // and B with a personal access token and a connected app.
  const owner = A.role === "owner" ? A : B;
  setPasswordHash(w.db, owner.userId, await hashPassword("owner password 1"));
  const carol = insertMember(w.db, {
    username: "carol",
    displayName: "Carol",
    passwordHash: await hashPassword("carol password 1"),
    role: "member",
    at: T0,
  });
  const invite = createInvite(w.db, owner.userId, new Date(T0)).view.id;
  insertClient(w.db, {
    id: "client-1",
    name: "claude.ai",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
    at: T0,
  });
  const grant = (userId: number) =>
    insertGrant(w.db, {
      userId,
      clientId: "client-1",
      scope: "mcp",
      resource: "https://deals.example.com/mcp",
      accessHash: `a${userId}`,
      accessExpiresAt: "2099-01-01T00:00:00.000Z",
      refreshHash: `r${userId}`,
      refreshExpiresAt: "2099-01-01T00:00:00.000Z",
      at: T0,
    });
  const token = (userId: number) => createToken(w.db, userId, "laptop", T0).view.id;

  return {
    carol,
    invite,
    m1,
    m2,
    m3,
    m4,
    bListing,
    bListing2,
    aListing,
    aListing2,
    b: {
      search: bSearch.id,
      want: bWant.want.id,
      note: bNote.id,
      comparison: bComparison.id,
      suggestion: bSuggestion.id,
      privateObservation: priv.ids[0] as number,
      sharedObservation: shared.ids[0] as number,
      modelNote: bModelNote.id,
      claim: bClaim.claimId,
      activity: bActivity,
      token: token(B.userId),
      app: grant(B.userId),
    },
    a: {
      search: aSearch.id,
      scratch: aScratch.id,
      want: aWant.want.id,
      archivedSearch: aArchivedSearch.id,
      archivedWant: aArchivedWant.want.id,
      note: aNote.id,
      comparison: aComparison.id,
      suggestion: aSuggestion.id,
      observation: aObs.ids[0] as number,
      modelNote: aModelNote.id,
      claim: aClaim.claimId,
      activity: aActivity,
      token: token(A.userId),
      app: grant(A.userId),
    },
  };
}

test("the table covers every operation", () => {
  expect(TABLE.map(([n]) => n).sort()).toEqual(OPS.map((o) => o.name).sort());
});

for (const direction of ["a member against the owner", "the owner against a member"] as const) {
  describe(`isolation: ${direction}`, () => {
    test("A's calls never return or change B's personal data", async () => {
      const w = opsWorld();
      const [A, B] =
        direction === "a member against the owner" ? [w.friend, w.owner] : [w.owner, w.friend];
      w.env.images = {
        get: async () => {
          throw new Error("no photos in this test");
        },
      };
      const ids = await seed(w, A, B);
      const leaks: string[] = [];
      const changed: string[] = [];
      const wrong: string[] = [];
      for (const [name, own, theirs] of TABLE) {
        const def = OPS.find((o) => o.name === name);
        for (const [label, input] of [
          ["own", own(ids)],
          ...(theirs ? [["theirs", theirs(ids)]] : []),
        ] as const) {
          const before = personal(w.db, B.userId);
          const log = changeLog(w.db, B.userId);
          let out: unknown = null;
          let status = 200;
          try {
            out = await w.call(name, A, input);
          } catch (err) {
            status = (err as { status?: number }).status ?? 500;
            out = (err as Error).message;
          }
          const text = JSON.stringify(out);
          if (text.includes(MARKER) || text.includes(B_PLACE)) leaks.push(`${name} (${label})`);
          if (personal(w.db, B.userId) !== before || !changeLogKept(w.db, B.userId, log))
            changed.push(`${name} (${label})`);
          const ownerOnly = def?.permission === "owner" && A.role !== "owner";
          if (label === "own" && status !== (ownerOnly ? 403 : 200))
            wrong.push(`${name} (own): ${status} ${String(out)}`);
          if (label === "theirs" && (status < 400 || status >= 500))
            wrong.push(`${name} (theirs): ${status}`);
        }
      }
      expect({ leaks, changed, wrong }).toEqual({ leaks: [], changed: [], wrong: [] });
    }, 30_000);
  });
}
