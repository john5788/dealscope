// SPDX-License-Identifier: AGPL-3.0-or-later
// Reading the release archives (design §4.6) for `dealscope upgrade`, without depending on tar or
// unzip being installed: .tar.gz (ustar, GNU long names, pax paths) and .zip (stored or deflated).
// Only regular files are returned, by their path inside the archive.
import { inflateRawSync } from "node:zlib";

const text = new TextDecoder();
const cstr = (b: Uint8Array) => text.decode(b).replace(/\0[\s\S]*$/, "");

export function readTarGz(gz: Uint8Array): Map<string, Uint8Array> {
  const tar = Bun.gunzipSync(gz as Uint8Array<ArrayBuffer>);
  const files = new Map<string, Uint8Array>();
  let off = 0;
  let nextName: string | null = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = Number.parseInt(cstr(h.subarray(124, 136)).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("damaged tar archive");
    const type = String.fromCharCode(h[156] as number);
    let name = cstr(h.subarray(0, 100));
    // POSIX ustar keeps a path prefix; GNU's "ustar  " uses those bytes for other things.
    if (text.decode(h.subarray(257, 263)) === "ustar\0") {
      const prefix = cstr(h.subarray(345, 500));
      if (prefix) name = `${prefix}/${name}`;
    }
    const body = tar.subarray(off + 512, off + 512 + size);
    if (body.length < size) throw new Error("damaged tar archive");
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      nextName = cstr(body);
      continue;
    }
    if (type === "x") {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text.decode(body));
      if (path) nextName = path[1] as string;
      continue;
    }
    if (nextName !== null) {
      name = nextName;
      nextName = null;
    }
    if (type === "0" || type === "\0") files.set(name, body.slice());
  }
  return files;
}

export function readZip(zip: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const u16 = (o: number) => dv.getUint16(o, true);
  const u32 = (o: number) => dv.getUint32(o, true);
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (u32(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("not a zip archive");
  const files = new Map<string, Uint8Array>();
  let p = u32(end + 16);
  for (let n = u16(end + 10); n > 0; n--) {
    if (u32(p) !== 0x02014b50) throw new Error("damaged zip archive");
    const method = u16(p + 10);
    const packed = u32(p + 20);
    const size = u32(p + 24);
    const nameLen = u16(p + 28);
    const local = u32(p + 42);
    const name = text.decode(zip.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + u16(p + 30) + u16(p + 32);
    if (name.endsWith("/")) continue;
    if (packed === 0xffffffff || size === 0xffffffff) throw new Error("zip64 isn't supported");
    if (u32(local) !== 0x04034b50) throw new Error("damaged zip archive");
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    const data = zip.subarray(start, start + packed);
    let out: Uint8Array;
    if (method === 0) out = data.slice();
    else if (method === 8) out = new Uint8Array(inflateRawSync(data));
    else throw new Error(`unsupported zip compression method ${method}`);
    if (out.length !== size) throw new Error("damaged zip archive");
    files.set(name, out);
  }
  return files;
}
