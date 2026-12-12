// SPDX-License-Identifier: AGPL-3.0-or-later
// Every migration, in order. Embedded in the executable as text.
// A test checks that each .sql file in this folder is listed here.
import m0001 from "./0001_init.sql" with { type: "text" };

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: "0001_init", sql: m0001 }];
