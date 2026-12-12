// SPDX-License-Identifier: AGPL-3.0-or-later
// The single write connection (design §4): WAL mode, foreign keys on.
import { Database } from "bun:sqlite";

export function openDatabase(file: string): Database {
  const db = new Database(file, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  return db;
}
