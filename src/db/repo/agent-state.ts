// SPDX-License-Identifier: AGPL-3.0-or-later
// What your assistant keeps between conversations, per user (design §5 agent_state): today, the change-log
// cursor find_deals reads from and moves on.
import type { Database } from "bun:sqlite";

export function getAgentState(db: Database, userId: number, key: string): string | null {
  return (
    db
      .query<{ value: string }, [number, string]>(
        "SELECT value FROM agent_state WHERE user_id = ? AND key = ?",
      )
      .get(userId, key)?.value ?? null
  );
}

export function setAgentState(
  db: Database,
  userId: number,
  key: string,
  value: string,
  at: string,
): void {
  db.run(
    `INSERT INTO agent_state (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [userId, key, value, at],
  );
}
