// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke test (design §4.6): start Dealscope with a temporary home, check GET /health, stop it,
// and confirm nothing was written outside the home folder.
//
//   bun scripts/smoke.ts <command…>       e.g. bun scripts/smoke.ts ./dealscope
//
// Every location a program might write to by default (HOME, TMPDIR, XDG_*, APPDATA …) is
// pointed at an empty "canary" folder; after the run each canary must still be empty.
// Uses only Bun and node: built-ins, so it runs without `bun install`.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export interface SmokeOptions {
  /** Folder to create the sandbox in. Default: .test-tmp/ in the current directory. */
  workDir?: string;
  timeoutMs?: number;
  /** Extra environment variables for the child. */
  env?: Record<string, string>;
  keep?: boolean;
}

export interface SmokeResult {
  ok: boolean;
  health?: unknown;
  /** Files found in canary folders, relative to the sandbox. */
  outsideWrites: string[];
  /** Files created in the home folder, relative to it. */
  homeFiles: string[];
  output: string;
  error?: string;
}

const CANARIES = {
  HOME: "home",
  USERPROFILE: "home",
  TMPDIR: "tmp",
  TMP: "tmp",
  TEMP: "tmp",
  XDG_CONFIG_HOME: "xdg-config",
  XDG_DATA_HOME: "xdg-data",
  XDG_CACHE_HOME: "xdg-cache",
  XDG_STATE_HOME: "xdg-state",
  XDG_RUNTIME_DIR: "xdg-runtime",
  APPDATA: "appdata",
  LOCALAPPDATA: "localappdata",
} as const;

// Kept from the parent environment so the child can run at all (Windows needs SystemRoot for sockets).
const PASS_THROUGH = [
  "PATH",
  "Path",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "ComSpec",
  "PATHEXT",
  "OS",
];

function listFiles(dir: string, base = dir): string[] {
  let out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out = out.concat(listFiles(p, base));
    else out.push(p.slice(base.length + 1));
  }
  return out;
}

export async function smoke(command: string[], opts: SmokeOptions = {}): Promise<SmokeResult> {
  const sandbox = resolve(
    opts.workDir ?? ".test-tmp",
    `smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const homeDir = join(sandbox, "dealscope-home");
  const canaryRoot = join(sandbox, "canary");
  const cwd = join(canaryRoot, "cwd");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const env: Record<string, string> = {};
  for (const k of PASS_THROUGH) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  for (const [k, sub] of Object.entries(CANARIES)) {
    const dir = join(canaryRoot, sub);
    mkdirSync(dir, { recursive: true });
    env[k] = dir;
  }
  Object.assign(env, { DEALSCOPE_PORT: "0", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, opts.env);

  // The child runs in a canary folder, so make a relative executable path absolute first.
  const [exe, ...rest] = command;
  if (!exe) throw new Error("smoke: no command given");
  const exePath = /[\\/]/.test(exe) ? resolve(exe) : exe;
  const proc = Bun.spawn([exePath, ...rest, "--home", homeDir], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const result: SmokeResult = { ok: false, outsideWrites: [], homeFiles: [], output: "" };

  const pump = async (stream: ReadableStream<Uint8Array>, onText: (s: string) => void) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
  };
  const listening = new Promise<string>((resolveUrl, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for 'listening on'")),
      opts.timeoutMs ?? 20_000,
    );
    const onText = (s: string) => {
      output += s;
      const m = /listening on (http:\/\/\S+)/.exec(output);
      if (m?.[1]) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    };
    void pump(proc.stdout, onText);
    void pump(proc.stderr, onText);
    void proc.exited.then((code) => reject(new Error(`exited early with code ${code}`)));
  });

  try {
    const url = await listening;
    const res = await fetch(`${url}/health`, { headers: { host: new URL(url).host } });
    result.health = await res.json();
    if (res.status !== 200 || (result.health as { status?: string }).status !== "ok") {
      throw new Error(`/health returned ${res.status}: ${JSON.stringify(result.health)}`);
    }
  } catch (err) {
    result.error = (err as Error).message;
  } finally {
    proc.kill();
    await proc.exited;
  }

  // The working directory is a canary too: writing there is writing outside the home.
  result.outsideWrites = listFiles(canaryRoot);
  result.homeFiles = listFiles(homeDir);
  if (!result.error && result.outsideWrites.length) {
    result.error = `wrote outside the home folder: ${result.outsideWrites.join(", ")}`;
  }
  if (
    !result.error &&
    !result.homeFiles.some((f) => f.replaceAll("\\", "/") === "data/dealscope.db")
  ) {
    result.error = "data/dealscope.db was not created in the home folder";
  }
  result.output = output;
  result.ok = !result.error;
  if (!opts.keep) rmSync(sandbox, { recursive: true, force: true });
  return result;
}

if (import.meta.main) {
  const command = process.argv.slice(2);
  if (command.length === 0) {
    console.error("usage: bun scripts/smoke.ts <command…>");
    process.exit(2);
  }
  const r = await smoke(command);
  console.log(r.output.trimEnd());
  console.log(`health: ${JSON.stringify(r.health)}`);
  console.log(`home files: ${r.homeFiles.join(", ")}`);
  if (!r.ok) {
    console.error(`SMOKE FAILED: ${r.error}`);
    process.exit(1);
  }
  console.log("SMOKE OK: /health answered and nothing was written outside the home folder");
}
