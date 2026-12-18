import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Places } from "fleethosts/places";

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

const tooMany = (places: Places) =>
  new Error(`the archive has more than ${ENTRY_LIMIT} entries, over ${places.program}'s limit`);

interface TarEntry {
  path: string;
  type: string;
  size: number;
  mode: number;
  body: Buffer;
}

interface PaxFields {
  path?: string;
  size?: number;
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let i = offset, end = offset + 512; i < end; i++) {
    if (buffer[i] !== 0) return false;
  }
  return true;
}

function readTarString(buffer: Buffer, start: number, maxLength: number): string {
  const limit = start + maxLength;
  const nul = buffer.indexOf(0, start);
  const end = nul === -1 || nul > limit ? limit : nul;
  return buffer.toString("utf8", start, end);
}

/** Parses an octal or GNU base-256 non-negative header number, throwing on invalid input. */
function parseTarNumber(buffer: Buffer, start: number, length: number, required = false): number {
  const first = buffer[start]!;
  if ((first & 0x80) !== 0) {
    // High bit set: GNU base-256 big-endian two's complement; bit 6 set marks a negative value.
    if ((first & 0x40) !== 0) throw new Error("invalid tar header: negative number");
    let value = BigInt(first & 0x3f);
    for (let i = 1; i < length; i++) value = (value << 8n) | BigInt(buffer[start + i]!);
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("invalid tar header: number outside safe integer range");
    return Number(value);
  }
  let pos = start;
  const end = start + length;
  while (pos < end && (buffer[pos] === 0x20 || buffer[pos] === 0x00)) pos++;
  let value = 0;
  let digits = 0;
  while (pos < end) {
    const byte = buffer[pos]!;
    if (byte === 0x00 || byte === 0x20) break;
    if (byte < 0x30 || byte > 0x37) throw new Error("invalid tar header: non-octal digit");
    value = value * 8 + (byte - 0x30);
    digits++;
    pos++;
  }
  if (required && digits === 0) throw new Error("invalid tar header: missing checksum");
  return value;
}

/** Verifies the header checksum against both unsigned (POSIX) and signed (legacy) byte sums. */
function verifyChecksum(buffer: Buffer, offset: number): void {
  let stored: number;
  try {
    stored = parseTarNumber(buffer, offset + 148, 8, true);
  } catch {
    // Non-octal or empty checksum bytes are a corrupted header.
    throw new Error("invalid tar header: checksum failure");
  }
  let unsigned = 8 * 0x20;
  let signed = 8 * 0x20;
  for (let i = 0; i < 512; i++) {
    if (i >= 148 && i < 156) continue;
    const byte = buffer[offset + i]!;
    unsigned += byte;
    signed += byte < 0x80 ? byte : byte - 0x100;
  }
  if (stored !== unsigned && stored !== signed)
    throw new Error("invalid tar header: checksum failure");
}

/** Parses POSIX PAX extended header records (`<byte-length> <key>=<value>\n`). */
function parsePax(body: Buffer): PaxFields {
  const fields: PaxFields = {};
  let pos = 0;
  while (pos < body.length) {
    const space = body.indexOf(0x20, pos);
    if (space === -1) break;
    const length = Number(body.toString("ascii", pos, space));
    if (!Number.isInteger(length) || length <= space - pos + 1 || pos + length > body.length) break;
    let end = pos + length;
    if (body[end - 1] === 0x0a) end--;
    const eq = body.indexOf(0x3d, space + 1);
    if (eq !== -1 && eq < end) {
      const key = body.toString("utf8", space + 1, eq);
      if (key === "path") fields.path = body.toString("utf8", eq + 1, end);
      else if (key === "size") {
        const size = Number(body.toString("ascii", eq + 1, end));
        if (Number.isSafeInteger(size) && size >= 0) fields.size = size;
      }
    }
    pos += length;
  }
  return fields;
}

/**
 * Reads an unpacked tar in memory: USTAR `prefix`, PAX `path`/`size` (`x`/`g`/`X`) and GNU `L`
 * long names applied, and an archive with a bad header checksum or truncated entry refused. Hands
 * `onEntry` each non-metadata entry with a zero-copy view of its body, and throws past the entry
 * limit. All headers count, including metadata and ignored entries, but not zero padding at the
 * end of the archive.
 */
