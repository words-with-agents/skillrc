// Package archives: the limits on entries and size, and what is refused before a body is read.
import * as io from "skillrc/io";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { readTgz, tarFileSizes } from "../src/io/tar.ts";
import { places } from "./places.ts";

/** A tar header written by hand, so a test can build an unsafe archive too. */
function tarHeader(
  name: string,
  size: number,
  type = "0",
  linkpath = "",
  mode = "0000644",
): Buffer {
  const header = Buffer.alloc(512);
  const put = (value: string, offset: number, length: number) =>
    header.write(value.slice(0, length), offset, length, "utf8");
  put(name, 0, 100);
  put(mode + "\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124, 12);
  put("00000000000\0", 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put(linkpath, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return header;
}

describe("tar archives", () => {
  const end = Buffer.alloc(1024);
  const file = (name: string, body: string | Buffer) => {
    const bytes = Buffer.from(body);
    return [tarHeader(name, bytes.length), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)];
  };

  it("keeps top-level folders, binary files and execute bits in tar and tgz", () => {
    const bytes = Buffer.from([0, 255]);
    const tar = Buffer.concat([
      ...file("a/SKILL.md", "hello"),
      tarHeader("b/run", 2, "0", "", "0004755"),
      bytes,
      Buffer.alloc(510),
      end,
    ]);
    expect(io).toHaveProperty("readTarFiles");
    for (const archive of [tar, gzipSync(tar)]) {
      const files = io.readTarFiles(places(), archive);
      expect([...files.keys()]).toEqual(["a/SKILL.md", "b/run"]);
      expect(files.get("b/run")).toEqual({ bytes, execute: 0o111 });
      expect(files.get("a/SKILL.md")?.execute).toBe(0);
    }
    expect(() => io.readTarFiles(places(), Buffer.alloc(100 * 1024 * 1024 + 1))).toThrow(/100 MB/);
  });

  it("refuses duplicate paths after normalization", () => {
    const tar = Buffer.concat([...file("a/run", "first"), ...file("./a//run", "last"), end]);
    expect(() => readTgz(places(), gzipSync(tar))).toThrow(/duplicate/);
  });

  it("counts entries node-tar ignores toward the entry limit", () => {
    // An unknown type, which node-tar ignores instead of handing to onReadEntry.
    const tar = Buffer.concat([
      ...Array.from({ length: 50_001 }, (_, i) => tarHeader(`p/x${i}`, 0, "Z")),
      end,
    ]);
    expect(tar.length).toBeLessThan(100 * 1024 * 1024);
    expect(() => tarFileSizes(places(), tar)).toThrow(/more than 50000 entries/);
    expect(() => readTgz(places(), gzipSync(tar))).toThrow(/more than 50000 entries/);
  });

  it("refuses more than 50,000 files", () => {
    const tar = Buffer.concat([
      ...Array.from({ length: 50_001 }, (_, i) => tarHeader(`p/f${i}`, 0)),
      end,
    ]);
    expect(() => readTgz(places(), gzipSync(tar))).toThrow(/more than 50000 entries/);
  });

  it.each(["L", "x"])("counts %s metadata even with an empty body", (type) => {
    const payload = Buffer.from(type === "L" ? "p/long\0" : "15 path=p/long\n");
    const meta = Buffer.concat([
      tarHeader("meta", payload.length, type),
      payload,
      Buffer.alloc(512 - payload.length),
    ]);
    const empty = tarHeader("meta", 0, type);
    const headers = Array.from({ length: 49_999 }, (_, index) => (index % 2 ? empty : meta));
    const last = tarHeader("p/a.md", 0);
    expect(tarFileSizes(places(), Buffer.concat([...headers, last, end]))).toEqual([
      { name: "p/long", size: 0 },
    ]);
    const tar = Buffer.concat([...headers, empty, last, end]);
    expect(() => tarFileSizes(places(), tar)).toThrow(/more than 50000 entries/);
    expect(() => readTgz(places(), gzipSync(tar))).toThrow(/more than 50000 entries/);
  });

  it("refuses a tar gzipped twice and a header with a bad checksum", () => {
    const tar = Buffer.concat([...file("p/a.md", "a"), end]);
    expect(() => readTgz(places(), gzipSync(gzipSync(tar)))).toThrow(/gzipped twice/);
    const bad = Buffer.from(tar);
    bad[0] = "q".charCodeAt(0);
    expect(() => readTgz(places(), gzipSync(bad))).toThrow(/checksum/);
    expect(() => tarFileSizes(places(), bad)).toThrow(/checksum/);
  });

  it("refuses a link or a path out of the package before reading its body", () => {
    const link = Buffer.concat([tarHeader("p/l", 0, "2", "/etc/passwd"), end]);
    expect(() => readTgz(places(), gzipSync(link))).toThrow(/archive entry p\/l is a link/);
    const out = Buffer.concat([...file("../x.md", "x"), end]);
    expect(() => readTgz(places(), gzipSync(out))).toThrow(/would be written outside the package/);
  });

  it("reads files of every size, and only names and sizes for the index check", () => {
    const big = Buffer.alloc(200_000, "b");
    const tar = Buffer.concat([
      ...file("p/empty.md", ""),
      ...file("p/SKILL.md", "hello"),
      ...file("p/big.bin", big),
      tarHeader("p/dir/", 0, "5"),
      end,
    ]);
    const files = readTgz(places(), gzipSync(tar));
    expect([...files.keys()]).toEqual(["p/empty.md", "p/SKILL.md", "p/big.bin"]);
    expect(Buffer.from(files.get("p/empty.md")!).toString()).toBe("");
    expect(Buffer.from(files.get("p/SKILL.md")!).toString()).toBe("hello");
    expect(Buffer.from(files.get("p/big.bin")!).equals(big)).toBe(true);
    expect(tarFileSizes(places(), tar)).toEqual([
      { name: "p/empty.md", size: 0 },
      { name: "p/SKILL.md", size: 5 },
      { name: "p/big.bin", size: 200_000 },
    ]);
  });
});
