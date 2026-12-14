// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openDatabase } from "../src/db/connection.ts";
import { migrate } from "../src/db/migrate.ts";
import { countUsers } from "../src/db/repo/users.ts";
import { ensureOwner } from "../src/services/setup.ts";
import { makeTempDir, onTempCleanup } from "./helpers/tmp.ts";

test("the owner is created on first run, once", () => {
  const dir = makeTempDir("setup");
  const db = openDatabase(join(dir, "dealscope.db"));
  onTempCleanup(() => db.close());
  migrate(db, { backupsDir: dir });
  const now = () => new Date("2026-12-12T12:00:00Z");

  const first = ensureOwner(db, now);
  expect(first.created).toBe(true);
  expect(first.owner).toMatchObject({
    username: "owner",
    role: "owner",
    status: "active",
    created_at: "2026-12-12T12:00:00.000Z",
  });
  const settings = db
    .query<{ user_id: number; home_json: string | null }, []>(
      "SELECT user_id, home_json FROM user_settings",
    )
    .all();
  expect(settings).toEqual([{ user_id: first.owner.id, home_json: null }]); // no default location

  const second = ensureOwner(db, now);
  expect(second.created).toBe(false);
  expect(second.owner.id).toBe(first.owner.id);
  expect(countUsers(db)).toBe(1);

  // At most one owner, enforced by the schema.
  expect(() =>
    db.run(
      "INSERT INTO users (username, display_name, role, created_at) VALUES ('b', 'B', 'owner', 'x')",
    ),
  ).toThrow();
});
