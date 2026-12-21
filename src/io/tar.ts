import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Parser, ReadEntry } from "tar";
import type { Places } from "fleethosts/places";

const require = createRequire(import.meta.url);
let tarModule: { Parser: typeof Parser; consumeHeader: symbol | undefined } | undefined;

function loadTar() {
  if (!tarModule) {
    // SAFETY: "tar" is a direct runtime dependency whose CommonJS/ESM exports match its package types.
    const mod = require("tar") as typeof import("tar");
    tarModule = {
      Parser: mod.Parser,
      consumeHeader: Object.getOwnPropertySymbols(mod.Parser.prototype).find(
        (symbol) => symbol.description === "consumeHeader",
      ),
    };
  }
  return tarModule;
}

const zlib = () => process.getBuiltinModule("node:zlib");

/** A relative `/`-separated path that stays inside the folder it is extracted to, or undefined. */
function safeRelativePath(raw: string): string | undefined {
  if (
    !raw ||
    raw.includes("\0") ||
    raw.includes("\\") ||
    raw.startsWith("/") ||
    /^[A-Za-z]:/.test(raw)
  )
    return undefined;
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return undefined;
  return parts.join("/");
}

/** The most a .tgz may unpack to, and the most entries it may hold. */
const UNPACKED_LIMIT = 100 * 1024 * 1024;
const ENTRY_LIMIT = 50_000;

/** Unpacks a gzip stream, refusing one that unpacks to more than the limit. */
export function gunzipCapped(places: Places, gz: Uint8Array): Buffer {
  try {
    return zlib().gunzipSync(gz, { maxOutputLength: UNPACKED_LIMIT });
  } catch (error) {
    if (error instanceof RangeError)
      throw new Error(
        `the archive unpacks to more than 100 MB, over ${places.program}'s size limit`,
      );
    throw error;
  }
}

/** Entry types that hold a file's bytes, as `skills` extracts them. */
const FILE_TYPES = new Set(["File", "OldFile", "ContiguousFile"]);

const tooMany = (places: Places) =>
  new Error(`the archive has more than ${ENTRY_LIMIT} entries, over ${places.program}'s limit`);

const END_BLOCK = Buffer.alloc(512);

/**
 * Reads an unpacked tar as node-tar reads it, the way `skills` does: long names (pax `path`, GNU
 * `L`) applied, and an archive with a bad header checksum refused. Hands `onEntry` each entry
 * before its body, and throws past the entry limit. All headers count, including metadata and
 * ignored entries, but not zero padding at the end of the archive.
 */
function readTar(places: Places, tar: Uint8Array, onEntry: (entry: ReadEntry) => void) {
  // node-tar unpacks a gzip it is given, which here would be a second one, past the unpack limit.
  if (tar[0] === 0x1f && tar[1] === 0x8b) throw new Error("the archive is gzipped twice");
  const { Parser: TarParser, consumeHeader } = loadTar();
  if (!consumeHeader)
    throw new Error("cannot enforce the tar header limit with this version of node-tar");
  let failed: Error | undefined;
  const parser = new TarParser({ strict: true, zstd: false, onReadEntry: onEntry });
  const consume = Reflect.get(parser, consumeHeader);
  if (typeof consume !== "function")
    throw new Error("cannot enforce the tar header limit with this version of node-tar");
  let headers = 0;
  Object.defineProperty(parser, consumeHeader, {
    value(this: Parser, chunk: Buffer, offset: number) {
      if (!END_BLOCK.equals(chunk.subarray(offset, offset + 512)) && ++headers > ENTRY_LIMIT)
        throw tooMany(places);
      consume.call(this, chunk, offset);
    },
  });
  parser.on("error", (error) => (failed ??= error));
  // Given the whole archive at once, node-tar reads every entry before `end` returns.
  parser.end(Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength));
  if (failed) throw failed;
}

/**
 * The names and sizes of the regular files in an unpacked tar, without reading their bodies.
 * Throws past the entry limit.
 */
export function tarFileSizes(places: Places, tar: Uint8Array): { name: string; size: number }[] {
  const files: { name: string; size: number }[] = [];
  readTar(places, tar, (entry) => {
    if (FILE_TYPES.has(entry.type)) files.push({ name: entry.path, size: entry.size });
    entry.resume();
  });
  return files;
}

export interface TarFile {
  bytes: Uint8Array;
  execute: number;
}

export function readTarFiles(places: Places, archive: Uint8Array): Map<string, TarFile> {
  const tar = archive[0] === 0x1f && archive[1] === 0x8b ? gunzipCapped(places, archive) : archive;
  return regularFiles(places, tar);
}

