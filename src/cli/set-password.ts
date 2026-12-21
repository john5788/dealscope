// SPDX-License-Identifier: AGPL-3.0-or-later
// `dealscope set-password` (design §4.5): the owner's password, set in a terminal on this machine.
// It turns sign-in on before Dealscope is opened to the network, and gets the owner back in after
// forgetting it. In a terminal it asks for the username and the password twice, without echoing
// the password; with input piped in, the first line is the password (--username sets the name).
import type { Database } from "bun:sqlite";
import { checkPassword, checkUsername, setOwnerPassword } from "../auth/accounts.ts";
import { findOwner } from "../db/repo/users.ts";
import { ServiceError } from "../services/service-error.ts";

export interface Terminal {
  /** Whether a person is typing (a TTY), so questions can be asked again. */
  interactive: boolean;
  /** One line of input; hidden isn't echoed. null: the input ended or was cancelled. */
  ask(question: string, opts?: { hidden?: boolean }): Promise<string | null>;
  say(line: string): void;
  error(line: string): void;
}

const TRIES = 3;

class Cancelled extends Error {}

export async function setPasswordCommand(
  db: Database,
  term: Terminal,
  opts: { username?: string } = {},
  now: () => Date = () => new Date(),
): Promise<number> {
  const owner = findOwner(db);
  if (!owner) throw new Error("the owner account is missing");
  const ask = async (q: string, hidden = false) => {
    const a = await term.ask(q, { hidden });
    if (a === null) throw new Cancelled();
    return a;
  };
  /** Ask until the answer passes, three times in a terminal, once from a pipe. */
  const until = async <T>(get: () => Promise<T>): Promise<T> => {
    for (let i = 1; ; i++) {
      try {
        return await get();
      } catch (err) {
        if (!(err instanceof ServiceError) || !term.interactive || i === TRIES) throw err;
        term.error(err.message);
      }
    }
  };

  try {
    let username = opts.username;
    if (username !== undefined) checkUsername(db, username, owner.id);
    else if (term.interactive) {
      username = await until(async () => {
        const name = (await ask(`Username [${owner.username}]: `)).trim() || owner.username;
        checkUsername(db, name, owner.id);
        return name;
      });
    }
    const password = await until(async () => {
      const first = await ask("Password: ", true);
      checkPassword(first);
      if (term.interactive && (await ask("Password again: ", true)) !== first)
        throw new ServiceError("The passwords don't match.");
      return first;
    });
    const r = await setOwnerPassword(
      db,
      { password, ...(username !== undefined ? { username } : {}) },
      now(),
    );
    term.say(
      r.firstPassword
        ? `Password set. Sign-in is on: sign in as ${r.username}.`
        : `Password changed for ${r.username}. Every session was signed out: sign in again with the new password.`,
    );
    return 0;
  } catch (err) {
    if (err instanceof Cancelled) {
      term.error("Cancelled: the password wasn't changed.");
      return 1;
    }
    if (err instanceof ServiceError) {
      term.error(err.message);
      return 1;
    }
    throw err;
  }
}

/** The process's own terminal: a TTY when there is one, otherwise the lines piped in. */
export async function processTerminal(): Promise<Terminal> {
  const say = (line: string) => console.log(line);
  const error = (line: string) => console.error(line);
  if (!process.stdin.isTTY) {
    const lines = (await Bun.stdin.text()).split(/\r?\n/);
    return { interactive: false, ask: async () => lines.shift() ?? null, say, error };
  }
  return { interactive: true, ask: readTtyLine, say, error };
}

/** One line from the TTY in raw mode, so a hidden answer isn't echoed. Ctrl-C or Ctrl-D cancels. */
function readTtyLine(question: string, opts: { hidden?: boolean } = {}): Promise<string | null> {
  const stdin = process.stdin;
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve) => {
    let value = "";
    const finish = (result: string | null) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      resolve(result);
    };
    const onData = (chunk: string) => {
      if (chunk.startsWith("\u001b")) return; // arrow keys and the like
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish(value);
        if (ch === "\u0003" || (ch === "\u0004" && !value)) return finish(null);
        if (ch === "\u007f" || ch === "\b") {
          if (!value) continue;
          value = Array.from(value).slice(0, -1).join("");
          if (!opts.hidden) process.stdout.write("\b \b");
          continue;
        }
        if (ch < " ") continue;
        value += ch;
        if (!opts.hidden) process.stdout.write(ch);
      }
    };
    stdin.on("data", onData);
  });
}
