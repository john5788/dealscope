// SPDX-License-Identifier: AGPL-3.0-or-later
// Condition signals from titles and descriptions (design §7.6): kept apart from product identity.
import { describe, expect, test } from "bun:test";
import { extractConditionSignals } from "../src/domain/conditions.ts";

const signals = (title: string, description: string | null = null, condition = "used") =>
  extractConditionSignals({ title, description, condition }).map((s) =>
    s.value === null ? s.signal : `${s.signal}=${s.value}`,
  );

describe("condition signals", () => {
  test("for parts", () => {
    expect(signals("Garmin Fenix 7 for parts, not working")).toEqual(["for_parts"]);
    expect(signals("Fenix 7 - broken, won't turn on")).toEqual(["for_parts"]);
    expect(signals("Sony a7 II sold as-is")).toEqual(["for_parts"]);
    expect(signals("Fenix 7", null, "for_parts")).toEqual(["for_parts"]);
  });

  test("damaged and bad condition", () => {
    expect(signals("Fenix 8 cracked screen")).toEqual(["damaged"]);
    expect(signals("Fenix 8", "Some water damage on the back")).toEqual(["damaged"]);
    expect(signals("Fenix 8 heavy wear, deep scratches")).toEqual(["bad_condition"]);
  });

  test("negations don't count", () => {
    expect(signals("Fenix 8, no scratches, no cracks, not broken")).toEqual([]);
    expect(signals("Fenix 8 never damaged")).toEqual([]);
  });

  test("one no covers a whole list", () => {
    expect(signals("Bike frame, no dents or cracks")).toEqual([]);
    expect(signals("Phone, no scratches, cracks, or dents")).toEqual([]);
    expect(signals("Alternator", "The part has not been altered, opened or damaged.")).toEqual([]);
    // But a list of what's missing doesn't cover what's wrong.
    expect(signals("Ring", "Excellent, with no dents, broken elements, or discoloration")).toEqual(
      [],
    );
    expect(signals("Tablet, no box, cracked screen")).toEqual(["damaged"]);
    expect(signals("Laptop, no charger and broken hinge")).toEqual(["for_parts"]);
  });

  test("words that mean something else in ordinary titles", () => {
    for (const title of [
      "Red Dead Redemption 2 PS4 disc",
      "The Walking Dead Board Game",
      "Evil Dead 2 Dead Board Games lot",
      "Grateful Dead Screen Print Poster",
      "Estwing dead blow hammer 2 lb",
      "Denim jacket dead stock 1980s",
      "Leather boots, nicely broken in, size 10",
      "Baseball glove broken-in",
      "Stereo receiver, no power cord",
    ])
      expect(signals(title)).toEqual([]);
    expect(signals("Laptop is dead")).toEqual(["for_parts"]);
    expect(signals("Drill with a dead battery")).toEqual(["for_parts"]);
    expect(signals("Game console, dead board")).toEqual(["for_parts"]);
    expect(signals("Phone with a dead screen")).toEqual(["for_parts"]);
    expect(signals("Amplifier, no power")).toEqual(["for_parts"]);
    expect(signals("Watch broken in two places")).toEqual(["for_parts"]);
  });

  test("crack-free isn't cracked, and a dent puller isn't dented", () => {
    for (const said of [
      "Tractor cylinder head, crack free, cleaned",
      "Radio case chip & crack-free",
      "Paint with a dent-resistant finish",
      "Hood with damage protection",
      "Small dent remover for car doors",
      "Crack the Sky - World in Motion LP",
      "Long reach bent nose pliers",
      "Bent needle nose pliers",
    ])
      expect([said, signals(said), signals("Fenix 7", said)]).toEqual([said, [], []]);
    expect(signals("Clutch cover SMALL CRACK Free Shipping")).toEqual(["damaged"]);
    expect(signals("Headlight lens crack")).toEqual(["damaged"]);
  });

  test("damage said with a noun counts like damage said with an adjective", () => {
    for (const said of [
      "Stereo receiver, dent on top",
      "Fuel tank, has dent",
      "Lunch pail with small dents",
      "Office chair, scratch & dent",
      "Server, minor damage",
      "Doorbell with some cosmetic damage",
    ])
      expect([said, signals(said), signals("Fenix 7", said)]).toEqual([
        said,
        ["damaged"],
        ["damaged"],
      ]);
    expect(signals("Tile saw", "New in box with slightly cosmetic damage", "new")).toEqual([
      "damaged",
    ]);
    for (const said of ["Fuel tank, no dents", "No major dents or damage", "No cosmetic damage"])
      expect([said, signals(said)]).toEqual([said, []]);
    // The box's, not the item's.
    for (const said of ["Doll, small dent in box", "Figure, slight damage to the box"])
      expect([said, signals(said)]).toEqual([said, []]);
  });

  test("a part that's non-functional is a fault, but on a new item it's a replica", () => {
    expect(signals("Watch", "Heart rate sensor non-functional. All else works.")).toEqual([
      "for_parts",
    ]);
    expect(signals("Tape deck does not function")).toEqual(["for_parts"]);
    expect(signals("Camera, autofocus inoperable")).toEqual(["for_parts"]);
    expect(signals("Non-functional display prop", null, "new")).toEqual([]);
    expect(signals("3D printed non-functional display replica", null, "unknown")).toEqual([]);
    expect(signals("Fake radio non-functional cosplay prop", null, "unknown")).toEqual([]);
  });

  test("on a new item, a crack or a bend is damage only when said of it", () => {
    expect(signals("Concrete crack filler", null, "new")).toEqual([]);
    expect(signals("Hog ring pliers, bent tip", null, "new")).toEqual([]);
    expect(signals("Lamp, small crack in the base", null, "new")).toEqual(["damaged"]);
    expect(signals("Shelf, slightly bent", null, "new")).toEqual(["damaged"]);
    expect(signals("Hood, bent corner")).toEqual(["damaged"]);
  });

  test("a no covers what follows it, not the next fault", () => {
    for (const said of [
      "VCR recorder no remote not working",
      "Lunch box no thermos as is",
      "Camcorder untested no charger AS-IS",
      "Radio not tested as is",
      "Tablet no charger or cable as is",
      "Laptop no battery parts only",
      "Coin bank no key broken",
    ])
      expect([said, signals(said)]).toEqual([said, ["for_parts"]]);
    expect(signals("Lunch box no handle damaged")).toEqual(["damaged"]);
    for (const said of [
      "Door cards, no tabs broken",
      "Watch, not for parts",
      "Camera, not sold as is",
      "Vase, not badly damaged",
      "Hood, no-dents",
    ])
      expect([said, signals(said)]).toEqual([said, []]);
    expect(signals("Phone", "The body shows no signs of cosmetic damage")).toEqual([]);
  });

  test("bent is damage unless it's the item's shape", () => {
    for (const said of [
      "6 inch bent jaw needle nose pliers",
      "Snap ring pliers 35° bent",
      "Oil can, bent tip",
      "Bent wood dining chairs",
      "Spring caliper bent-leg",
    ])
      expect([said, signals(said), signals(said, null, "new")]).toEqual([said, [], []]);
    for (const said of [
      "Alloy wheel *BENT*",
      "Alloy wheel is bent",
      "Putter (bent shaft)",
      "Motherboard bent CPU pins",
      "Eyeglasses, bent frame",
      "Magnet slightly bent edge",
    ])
      expect([said, signals(said)]).toEqual([said, ["damaged"]]);
  });

  test("dents count alone, but a single dent can be a name", () => {
    expect(signals("Brass horn, many dents, works")).toEqual(["damaged"]);
    expect(signals("Fuel tank dents")).toEqual(["damaged"]);
    expect(signals("Sleigh bell (dent)")).toEqual(["damaged"]);
    expect(signals("Bucky Dent 1974 rookie card")).toEqual([]);
    expect(signals("Suction cup for car dents")).toEqual([]);
  });

  test("broken on a new item is often a name", () => {
    expect(signals("Broken Token card game box organizer", null, "new")).toEqual([]);
    expect(signals("Broken screw extractor set", null, "new")).toEqual([]);
    expect(signals("Coat, zipper is broken", null, "new")).toEqual(["for_parts"]);
    expect(signals("Circuit breaker (broken handle)", null, "new")).toEqual(["for_parts"]);
    expect(signals("Coat broken zipper")).toEqual(["for_parts"]);
  });

  test("a refurbished item's description is the seller's grading, not its faults", () => {
    const guide = "Condition: Good. Minor dents and scratches. RANK D: heavily worn, cracked";
    expect(signals("Watch", guide, "refurbished")).toEqual([]);
    expect(signals("Watch, cracked glass", guide, "refurbished")).toEqual(["damaged"]);
    expect(
      signals("Watch", "Expect minor amounts of wear in the form of scratches, minor dents"),
    ).toEqual([]);
  });

  test("a new item sold as is isn't for parts", () => {
    expect(signals("Camera body, sold as is", null, "new")).toEqual([]);
    expect(signals("Camera body", "New in box. Sold as is.", "new")).toEqual([]);
    expect(signals("Camera body", "New, but it doesn't work.", "new")).toEqual(["for_parts"]);
    expect(signals("Camera body", "Sold as is.", "used")).toEqual(["for_parts"]);
  });

  test("a damaged box isn't a damaged item", () => {
    for (const said of [
      "Tile saw complete kit - Damaged Box",
      "Building set, new, box damaged",
      "Building set new sealed (dented outer box)",
      "Doll, new. The box is severely damaged.",
      "Speaker, open box; packaging has some water damage",
      "Mixer, box may be slightly dented",
      "Fashion doll 1994 box has some damage",
      "Racing car set limited edition box has dent",
      "Action figure package slight damage",
      "BOX DAMAGED Vinyl figure 1204",
      "Tower bridge set, sealed - box corner dented",
      "Board game sealed box slight damaged",
      "Board game box damaged with tape",
      "Board game, box is broken",
      "Board game, sealed, shrink wrap damaged",
      "Donkey figure 6 inch box damaged on one side",
    ])
      expect([said, signals(said), signals("Fenix 7", said)]).toEqual([said, [], []]);
    expect(signals("Box damaged city trading game", null, "new")).toEqual([]);
    expect(signals("Fun set box damaged city trading game", null, "new")).toEqual([]);
    for (const said of [
      "Steel tool box dented",
      "Drill with damaged gear box",
      "Queen damaged box spring",
      "Phone, original box, cracked screen",
      "Phone with original box cracked screen",
      "Phone with box and cracked screen",
      "Damaged box and cracked lens",
      "Lunch box, cracked",
      "Vintage lunch box has dent",
      "Wooden box damaged",
      "Phone with original box damaged screen",
      "Figure new in box has some damage",
      "Router open box minor damage",
      "Phone 64GB unlocked cracked original box",
    ])
      expect([said, signals(said)]).toEqual([said, expect.arrayContaining(["damaged"])]);
  });

  test("a store's policies in a description aren't about the item", () => {
    for (const policy of [
      "All items come with a 30 day DOA (dead on arrival) warranty, except AS-IS items.",
      "Software, movies, batteries, and AS-IS items cannot be returned. No exceptions!",
      "If an item arrives damaged, contact us before leaving feedback.",
      "In the unlikely event that your item is lost or damaged, we will send another.",
      "No refund is given for any broken or missing part.",
      "Returned items found to be damaged are charged 20%.",
      "All parts are sold as is unless stated.",
      "Free returns, with the exception of items listed as for parts.",
      "Ideal for replacing old, damaged, or worn wheels.",
      "Fits your cracked screen.",
      "It is mostly used for repair work.",
      "Warranty covering: Damaged in Shipping (i.e. exterior packaging is damaged) Defective or broken (i.e. it doesn't function properly)",
      "For Parts & Repair Items: we also offer a selection of electronics sold for parts or repair.",
      "Items listed as For Parts / Not Working are clearly labeled and sold as-is for repair or component use.",
      "These items are clearly marked and sold as-is for repair or parts use only.",
      "Please do NOT discard the damaged item or the original box.",
      "For defective or damaged item, please contact us.",
      "See Status to determine whether new, used, or for parts/not working.",
      "Protects your instrument from being damaged.",
      "Pre-owned parts may have broken tabs.",
      "There may be scuffs or other cosmetic damage to the units.",
      "Q: My computer is not working, what do I do? A: Write to us.",
      "We sell a large variety, from new and used to AS-IS or For Parts.",
      "Additional charges apply for parts replacement.",
      "We pack with care to keep your items from getting damaged.",
      "An item found damaged upon receipt will be replaced.",
    ])
      expect([policy, signals("Fenix 7", policy)]).toEqual([policy, []]);
  });

  test("what a seller says of the item itself still counts, beside their policies", () => {
    for (const said of [
      "Sold as is, no returns.",
      "SOLD AS IS, WITH NO CLAIMS OR RETURNS!",
      "Being sold for parts or buyer repair only.",
      "It does not work. If you have questions, ask before buying.",
      "Broken hinge. Returns are accepted within 30 days.",
      "If an item arrives damaged, contact us. This one is for parts only.",
    ])
      expect([said, signals("Fenix 7", said)]).toEqual([said, ["for_parts"]]);
    expect(signals("Fenix 7", "The glass is cracked, no warranty.")).toEqual(["damaged"]);
  });

  test("shutter count, with thousands", () => {
    expect(signals("Sony a7 III body, shutter count 12,345")).toEqual(["shutter_count=12345"]);
    expect(signals("Canon R6 only 15k shutter")).toEqual(["shutter_count=15000"]);
    expect(signals("Canon R6", "About 8,200 actuations")).toEqual(["shutter_count=8200"]);
  });

  test("battery health", () => {
    expect(signals("iPhone 13 battery health 87%")).toEqual(["battery=87"]);
    expect(signals("Fenix 7", "92% battery")).toEqual(["battery=92"]);
  });

  test("bundled extras", () => {
    expect(signals("Fenix 8 with box and charger")).toEqual(["bundle"]);
    expect(signals("Sony a7 III + extra batteries")).toEqual(["bundle"]);
  });

  test("each signal once; title signals are more confident than description ones", () => {
    const s = extractConditionSignals({
      title: "Fenix 7 cracked",
      description: "Cracked glass, damaged band",
      condition: "used",
    });
    expect(s).toHaveLength(1);
    expect(s[0]?.confidence).toBeGreaterThan(
      extractConditionSignals({ title: "Fenix 7", description: "cracked", condition: "used" })[0]
        ?.confidence ?? 1,
    );
  });

  test("harm the item is made for isn't its own", () => {
    for (const said of [
      "12 piece damaged screw extractor set",
      "Broken bolt remover, 5 bits",
      "Extractor set for damaged lug nuts",
      "Stud remover for broken,rounded,rusted studs",
      "Shampoo for dry, damaged hair",
      "Splint for broken toe",
      "Hair mask, repairs dry damaged hair",
      "Drill bit for removing broken studs",
    ])
      for (const condition of ["new", "open_box", "used"])
        expect([said, condition, signals(said, null, condition)]).toEqual([said, condition, []]);
    expect(signals("Damaged thread repair kit", null, "new")).toEqual([]);
    expect(signals("Glue to fix cracked glass", null, "new")).toEqual([]);
    // A used item may be the one that needs the repair.
    for (const [said, signal] of [
      ["Coin purse, broken zipper repair", "for_parts"],
      ["Handbag damaged, needs repair", "damaged"],
      ["Handbag, needs repairing broken strap", "for_parts"],
      ["Circuit breaker (see pictures for broken part)", "for_parts"],
      ["Truck chassis for parts, damaged", "damaged"],
      ["Case for phone, cracked corner", "damaged"],
    ] as const)
      expect([said, signals(said)]).toEqual([said, expect.arrayContaining([signal])]);
  });

  test("cracked, broken and bent on a new item are often a finish or a name", () => {
    for (const said of [
      "Trading card, red cracked ice",
      "Cracked pepper crackers",
      "Figurine, boy with broken sled",
      "Once Upon a Broken Heart, paperback",
      "Heavy bent butt trolling rod",
    ])
      expect([said, signals(said, null, "new")]).toEqual([said, []]);
    expect(signals("Album on CD, case cracked", null, "new")).toEqual(["damaged"]);
    expect(signals("Toy car *cracked blister*", null, "new")).toEqual(["damaged"]);
    expect(signals("Lamp with one broken bulb", null, "new")).toEqual(["for_parts"]);
    expect(signals("Light bent hanger for lumber")).toEqual([]);
    expect(signals("Dash vent, bent tabs")).toEqual(["damaged"]);
  });

  test("a broken or cracked part of a new item is a fault, a name isn't", () => {
    for (const [said, signal] of [
      ["Wide leg jeans size 24 broken zipper", "for_parts"],
      ["NWT leather crossbody bag, made in Italy Broken Clasp", "for_parts"],
      ["Broken Button, linen shorts size 34", "for_parts"],
      ["Snapback cap w/ broken strap", "for_parts"],
      ["Coat with a broken zipper", "for_parts"],
      ["Backpack broken front buckle NWT", "for_parts"],
      ["Jeans broken zipper, easy fix", "for_parts"],
      ["Left headlight assembly Cracked Lens", "damaged"],
      ["Travel mug CRACKED LID", "damaged"],
      ["Tea set (broken spout)", "for_parts"],
      ["Doll !!broken arm!!", "for_parts"],
    ] as const)
      expect([said, signals(said, null, "new")]).toEqual([said, [signal]]);
    for (const said of [
      "NWT! Broken Promises graphic tee",
      "Water crackers | Cracked Pepper Flavor | 4 oz",
      "Broken Lens graphic t-shirt",
      "Through a Cracked Lens",
      "The Shattered Screen (paperback)",
      "Hot tub cover broken latch repair kit",
      "Heater knob, replaces broken knob",
      "Replacement clip broken buckle",
      "Broken Wings",
      "Broken Button Up Shirt",
    ])
      expect([said, signals(said, null, "new")]).toEqual([said, []]);
  });

  test("harm in a list of what the item is for isn't its own", () => {
    for (const said of [
      "Shampoo for Colored & Damaged Hair",
      "Shampoo For Dry + Damaged Hair",
      "Treatment for all types of damaged hair",
    ])
      expect([said, signals(said, null, "new")]).toEqual([said, []]);
  });

  test('"no OS" and "not working" don\'t cover the damage after them', () => {
    expect(signals("Laptop No OS Cracked Screen")).toEqual(["damaged"]);
    expect(signals("Laptop, not working cracked screen")).toEqual(["for_parts", "damaged"]);
    expect(signals("Laptop, not badly damaged")).toEqual([]);
    expect(signals("Door cards, no tabs broken")).toEqual([]);
  });

  test("a box is a box however it's worded", () => {
    for (const said of [
      "Board game, slight damage to exterior box",
      "Board game, damage to external box",
      "Board game in shrink box damaged ABC",
      "Board game, box slightly damaged everything unpunched",
      "Building set, damaged sealed box",
      "Album, sealed, damaged shrink",
      "Building set new sealed box damaged 2021",
    ])
      for (const condition of ["new", "used"])
        expect([said, condition, signals(said, null, condition)]).toEqual([said, condition, []]);
    expect(signals("Pendant, original box broken chain")).toEqual(["for_parts"]);
  });

  test("a new item's fault said in more of the ways sellers do", () => {
    for (const title of [
      "Los Angeles Purse Bag 13x8 BROKEN ZIPPER Embroidered Logo New Tags",
      "Leather bag NWT READ - Broken Strap MSRP $775",
      "Zara black shorts ripped zipper handle broken size 36/6",
      "Lager Tap Handle Black W/Broken side",
    ])
      expect({ title, faults: signals(title, null, "new") }).toEqual({
        title,
        faults: ["for_parts"],
      });
    for (const title of [
      "Nike Hoodie BROKEN PROMISES Embroidered Logo",
      "Zipper Repair Kit BROKEN ZIPPER Fix for Jackets",
      "BROKEN STRAP PRINT DRESS WOMENS RED BLACK",
      "Broken Planet Zip Hoodie size L",
    ])
      expect({ title, faults: signals(title, null, "new") }).toEqual({ title, faults: [] });
  });

  test("what might be broken, and what a repair supply mends, isn't the item's harm", () => {
    for (const title of [
      "Do Not Accept If Seal Is Broken Tape 2 in",
      "Red Lens Repair Tape 1.875x5 Tail Light Crack Fix Universal",
      "3 Lens Repair Tape - Red, Amber, Clear for Car, Van, Trailer, Cracked",
    ])
      expect({ title, faults: signals(title, null, "new") }).toEqual({ title, faults: [] });
    // A used one may be asking for the repair.
    expect(signals("Phone screen cracked, repair kit included", null, "used")).toContain("damaged");
  });

  test('"no SIM" is said whole, so the cracks after it are there', () => {
    expect(signals("Tablet White & Silver. Works No SIM Cracks On Edges", null, "used")).toEqual([
      "damaged",
    ]);
    for (const title of ["Tablet no screen cracks", "Tablet, no SIM, no cracks", "No major cracks"])
      expect(signals(title, null, "used")).toEqual([]);
  });

  test('"parts only" about where a store ships isn\'t about the item', () => {
    expect(
      signals("Wheel", "Shipping to Alaska and PO Boxes is available for select parts only."),
    ).toEqual([]);
    expect(signals("Wheel", "Doesn't turn. Parts only.")).toEqual(["for_parts"]);
  });

  test("nothing to say", () => {
    expect(signals("Garmin Fenix 8 51mm AMOLED sapphire")).toEqual([]);
  });
});