function readTar(places: Places, tar: Uint8Array, onEntry: (entry: TarEntry) => void) {
  if (tar[0] === 0x1f && tar[1] === 0x8b) throw new Error("the archive is gzipped twice");
  const buffer = Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength);
  let offset = 0;
  let headers = 0;
  let zeroBlocks = 0;
  let nextPax: PaxFields | undefined;
  let nextLongName: string | undefined;
  const globalPax: PaxFields = {};

  while (offset < buffer.length) {
    if (offset + 512 > buffer.length) {
      throw new Error(
        headers === 0
          ? "invalid tar archive: unrecognized archive format"
          : "invalid tar archive: truncated input",
      );
    }
    if (isZeroBlock(buffer, offset)) {
      offset += 512;
      if (++zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    if (++headers > ENTRY_LIMIT) throw tooMany(places);
    const headerOffset = offset;
    verifyChecksum(buffer, headerOffset);

    const rawName = readTarString(buffer, headerOffset, 100);
    const mode = parseTarNumber(buffer, headerOffset + 100, 8);
    const headerSize = parseTarNumber(buffer, headerOffset + 124, 12);
    const typeByte = buffer[headerOffset + 156]!;
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const isMeta = type === "L" || type === "K" || type === "x" || type === "X" || type === "g";
    const size = isMeta ? headerSize : (nextPax?.size ?? globalPax.size ?? headerSize);
    const dataStart = headerOffset + 512;
    const dataEnd = dataStart + size;
    const padded = size === 0 ? 0 : Math.ceil(size / 512) * 512;
    if (dataStart + padded > buffer.length) throw new Error("invalid tar archive: truncated input");
    const body = buffer.subarray(dataStart, dataEnd);
    offset = dataStart + padded;

    if (type === "L") {
      if (body.length > 0) {
        let end = body.length;
        while (end > 0 && body[end - 1] === 0) end--;
        nextLongName = body.toString("utf8", 0, end);
      }
      continue;
    }
    if (type === "K") continue;
    if (type === "x" || type === "X") {
      nextPax = parsePax(body);
      continue;
    }
    if (type === "g") {
      const parsed = parsePax(body);
      if (parsed.size !== undefined) globalPax.size = parsed.size;
      continue;
    }

    // Only POSIX USTAR (`ustar\0`) stores a path prefix at offset 345; GNU tar uses those bytes for timestamps.
    const prefix =
      buffer.toString("ascii", headerOffset + 257, headerOffset + 263) === "ustar\0"
        ? readTarString(buffer, headerOffset + 345, 155)
        : "";
    const ustarName = prefix ? (rawName ? `${prefix}/${rawName}` : prefix) : rawName;
    const path = nextPax?.path ?? nextLongName ?? ustarName;
    nextPax = undefined;
    nextLongName = undefined;

    onEntry({ path, type, size, mode, body });
  }

  if (headers === 0) throw new Error("invalid tar archive: unrecognized archive format");
}

/** Entry types that hold a file's bytes, as `skills` extracts them (`0`/NUL regular, `7` contiguous). */
const isFileType = (type: string) => type === "0" || type === "7";

/**
 * The names and sizes of the regular files in an unpacked tar, without reading their bodies.
 * Throws past the entry limit.
 */
export function tarFileSizes(places: Places, tar: Uint8Array): { name: string; size: number }[] {
  const files: { name: string; size: number }[] = [];
  readTar(places, tar, (entry) => {
    if (isFileType(entry.type)) files.push({ name: entry.path, size: entry.size });
  });
  return files;
}

interface TarFile {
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
    if (entry.type === "1" || entry.type === "2")
      throw new Error(`archive entry ${name} is a link`);
    if (!isFileType(entry.type)) return;
    const path = safeRelativePath(name);
    if (!path) throw new Error(`archive entry ${name} would be written outside the package`);
    if (files.has(path)) throw new Error(`duplicate archive entry ${path}`);
    files.set(path, { bytes: entry.body, execute: entry.mode & 0o111 });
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
