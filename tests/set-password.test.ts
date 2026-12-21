// SPDX-License-Identifier: AGPL-3.0-or-later
// `dealscope set-password` (design §4.5): the owner's password from a terminal, first or forgotten,
// and the public address's host name trusted without being listed twice (design §4.2).
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createPasswordReset,
  signInEnabled,
  startSession,
  verifySignIn,
} from "../src/auth/accounts.ts";
import { setPasswordCommand, type Terminal } from "../src/cli/set-password.ts";
import { openDatabase } from "../src/db/connection.ts";
import { migrate } from "../src/db/migrate.ts";
import { countSessions } from "../src/db/repo/auth.ts";
import { findOwner } from "../src/db/repo/users.ts";
import { allowedHosts, InstanceConfigSchema } from "../src/domain/instance-config.ts";
import { ensureOwner } from "../src/services/setup.ts";
import { authWorld } from "./helpers/auth-world.ts";
import { T0 } from "./helpers/db.ts";
import { makeTempDir, onTempCleanup, REPO_ROOT } from "./helpers/tmp.ts";

const PW = "correct horse battery";

function freshDb(): Database {
  const dir = makeTempDir("set-password");
  const db = openDatabase(join(dir, "dealscope.db"));
  onTempCleanup(() => db.close());
  migrate(db, { backupsDir: dir });
  ensureOwner(db);
  return db;
}

/** A terminal answering from a script; what it asked and printed is recorded. */
function scripted(answers: (string | null)[], interactive = true) {
  const asked: { q: string; hidden: boolean }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const term: Terminal = {
    interactive,
    ask: async (q, o) => {
      asked.push({ q, hidden: !!o?.hidden });
      return answers.length ? (answers.shift() as string | null) : null;
    },
    say: (l) => out.push(l),
    error: (l) => err.push(l),
  };
  return { term, asked, out, err };
}

const now = () => new Date(T0);

describe("set-password in a terminal", () => {
  test("the first password turns sign-in on, with the username chosen", async () => {
    const db = freshDb();
    const t = scripted(["John", PW, PW]);
    expect(await setPasswordCommand(db, t.term, {}, now)).toBe(0);
    expect(t.asked).toEqual([
      { q: "Username [owner]: ", hidden: false },
      { q: "Password: ", hidden: true },
      { q: "Password again: ", hidden: true },
    ]);
    expect(t.out.join("\n")).toContain("Sign-in is on: sign in as john");
    expect(signInEnabled(db)).toBe(true);
    expect((await verifySignIn(db, "john", PW)).userId).toBe(findOwner(db)?.id as number);
  });

  test("an empty username keeps the current one", async () => {
    const db = freshDb();
    expect(await setPasswordCommand(db, scripted(["", PW, PW]).term, {}, now)).toBe(0);
    await verifySignIn(db, "owner", PW);
  });

  test("a short password or a mismatch is asked again, up to three times", async () => {
    const db = freshDb();
    const t = scripted(["", "short", PW, "something else", PW, PW]);
    expect(await setPasswordCommand(db, t.term, {}, now)).toBe(0);
    expect(t.err).toEqual([
      "Use a password of at least 10 characters.",
      "The passwords don't match.",
    ]);
    await verifySignIn(db, "owner", PW);

    const db2 = freshDb();
    const t2 = scripted(["", "a", "b", "c"]);
    expect(await setPasswordCommand(db2, t2.term, {}, now)).toBe(1);
    expect(t2.err).toHaveLength(3);
    expect(signInEnabled(db2)).toBe(false);
  });

  test("an invalid username is asked again", async () => {
    const db = freshDb();
    const t = scripted(["no spaces allowed", "john", PW, PW]);
    expect(await setPasswordCommand(db, t.term, {}, now)).toBe(0);
    expect(t.err[0]).toContain("Usernames are 2 to 32 characters");
    await verifySignIn(db, "john", PW);
  });

  test("Ctrl-C or the end of input cancels without changing anything", async () => {
    const db = freshDb();
    const t = scripted(["", PW, null]);
    expect(await setPasswordCommand(db, t.term, {}, now)).toBe(1);
    expect(t.err).toEqual(["Cancelled: the password wasn't changed."]);
    expect(signInEnabled(db)).toBe(false);
  });

  test("a forgotten password is replaced without the old one, signing the owner out everywhere", async () => {
    const db = freshDb();
    await setPasswordCommand(db, scripted(["", PW, PW]).term, {}, now);
    const owner = findOwner(db)?.id as number;
    startSession(db, owner, now());
    startSession(db, owner, now());
    createPasswordReset(db, owner, owner, now());
    expect(countSessions(db, owner, T0)).toBe(2);

    const next = "a brand new password";
    const t = scripted(["", next, next]);
    expect(await setPasswordCommand(db, t.term, {}, now)).toBe(0);
    expect(t.out.join("\n")).toContain("Password changed for owner");
    expect(countSessions(db, owner, T0)).toBe(0);
    const resets = db
      .query("SELECT revoked_at FROM password_resets WHERE user_id = ?")
      .all(owner) as { revoked_at: string | null }[];
    expect(resets.every((r) => r.revoked_at)).toBe(true);
    await verifySignIn(db, "owner", next);
    await expect(verifySignIn(db, "owner", PW)).rejects.toThrow();
  });
});

