import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { create } from "tar";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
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

/** Answers each path in `answers`, any other with a 404, and records what was asked for. */
function answering(answers: Record<string, () => Response>) {
  const asked: { path: string; token: string | null; redirect?: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = (input as string).slice(base.length);
    const token = new Headers(init?.headers).get("authorization");
    asked.push({ path, token, redirect: init?.redirect });
    return answers[path]?.() ?? new Response("not found", { status: 404 });
  };
  return { asked, fetch, paths: () => asked.map(({ path }) => path) };
}
const base = "https://registry.example";
const dist = { tarball: `${base}/t.tgz`, integrity: "i", shasum: "s" };
const packument = (latest = "2.0.0") =>
  Response.json({ "dist-tags": { latest }, versions: { "1.0.0": { dist }, [latest]: { dist } } });

it.each([
  ["pkg", "/pkg/latest", "2.0.0"],
  ["pkg@next-1", "/pkg/next-1", "3.0.0-rc.1"],
  ["pkg@1.0.0+build", "/pkg/1.0.0%2Bbuild", "1.0.0+build"],
  ["@acme/pkg@1.0.0", "/@acme%2fpkg/1.0.0", "1.0.0"],
])("finds %s with one request for one version", async (spec, path, version) => {
  vi.stubEnv("NPM_TOKEN", "secret");
  onTestFinished(() => void vi.unstubAllEnvs());
  const name = spec.replace(/(?<=.)@.*/, "");
  const server = answering({
    [path]: () => Response.json({ name, version, dist: { ...dist, signatures: [] } }),
  });
  expect(await resolveNpm(spec, base, "cache", server)).toMatchObject({ name, version, dist });
  await resolveNpm(spec, base, "cache", { fetch: server.fetch, sendToken: false });
  expect(server.asked).toEqual([
    { path, token: "Bearer secret", redirect: "manual" },
    { path, token: null, redirect: "manual" },
  ]);
});

it.each<[string, () => Response]>([
  ["404", () => new Response("no", { status: 404 })],
  ["405", () => new Response(null, { status: 405 })],
  ["406", () => new Response(null, { status: 406 })],
  ["400", () => new Response("no", { status: 400 })],
  ["401", () => new Response("no", { status: 401 })],
  ["403", () => new Response("no", { status: 403 })],
  [
    "a redirect to another registry",
    () => new Response(null, { status: 302, headers: { location: "https://registry.npmjs.org/" } }),
  ],
  ["a web page", () => new Response("<html>")],
  [
    "a JSON syntax error from another realm",
    () => {
      const response = new Response();
      vi.spyOn(response, "json").mockRejectedValue(runInNewContext("new SyntaxError()"));
      return response;
    },
  ],
  ["null", () => Response.json(null)],
  ["no version", () => Response.json({ name: "pkg", dist })],
  ["no tarball", () => Response.json({ name: "pkg", version: "9.0.0", dist: {} })],
  [
    "a tarball path",
    () => Response.json({ name: "pkg", version: "9.0.0", dist: { tarball: "/t.tgz" } }),
  ],
  ["another package", () => Response.json({ name: "other", version: "9.0.0", dist })],
])("asks for the packument after %s", async (_what, answer) => {
  const server = answering({ "/pkg/latest": answer, "/pkg": packument });
  expect(await resolveNpm("pkg", base, "cache", server)).toMatchObject({ version: "2.0.0", dist });
  expect(server.paths()).toEqual(["/pkg/latest", "/pkg"]);
});

it("refuses a version other than the exact one asked for", async () => {
  const server = answering({
    "/pkg/1.5.0": () => Response.json({ name: "pkg", version: "2.0.0", dist }),
    "/pkg": () =>
      Response.json({ "dist-tags": { "1.5.0": "2.0.0" }, versions: { "2.0.0": { dist } } }),
  });
  await expect(resolveNpm("pkg@1.5.0", base, "cache", server)).rejects.toThrow(
    'npm pkg: no version or tag "1.5.0"',
  );
});

it.each(["^2", "~1.0", "1", "1.x", "x", "vx", "vx.x", "v1", "*", "a/b", ".."])(
  "leaves %s, which can be a range or a path, to the packument",
  async (want) => {
    const server = answering({ "/pkg": packument });
    await expect(resolveNpm(`pkg@${want}`, base, "cache", server)).rejects.toThrow(
      `npm pkg: no version or tag "${want}"`,
    );
    expect(server.paths()).toEqual(["/pkg"]);
  },
);

it.each([429, 500, 503])("asks once when the registry answers %i", async (status) => {
  const server = answering({
    "/pkg/latest": () => new Response("no", { status }),
    "/pkg": packument,
  });
  await expect(resolveNpm("pkg", base, "cache", server)).rejects.toThrow(
    `npm pkg: registry answered ${status}`,
  );
  expect(server.paths()).toEqual(["/pkg/latest"]);
});

it.each([401, 403])("reports a %i that covers the whole package", async (status) => {
  const refuse = () => new Response("no", { status });
  const server = answering({ "/pkg/latest": refuse, "/pkg": refuse });
  await expect(resolveNpm("pkg", base, "cache", server)).rejects.toThrow(
    `npm pkg: registry answered ${status}`,
  );
  expect(server.paths()).toEqual(["/pkg/latest", "/pkg"]);
});

it("asks once when the connection drops, before or during the answer", async () => {
  const drop = () => {
    throw new TypeError("fetch failed");
  };
  const cut = () => new Response(new ReadableStream({ pull: drop }));
  for (const answer of [drop, cut]) {
    const server = answering({ "/pkg/latest": answer, "/pkg": packument });
    await expect(resolveNpm("pkg", base, "cache", server)).rejects.toThrow("fetch failed");
    expect(server.paths()).toEqual(["/pkg/latest"]);
  }
});

it.each([
  ["one version", { "/pkg/latest": () => Response.json({ name: "pkg", version: "../x", dist }) }],
  ["the packument", { "/pkg": () => packument("../x") }],
])("refuses an invalid version from %s", async (_what, answers) => {
  await expect(resolveNpm("pkg", base, "cache", answering(answers))).rejects.toThrow(
    "npm pkg: the registry gave an invalid version",
  );
});

it("gets the verification hash from the packument when the manifest omits it", async () => {
  const root = mkdtempSync(join(tmpdir(), "skillrc-npm-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const server = registry(root, base, "verified");
  const pkg = await fetchNpm(places(), "pkg", base, join(root, "cache"), {
    fetch: async (input, init) =>
      input === `${base}/pkg/latest`
        ? Response.json({ name: "pkg", version: "1.0.0", dist: { tarball: `${base}/package.tgz` } })
        : server.fetch(input, init),
  });
  expect(server.requests).toHaveLength(1);
  expect(readFileSync(join(pkg.dir, "value.txt"), "utf8")).toBe("verified");
});
