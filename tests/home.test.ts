// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { smoke } from "../scripts/smoke.ts";
import { Home, HomePathError, isInside, resolveHomeLocation } from "../src/home.ts";
import { makeTempDir, REPO_ROOT } from "./helpers/tmp.ts";

describe("home folder resolution (design §4.4)", () => {
  const base = { env: {}, compiled: false, execPath: "/opt/ds/dealscope", repoRoot: "/repo" };

  test("--home wins over everything", () => {
    const loc = resolveHomeLocation({
      ...base,
      flag: "/x/home",
      env: { DEALSCOPE_HOME: "/y" },
      compiled: true,
    });
    expect(loc).toEqual({ root: resolve("/x/home"), origin: "flag" });
  });
  test("DEALSCOPE_HOME beats the executable folder", () => {
    const loc = resolveHomeLocation({ ...base, env: { DEALSCOPE_HOME: "/y" }, compiled: true });
    expect(loc).toEqual({ root: resolve("/y"), origin: "env" });
  });
  test("the release executable uses its own folder", () => {
    expect(resolveHomeLocation({ ...base, compiled: true })).toEqual({
      root: resolve("/opt/ds"),
      origin: "executable",
    });
  });
  test("development uses dev-home/ in the repo", () => {
    expect(resolveHomeLocation(base)).toEqual({ root: join("/repo", "dev-home"), origin: "dev" });
  });
});

describe("Home paths never escape the home folder", () => {
  const home = new Home("/srv/dealscope");

  test("layout paths are inside", () => {
    for (const p of [
      home.configFile,
      home.envFile,
      home.dbFile,
      home.imagesDir,
      home.backupsDir,
      home.tmpDir,
      home.logsDir,
    ]) {
      expect(isInside(home.root, p)).toBe(true);
    }
    expect(home.dbFile).toBe(join(resolve("/srv/dealscope"), "data", "dealscope.db"));
  });
  test("relative escapes are refused", () => {
    expect(() => home.path("..", "etc", "passwd")).toThrow(HomePathError);
    expect(() => home.path("data", "../../x")).toThrow(HomePathError);
  });
  test("absolute segments are refused", () => {
    expect(() => home.path("/tmp/x")).toThrow(HomePathError);
  });
  test("a sibling with a shared prefix is not inside", () => {
    expect(isInside("/srv/dealscope", "/srv/dealscope-other/x")).toBe(false);
  });
  test("ensureLayout creates every folder", () => {
    const h = new Home(join(makeTempDir("home"), "h"));
    h.ensureLayout();
    for (const d of [h.dataDir, h.imagesDir, h.backupsDir, h.tmpDir, h.logsDir])
      expect(statSync(d).isDirectory()).toBe(true);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && /\.(ts|sql|html)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

describe("no writes outside the home folder", () => {
  // Static guard: no code may reach for the usual out-of-home write locations.
  const FORBIDDEN: [RegExp, string][] = [
    [/\btmpdir\s*\(/, "os.tmpdir()"],
    [/\bhomedir\s*\(/, "os.homedir()"],
    [
      /process\.env\.(HOME|USERPROFILE|TMPDIR|TEMP|TMP|APPDATA|LOCALAPPDATA)\b/,
      "home/temp env var",
    ],
    [/\bXDG_[A-Z_]+/, "XDG directory"],
    [/["'`]\/(tmp|var|etc)\//, "absolute system path"],
    [/["'`]~\//, "~/ path"],
  ];

  test("src/ never names a write location outside the home", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(join(REPO_ROOT, "src"))) {
      const text = readFileSync(file, "utf8");
      for (const [re, what] of FORBIDDEN) {
        if (re.test(text)) hits.push(`${relative(REPO_ROOT, file)}: ${what}`);
      }
    }
    expect(hits).toEqual([]);
  });

  // Runtime guard: start the real daemon with HOME, TMPDIR, XDG_* … pointed at empty canary folders.
  test("starting and stopping writes only inside the home", async () => {
    const r = await smoke([process.execPath, join(REPO_ROOT, "src", "main.ts")], {
      workDir: makeTempDir("smoke"),
    });
    if (!r.ok) console.error(r.output);
    expect(r.error).toBeUndefined();
    expect(r.outsideWrites).toEqual([]);
    const files = r.homeFiles.map((f) => f.replaceAll("\\", "/"));
    for (const f of ["config.toml", "data/dealscope.db", "logs/dealscope.log"]) {
      expect(files).toContain(f);
    }
    // SQLite's -wal/-shm files may remain if the process is stopped abruptly (Windows has no
    // SIGTERM); they're inside the home, which is all that matters here.
    const expected =
      /^(config\.toml|logs\/dealscope\.log|data\/dealscope\.db(-wal|-shm)?|data\/backups\/dealscope-\d{4}-\d{2}-\d{2}\.db)$/;
    expect(files.filter((f) => !expected.test(f))).toEqual([]);
    expect(r.health).toMatchObject({ status: "ok" });
  }, 30_000);
});

test("dev-home is gitignored", () => {
  const ignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8").split(/\r?\n/);
  for (const entry of [
    "/dev-home/",
    "/data/",
    "/logs/",
    ".env",
    "/.test-tmp/",
    "/.cache/",
    "/node_modules/",
    "/dist/",
  ]) {
    expect(ignore).toContain(entry);
  }
  expect(existsSync(join(REPO_ROOT, ".gitignore"))).toBe(true);
});
