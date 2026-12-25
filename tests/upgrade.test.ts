// SPDX-License-Identifier: AGPL-3.0-or-later
// `dealscope upgrade` (design §4.6): the latest GitHub release for this platform, checked against
// SHA256SUMS and run once before it replaces anything. GitHub is faked; nothing here goes online.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { releaseVersion } from "../scripts/build.ts";
import { readTarGz, readZip } from "../src/cli/archive.ts";
import {
  archiveName,
  compareVersions,
  OLD_EXE,
  type UpgradeDeps,
  upgradeCommand,
} from "../src/cli/upgrade.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | undefined) => new TextDecoder().decode(b);

/** A minimal ustar .tar.gz (the reader doesn't check header checksums). */
function tarGz(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const [name, body] of Object.entries(files)) {
    const data = enc(body);
    const h = new Uint8Array(512);
    h.set(enc(name), 0);
    h.set(enc("0000755\0"), 100);
    h.set(enc(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
    h[156] = "0".charCodeAt(0);
    h.set(enc("ustar\0"), 257);
    parts.push(h, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return new Uint8Array(Bun.gzipSync(Buffer.concat(parts)));
}

/** A minimal zip: each entry deflated, plus a directory entry. */
function zip(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const entries: [string, Uint8Array, Uint8Array, number][] = [["top/", enc(""), enc(""), 0]];
  for (const [name, body] of Object.entries(files)) {
    const data = enc(body);
    entries.push([name, data, new Uint8Array(deflateRawSync(data)), 8]);
  }
  for (const [name, data, packed, method] of entries) {
    const n = enc(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    central.push(c, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}

describe("reading release archives", () => {
  const files = { "dealscope-1.2.0-x/dealscope": "#!exe", "dealscope-1.2.0-x/README.md": "# hi" };

  test("tar.gz and zip, regular files only", () => {
    expect(Object.fromEntries([...readTarGz(tarGz(files))].map(([k, v]) => [k, dec(v)]))).toEqual(
      files,
    );
    expect(Object.fromEntries([...readZip(zip(files))].map(([k, v]) => [k, dec(v)]))).toEqual(
      files,
    );
  });

  test("damaged archives are refused", () => {
    expect(() => readZip(enc("not a zip at all, not even close"))).toThrow(/not a zip/);
    const t = tarGz({ "a/b": "x".repeat(2000) });
    const tar = Bun.gunzipSync(t);
    expect(() => readTarGz(Bun.gzipSync(tar.subarray(0, 1024)))).toThrow(/damaged/);
  });

  // The real tools the release build uses (scripts/build.ts), where they're installed.
  const long = `dealscope-1.2.0-linux-x64-musl/${"deep/".repeat(20)}file.txt`;
  test.skipIf(!Bun.which("tar"))("what tar -czf writes, long names included", () => {
    const dir = makeTempDir("archive");
    mkdirSync(join(dir, "src", long, ".."), { recursive: true });
    writeFileSync(join(dir, "src", long), "deep");
    writeFileSync(join(dir, "src", "dealscope-1.2.0-linux-x64-musl", "dealscope"), "#!exe");
    const out = join(dir, "a.tar.gz");
    const p = Bun.spawnSync(["tar", "-czf", out, "dealscope-1.2.0-linux-x64-musl"], {
      cwd: join(dir, "src"),
    });
    expect(p.exitCode).toBe(0);
    const read = readTarGz(readFileSync(out));
    expect(dec(read.get(long))).toBe("deep");
    expect(dec(read.get("dealscope-1.2.0-linux-x64-musl/dealscope"))).toBe("#!exe");
  });

  test.skipIf(!Bun.which("zip"))("what zip -qr writes", () => {
    const dir = makeTempDir("archive");
    mkdirSync(join(dir, "src", "top"), { recursive: true });
    writeFileSync(join(dir, "src", "top", "dealscope.exe"), "MZ".repeat(5000));
    writeFileSync(join(dir, "src", "top", "LICENSE"), "AGPL");
    const out = join(dir, "a.zip");
    expect(Bun.spawnSync(["zip", "-qr", out, "top"], { cwd: join(dir, "src") }).exitCode).toBe(0);
    const read = readZip(readFileSync(out));
    expect(dec(read.get("top/dealscope.exe"))).toBe("MZ".repeat(5000));
    expect(dec(read.get("top/LICENSE"))).toBe("AGPL");
  });
});

describe("versions", () => {
  test("compared as numbers, with or without a v", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("v1.2.0", "1.2.0")).toBe(0);
    expect(compareVersions("1.1.0", "1.2.0")).toBeLessThan(0);
  });

  test("a beta comes before its release, and after the release before it", () => {
    expect(compareVersions("3.2.0-beta.1", "3.2.0")).toBeLessThan(0);
    expect(compareVersions("3.2.0-beta.2", "3.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("3.2.0-beta.10", "3.2.0-beta.9")).toBeGreaterThan(0);
    expect(compareVersions("3.2.0-beta.1", "3.1.4")).toBeGreaterThan(0);
    expect(compareVersions("v3.2.0-beta.1", "3.2.0-beta.1")).toBe(0);
    expect(() => compareVersions("3.2.0-rc1", "3.2.0")).toThrow();
  });

  test("a beta tag needs no version bump; a release tag must be package.json's version", () => {
    expect(releaseVersion(undefined, "3.1.4")).toBe("3.1.4");
    expect(releaseVersion("3.1.4", "3.1.4")).toBe("3.1.4");
    // Right after releasing 3.1.4: a beta of the next version, or of 3.1.4 itself.
    expect(releaseVersion("v3.2.0-beta.3", "3.1.4")).toBe("3.2.0-beta.3");
    expect(releaseVersion("3.1.5-beta.1", "3.1.4")).toBe("3.1.5-beta.1");
    expect(releaseVersion("3.1.4-beta.1", "3.1.4")).toBe("3.1.4-beta.1");
    expect(() => releaseVersion("3.2.0", "3.1.4")).toThrow("neither");
    expect(() => releaseVersion("3.1.3-beta.1", "3.1.4")).toThrow("neither");
    expect(() => releaseVersion("3.2.0-beta.x", "3.1.4")).toThrow("neither");
  });

  test("archive names follow the release build", () => {
    expect(archiveName("1.2.0", "linux-x64-musl")).toBe("dealscope-1.2.0-linux-x64-musl.tar.gz");
    expect(archiveName("1.2.0", "windows-x64")).toBe("dealscope-1.2.0-windows-x64.zip");
  });
});

// ---------------------------------------------------------------------------------- the command

const API = "https://api.github.com/repos/someone/dealscope/releases/latest";
const API_LIST = "https://api.github.com/repos/someone/dealscope/releases?per_page=30";
const DL = "https://github.com/someone/dealscope/releases/download/1.2.0";

interface World {
  dir: string;
  exe: string;
  deps: UpgradeDeps;
  fetched: string[];
  out: string[];
  err: string[];
}

function world(o: {
  target?: string | null;
  latest?: string;
  version?: string;
  tamper?: boolean;
  probe?: string | null;
  status?: number;
  /** What the release list (upgrade --beta) has; `latest` is the one with archives. */
  list?: { tag: string; prerelease?: boolean; draft?: boolean }[];
}): World {
  const target = o.target === undefined ? "linux-x64" : o.target;
  const latest = o.latest ?? "1.2.0";
  const windows = target?.startsWith("windows") ?? false;
  const exeName = windows ? "dealscope.exe" : "dealscope";
  const dir = makeTempDir("upgrade");
  const exe = join(dir, exeName);
  writeFileSync(exe, "old executable");
  writeFileSync(join(dir, "README.md"), "old readme");
  writeFileSync(join(dir, "config.toml"), "mine");
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, ".env"), "SECRET=mine");

  const folder = `dealscope-${latest}-${target}`;
  const contents = {
    [`${folder}/${exeName}`]: "new executable",
    [`${folder}/README.md`]: "new readme",
    [`${folder}/LICENSE`]: "AGPL",
    [`${folder}/THIRD-PARTY-NOTICES.txt`]: "notices",
    [`${folder}/config.example.toml`]: "example",
    [`${folder}/.env.example`]: "env example",
    [`${folder}/config.toml`]: "never installed",
  };
  const name = archiveName(latest, target ?? "linux-x64");
  const archive = windows ? zip(contents) : tarGz(contents);
  const sum = new Bun.CryptoHasher("sha256").update(o.tamper ? enc("other") : archive);
  const sums = `${sum.digest("hex")}  ${name}\n${"0".repeat(64)}  something-else.tar.gz\n`;

  const fetched: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: UpgradeDeps = {
    version: o.version ?? "1.1.0",
    target,
    repository: "https://github.com/someone/dealscope",
    execPath: exe,
    fetch: async (url, init) => {
      fetched.push(url);
      expect(new Headers(init?.headers).get("user-agent")).toBe(
        `dealscope/${o.version ?? "1.1.0"}`,
      );
      if (url === API) {
        if (o.status) return new Response("{}", { status: o.status });
        return Response.json({
          tag_name: latest,
          html_url: `https://github.com/someone/dealscope/releases/tag/${latest}`,
          assets: [
            { name, browser_download_url: `${DL}/${name}` },
            { name: "SHA256SUMS", browser_download_url: `${DL}/SHA256SUMS` },
          ],
        });
      }
      if (url === API_LIST) {
        return Response.json(
          (o.list ?? [{ tag: latest }]).map((r) => ({
            tag_name: r.tag,
            html_url: `https://github.com/someone/dealscope/releases/tag/${r.tag}`,
            prerelease: r.prerelease ?? r.tag.includes("-"),
            draft: r.draft ?? false,
            assets:
              r.tag === latest
                ? [
                    { name, browser_download_url: `${DL}/${name}` },
                    { name: "SHA256SUMS", browser_download_url: `${DL}/SHA256SUMS` },
                  ]
                : [],
          })),
        );
      }
      if (url === `${DL}/${name}`) return new Response(archive);
      if (url === `${DL}/SHA256SUMS`) return new Response(sums);
      return new Response("not found", { status: 404 });
    },
    probe: (path) => {
      expect(path).not.toBe(exe);
      expect(readFileSync(path, "utf8")).toBe("new executable");
      return o.probe === undefined ? `dealscope ${latest} (abc123)\n` : o.probe;
    },
    say: (l) => out.push(l),
    error: (l) => err.push(l),
  };
  return { dir, exe, deps, fetched, out, err };
}

const untouched = (w: World) => {
  expect(readFileSync(w.exe, "utf8")).toBe("old executable");
  expect(readFileSync(join(w.dir, "README.md"), "utf8")).toBe("old readme");
  expect(existsSync(join(w.dir, ".dealscope-upgrade"))).toBe(false);
};

describe("dealscope upgrade", () => {
  test("installs the new executable and reference files, and nothing of yours", async () => {
    const w = world({});
    expect(await upgradeCommand(w.deps)).toBe(0);
    expect(w.err).toEqual([]);
    expect(readFileSync(w.exe, "utf8")).toBe("new executable");
    expect(readFileSync(join(w.dir, "README.md"), "utf8")).toBe("new readme");
    expect(readFileSync(join(w.dir, "LICENSE"), "utf8")).toBe("AGPL");
    expect(readFileSync(join(w.dir, "config.toml"), "utf8")).toBe("mine");
    expect(readFileSync(join(w.dir, ".env"), "utf8")).toBe("SECRET=mine");
    expect(readdirSync(w.dir).sort()).toEqual([
      ".env",
      ".env.example",
      "LICENSE",
      "README.md",
      "THIRD-PARTY-NOTICES.txt",
      "config.example.toml",
      "config.toml",
      "data",
      "dealscope",
    ]);
    expect(w.out).toContain("dealscope 1.1.0 → 1.2.0 (linux-x64)");
    expect(w.out).toContain("Upgraded to 1.2.0. Restart Dealscope to use it.");
  });

  test("on Windows the running executable is moved aside, then removed next time", async () => {
    const w = world({ target: "windows-x64" });
    expect(await upgradeCommand(w.deps)).toBe(0);
    expect(readFileSync(w.exe, "utf8")).toBe("new executable");
    expect(readFileSync(join(w.dir, OLD_EXE), "utf8")).toBe("old executable");
  });

  test("the musl build fetches the musl archive", async () => {
    const w = world({ target: "linux-x64-musl" });
    expect(await upgradeCommand(w.deps)).toBe(0);
    expect(w.fetched).toContain(`${DL}/dealscope-1.2.0-linux-x64-musl.tar.gz`);
  });

  test("a download that doesn't match SHA256SUMS changes nothing", async () => {
    const w = world({ tamper: true });
    expect(await upgradeCommand(w.deps)).toBe(1);
    expect(w.err[0]).toContain("doesn't match its checksum");
    untouched(w);
  });

  test("an executable that doesn't run here, or is another version, changes nothing", async () => {
    for (const probe of [null, "dealscope 1.1.9 (abc)\n"]) {
      const w = world({ probe });
      expect(await upgradeCommand(w.deps)).toBe(1);
      expect(w.err[0]).toContain("the new executable doesn't run here");
      untouched(w);
    }
  });

  test("up to date, or newer than the latest release: nothing to do, nothing downloaded", async () => {
    for (const [version, says] of [
      ["1.2.0", "dealscope 1.2.0 is the latest version."],
      ["1.3.0", "is newer than the latest release (1.2.0)"],
    ] as const) {
      const w = world({ version });
      expect(await upgradeCommand(w.deps)).toBe(0);
      expect(w.out.join("\n")).toContain(says);
      expect(w.fetched).toEqual([API]);
      untouched(w);
    }
  });

  test("--check only says what's available", async () => {
    const w = world({});
    expect(await upgradeCommand(w.deps, { check: true })).toBe(0);
    expect(w.out[0]).toBe(
      "dealscope 1.2.0 is available (this is 1.1.0): https://github.com/someone/dealscope/releases/tag/1.2.0",
    );
    expect(w.fetched).toEqual([API]);
    untouched(w);
  });

  test("--beta takes the newest beta or release; drafts and other tags are skipped", async () => {
    const w = world({
      version: "3.1.4",
      latest: "3.2.0-beta.2",
      list: [
        { tag: "3.2.0-beta.3", draft: true },
        { tag: "3.2.0-beta.2" },
        { tag: "nightly" },
        { tag: "3.2.0-beta.1" },
        { tag: "3.1.4" },
      ],
    });
    expect(await upgradeCommand(w.deps, { beta: true })).toBe(0);
    expect(w.err).toEqual([]);
    expect(w.fetched[0]).toBe(API_LIST);
    expect(readFileSync(w.exe, "utf8")).toBe("new executable");
    expect(w.out).toContain("Upgraded to 3.2.0-beta.2. Restart Dealscope to use it.");
  });

  test("--beta moves a beta on to its release once it's out", async () => {
    const w = world({
      version: "3.2.0-beta.2",
      latest: "3.2.0",
      list: [{ tag: "3.2.0" }, { tag: "3.2.0-beta.2" }],
    });
    expect(await upgradeCommand(w.deps, { beta: true })).toBe(0);
    expect(w.out).toContain("dealscope 3.2.0-beta.2 → 3.2.0 (linux-x64)");
  });

  test("without --beta a beta stays put until a newer release, and says how to get betas", async () => {
    const w = world({ version: "3.2.0-beta.1", latest: "3.1.4" });
    expect(await upgradeCommand(w.deps)).toBe(0);
    expect(w.out.join("\n")).toContain("is newer than the latest release (3.1.4)");
    expect(w.out.join("\n")).toContain("`dealscope upgrade --beta`");
    expect(w.fetched).toEqual([API]);
    untouched(w);
  });

  test("refused under bun run, and when GitHub has no release", async () => {
    const dev = world({ target: null });
    expect(await upgradeCommand(dev.deps)).toBe(1);
    expect(dev.err[0]).toContain("isn't a release executable");
    expect(dev.fetched).toEqual([]);

    const none = world({ status: 404 });
    expect(await upgradeCommand(none.deps)).toBe(1);
    expect(none.err[0]).toContain("someone/dealscope has no releases yet");
    untouched(none);
  });
});
