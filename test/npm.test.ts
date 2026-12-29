import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "tar";
import { expect, it, onTestFinished } from "vite-plus/test";
import { fetchNpm, resolveNpm } from "../src/io/npm.ts";
import { places } from "./places.ts";

function registry(root: string, base: string, value: string, rejectedStatus?: number) {
  const tarball = join(root, "package.tgz");
  mkdirSync(join(root, "package"), { recursive: true });
  writeFileSync(join(root, "package", "value.txt"), value);
  create({ cwd: root, file: tarball, gzip: true, sync: true }, ["package"]);
  const bytes = new Uint8Array(readFileSync(tarball));
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (input === `${base}/package.tgz`) return new Response(bytes);
    if (input !== `${base}/pkg`) return new Response(null, { status: 404 });
    const accept = new Headers(init?.headers).get("accept") ?? "";
    requests.push(accept);
    if (rejectedStatus !== undefined && accept !== "application/json")
      return new Response("no packument", { status: rejectedStatus });
    return Response.json({
      "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": { dist: { tarball: `${base}/package.tgz`, integrity } } },
    });
  };
  return { requests, fetch };
}

it("isolates npm caches by registry path and ignores unscoped entries", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleetrc-npm-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const unscoped = join(cache, "pkg@1.0.0");
  mkdirSync(unscoped, { recursive: true });
  writeFileSync(join(unscoped, "value.txt"), "unscoped");

  const base = "https://registry.example";
  const firstRegistry = registry(root, base, "first");
  const first = await fetchNpm(places(), "pkg@1.0.0", base, cache, firstRegistry);
  const other = `${base}/other`;
  await expect
    .soft(fetchNpm(places(), "pkg@1.0.0", other, cache, firstRegistry))
    .rejects.toThrow("answered 404");
  expect.soft(readFileSync(join(first.dir, "value.txt"), "utf8")).toBe("first");

  const secondRegistry = registry(root, other, "second");
  const second = await fetchNpm(places(), "pkg@latest", other, cache, secondRegistry);
  expect(readFileSync(join(second.dir, "value.txt"), "utf8")).toBe("second");
  expect(readFileSync(join(first.dir, "value.txt"), "utf8")).toBe("first");
  const warm = await fetchNpm(places(), "pkg@1.0.0", `${other}/`, cache, {
    fetch: async () => {
      throw new Error("a warm pin should not fetch");
    },
  });
  expect(warm).toEqual(second);
});

it.each([406, 404])("retries a packument HTTP %i with plain JSON", async (status) => {
  const root = mkdtempSync(join(tmpdir(), "fleetrc-npm-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const base = "https://registry.example";
  const server = registry(root, base, "package", status);
  const pkg = await fetchNpm(places(), "pkg", base, join(root, "cache"), server);
  expect(server.requests).toEqual([
    expect.stringContaining("application/vnd.npm.install-v1+json"),
    "application/json",
  ]);
  expect(readFileSync(join(pkg.dir, "value.txt"), "utf8")).toBe("package");
});

it("handles concurrent fetchNpm calls for the same package version without ENOTEMPTY or stray temp dirs", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleetrc-npm-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const base = "https://registry.example";
  const server = registry(root, base, "concurrent");
  const release = Promise.withResolvers<void>();
  let downloads = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await server.fetch(input, init);
    if (input === `${base}/package.tgz`) {
      if (++downloads === 2) release.resolve();
      await release.promise;
    }
    return response;
  };
  const [first, second] = await Promise.all([
    fetchNpm(places(), "pkg@1.0.0", base, cache, { fetch }),
    fetchNpm(places(), "pkg@1.0.0", base, cache, { fetch }),
  ]);
  expect(first).toEqual(second);
  expect(readFileSync(join(first.dir, "value.txt"), "utf8")).toBe("concurrent");
  const registryDir = join(cache, createHash("sha256").update(base).digest("hex"));
  expect(readdirSync(registryDir)).toEqual(["pkg@1.0.0"]);
});

it("keeps only what a download needs of the registry's dist entry", async () => {
  const fetch = async () =>
    Response.json({
      "dist-tags": { latest: "1.0.0" },
      versions: {
        "1.0.0": {
          dist: { tarball: "t", integrity: "i", shasum: "s", signatures: [{ sig: "x" }] },
        },
      },
    });
  const release = await resolveNpm("pkg", "https://registry.example", "cache", { fetch });
  expect(release.dist).toEqual({ tarball: "t", integrity: "i", shasum: "s" });
});