describe("set-password with input piped in", () => {
  test("the first line is the password, asked once; --username sets the name", async () => {
    const db = freshDb();
    const t = scripted([PW], false);
    expect(await setPasswordCommand(db, t.term, { username: "john" }, now)).toBe(0);
    expect(t.asked).toEqual([{ q: "Password: ", hidden: true }]);
    await verifySignIn(db, "john", PW);
  });

  test("a bad password or username fails at once", async () => {
    const db = freshDb();
    const t = scripted(["short", PW], false);
    expect(await setPasswordCommand(db, t.term, {}, now)).toBe(1);
    expect(t.err).toEqual(["Use a password of at least 10 characters."]);
    const t2 = scripted([PW], false);
    expect(await setPasswordCommand(db, t2.term, { username: "Not Valid!" }, now)).toBe(1);
    expect(t2.asked).toEqual([]);
    expect(signInEnabled(db)).toBe(false);
  });
});

describe("the executable", () => {
  const main = join(REPO_ROOT, "src", "main.ts");
  const run = (args: string[], stdin: string) => {
    const p = Bun.spawnSync([process.execPath, main, ...args], {
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, DEALSCOPE_HOME: "" },
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  test("set-password on a new home creates the database and config.toml, with sign-in on", async () => {
    const home = makeTempDir("set-password-home");
    const r = run(["set-password", "--username", "john", "--home", home], `${PW}\n`);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("sign in as john");
    expect(existsSync(join(home, "config.toml"))).toBe(true);
    const db = openDatabase(join(home, "data", "dealscope.db"));
    try {
      await verifySignIn(db, "john", PW);
    } finally {
      db.close();
    }
  });

  test("unknown commands and misplaced options are refused with the usage", () => {
    const home = makeTempDir("set-password-home");
    for (const args of [["frobnicate"], ["--username", "john"], ["set-password", "extra"]]) {
      const r = run([...args, "--home", home], "");
      expect(r.code).toBe(2);
      expect(r.err).toContain("Usage: dealscope");
    }
  });
});

describe("public_url's host name is trusted", () => {
  const server = (s: unknown) => InstanceConfigSchema.parse({ server: s }).server;

  test("added to trusted_hosts once", () => {
    expect(allowedHosts(server({ public_url: "https://Deals.Example.com/" }))).toEqual([
      "localhost",
      "127.0.0.1",
      "[::1]",
      "deals.example.com",
    ]);
    expect(
      allowedHosts(
        server({ trusted_hosts: ["deals.example.com"], public_url: "https://deals.example.com" }),
      ),
    ).toEqual(["deals.example.com"]);
    expect(allowedHosts(server({}))).toEqual(["localhost", "127.0.0.1", "[::1]"]);
  });

  test("requests under it are answered; other names still aren't", async () => {
    const w = authWorld({
      server: { trusted_proxies: ["127.0.0.1"], public_url: "https://deals.example.com" },
    });
    expect((await w.req("/health", { host: "deals.example.com" })).status).toBe(200);
    expect((await w.req("/health", { host: "evil.example.com" })).status).toBe(421);
  });
});