export function readTgz(places: Places, gz: Uint8Array): Map<string, Uint8Array> {
  const files = regularFiles(places, gunzipCapped(places, gz));
  return new Map(Array.from(files, ([path, file]) => [path, file.bytes]));
}

function regularFiles(places: Places, tar: Uint8Array) {
  if (tar.byteLength > UNPACKED_LIMIT)
    throw new Error(`the archive unpacks to more than 100 MB, over ${places.program}'s size limit`);
  const files = new Map<string, TarFile>();
  readTar(places, tar, (entry) => {
    const name = entry.path;
    if (entry.type === "Link" || entry.type === "SymbolicLink")
      throw new Error(`archive entry ${name} is a link`);
    if (!FILE_TYPES.has(entry.type)) {
      entry.resume();
      return;
    }
    const path = safeRelativePath(name);
    if (!path) throw new Error(`archive entry ${name} would be written outside the package`);
    if (files.has(path)) throw new Error(`duplicate archive entry ${path}`);
    const chunks: Buffer[] = [];
    entry.on("data", (chunk: Buffer) => chunks.push(chunk));
    // A body that came in one chunk is a view of the unpacked archive, kept without a copy.
    entry.on("end", () => {
      const [only] = chunks;
      const bytes = only && chunks.length === 1 ? only : Buffer.concat(chunks);
      files.set(path, { bytes, execute: (entry.mode ?? 0) & 0o111 });
    });
  });
  return files;
}

/** Writes archive files under `dir`, dropping the first path segment (npm's `package/`). */
export function extractStripped(files: Map<string, Uint8Array>, dir: string) {
  for (const [path, content] of files) {
    const stripped = path.split("/").slice(1).join("/");
    if (!stripped) continue;
    const target = join(dir, stripped);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** A zip number past `Number.MAX_SAFE_INTEGER` reads as invalid. */
function safe(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`invalid zip archive: ${what}`);
  return Number(value);
}

/**
 * Each entry of a zip archive as its central directory lists it, with the size it unpacks to (zip64
 * sizes and offsets read). Throws for an archive that is not a zip, and past the entry limit.
 */
export function* zipEntries(
  places: Places,
  zip: Uint8Array,
): Generator<{ name: string; directory: boolean; size: number }> {
  const buffer = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const invalid = (what: string) => new Error(`invalid zip archive: ${what}`);
  const within = (offset: number, length: number, what: string) => {
    if (offset < 0 || offset + length > buffer.length) throw invalid(what);
  };
  // The end of central directory record, 22 bytes, then a comment of at most 65535.
  let end = -1;
  for (let at = buffer.length - 22; at >= 0 && at >= buffer.length - 22 - 0xffff; at--)
    if (buffer.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  if (end < 0) throw invalid("no end of central directory");
  let entries = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  if (entries === 0xffff || offset === 0xffffffff) {
    const locator = end - 20;
    within(locator, 20, "no zip64 locator");
    if (buffer.readUInt32LE(locator) !== 0x07064b50) throw invalid("no zip64 locator");
    const record = safe(buffer.readBigUInt64LE(locator + 8), "zip64 record offset");
    within(record, 56, "zip64 end of central directory");
    if (buffer.readUInt32LE(record) !== 0x06064b50) throw invalid("zip64 end of central directory");
    entries = safe(buffer.readBigUInt64LE(record + 32), "zip64 entry count");
    offset = safe(buffer.readBigUInt64LE(record + 48), "zip64 central directory offset");
  }
  if (entries > ENTRY_LIMIT) throw tooMany(places);
  for (let i = 0; i < entries; i++) {
    within(offset, 46, "central directory entry");
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw invalid("central directory entry");
    let size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const type = (buffer.readUInt32LE(offset + 38) >>> 16) & 0o170000;
    const extra = offset + 46 + nameLength;
    within(offset + 46, nameLength + extraLength + commentLength, "central directory entry");
    const name = buffer.subarray(offset + 46, extra).toString("utf8");
    if (size === 0xffffffff) {
      // The zip64 extra field (id 1) starts with the unpacked size when the entry's says 0xffffffff.
      let at = extra;
      let found = false;
      while (at + 4 <= extra + extraLength) {
        const id = buffer.readUInt16LE(at);
        const length = buffer.readUInt16LE(at + 2);
        if (id === 1 && length >= 8 && at + 12 <= extra + extraLength) {
          size = safe(buffer.readBigUInt64LE(at + 4), "zip64 entry size");
          found = true;
          break;
        }
        at += 4 + length;
      }
      if (!found) throw invalid("zip64 entry size");
    }
    yield { name, directory: name.endsWith("/") || type === 0o040000, size };
    offset = extra + extraLength + commentLength;
  }
}
