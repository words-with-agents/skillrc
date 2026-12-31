// What an online dry run downloads when a sync has filled the cache, and that it leaves that cache
// alone. A server on this machine counts requests and bytes; nothing is timed. HOME and git's
// config are temporary ones.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { create } from "tar";
import { cloneKey, type Places } from "skillrc/io";
import { type GitSource, type NpmSource, type Source, sync, type SyncHost } from "skillrc/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

/** Bytes that do not compress, so a download of them shows in the count. */
const BIG = 200_000;
/** More than an exchange that brings no such file takes. */
const SMALL = 20_000;

let root: string;
let places: Places;
let cache: string;
let server: Server;
let base: string;
const sent = { requests: 0, bytes: 0 };
let down = false;
const tarballs = new Map<string, Buffer>();

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function write(file: string, text: string | Buffer) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const skillMd = (name: string, text: string) =>
  `---\nname: ${name}\ndescription: The ${name} skill\n---\n${text}\n`;

/** Answers a CGI response: headers, a blank line, and the body as it is. */
function gitBackend(url: URL, request: Parameters<Parameters<typeof createServer>[1] & {}>[0]) {
  const backend = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: join(root, "remotes"),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  request.pipe(backend.stdin);
  return backend.stdout.toArray().then((chunks) => {
    const answer = Buffer.concat(chunks);
    const end = answer.indexOf("\r\n\r\n");
    const headers = answer
      .subarray(0, end)
      .toString()
      .split("\r\n")
      .map((line) => line.split(": ") as [string, string]);
    return { headers, body: answer.subarray(end + 4) };
  });
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dry-run-cache-")));
  const gitConfig = join(root, "gitconfig");
  writeFileSync(
    gitConfig,
    "[user]\n\tname = toolkit test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n",
  );
  for (const key of Object.keys(process.env))
    if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
  vi.stubEnv("HOME", root);
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  places = Object.freeze({
    program: "toolkit",
    state: join(root, "state"),
    config: join(root, "config"),
  });
  cache = join(places.state, "cache");
  mkdirSync(join(root, "target"));
  down = false;
  tarballs.clear();
  server = createServer(async (request, response) => {
    sent.requests++;
    if (down) return void request.socket.destroy();
    const url = new URL(request.url ?? "/", base);
    let body: Buffer;
    if (url.pathname.startsWith("/npm/")) {
      const version = url.pathname.match(/([\d.]+)\.tgz$/)?.[1];
      body = version ? tarballs.get(version)! : Buffer.from(JSON.stringify(packument()));
    } else {
      const answer = await gitBackend(url, request);
      for (const [name, value] of answer.headers) response.setHeader(name, value);
      body = answer.body;
    }
    sent.bytes += body.length;
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const packument = () => ({
  "dist-tags": { latest: [...tarballs.keys()].at(-1) },
  versions: Object.fromEntries(
    [...tarballs].map(([version, bytes]) => [
      version,
      {
        dist: {
          tarball: `${base}/npm/${version}.tgz`,
          integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
        },
      },
    ]),
  ),
});

function publish(version: string) {
  const dir = join(root, "packed", version);
  write(join(dir, "package/skills/packed/SKILL.md"), skillMd("packed", version));
  write(join(dir, "package/big.bin"), randomBytes(BIG));
  create({ cwd: dir, file: join(dir, "p.tgz"), gzip: true, sync: true }, ["package"]);
  tarballs.set(version, readFileSync(join(dir, "p.tgz")));
}

/** A repository with a large file in a skill and one outside, and what pushes to it. */
function repository() {
  const bare = join(root, "remotes/team.git");
  const work = join(root, "work");
  git(root, "init", "--quiet", "--bare", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(root, "init", "--quiet", work);
  const commit = (text: string) => {
    write(join(work, "skills/note/SKILL.md"), skillMd("note", text));
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", text);
    git(work, "push", "--quiet", bare, "HEAD:main");
  };
  write(join(work, "skills/note/big.bin"), randomBytes(BIG));
  write(join(work, "src/big.bin"), randomBytes(BIG));
  for (const name of ["a", "b", "c", "d"]) write(join(work, `src/${name}.ts`), name);
  commit("one");
  return { commit };
}

const team = (extra: Partial<GitSource> = {}): GitSource => ({
  kind: "git",
  id: "team",
  git: `${base}/team.git`,
  update: "auto",
  origin: "plan",
  ...extra,
});
/** A source that gives files too, so its whole repository is downloaded. */
const whole = () => team({ files: {} });
const pkg = (npm = "pkg", extra: { id?: string; via?: number } = {}): NpmSource => ({
  kind: "npm",
  id: "pkg",
  npm,
  registry: `${base}/npm`,
  sendToken: false,
  update: "auto",
  origin: "plan",
  ...extra,
});

const target = () => join(root, "target");
const host = (sources: Source[]): SyncHost => ({
  load: async () => ({
    plan: {
      root: { file: join(root, "plan"), agents: ["fake"], sources, forks: {}, hooks: [] },
      sources,
      warnings: [],
    },
    name: "plan",
  }),
  targets: async () => [{ dir: target(), agents: ["fake"] }],
  formerTargets: () => [],
  kinds: { fake: { home: target } },
  command: "toolkit",
  version: "1.0.0",
});

/** Syncs `sources`: the report without its times, and what was asked and downloaded for it. */
async function run(sources: Source[], options: Parameters<typeof sync>[2] = {}) {
  sent.requests = 0;
  sent.bytes = 0;
  const { startedAt, finishedAt, ...report } = await sync(places, host(sources), options);
  expect(finishedAt >= startedAt).toBe(true);
  return { report, ...sent };
}
const preview = (sources: Source[]) => run(sources, { dryRun: true });

/** Each path under `dir` with its content and when it last changed. */
function snapshot(dir: string) {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const file = join(dir, name);
      const stat = lstatSync(file, { bigint: true });
      const content = stat.isFile()
        ? createHash("sha256").update(readFileSync(file)).digest("hex")
        : "";
      return `${name} ${stat.mode} ${stat.mtimeNs} ${stat.ctimeNs} ${content}`;
    });
}

const kinds: [string, () => Source][] = [
  ["a repository's skills", team],
  ["a whole repository", whole],
  ["an npm package", pkg],
];

describe.each(kinds)("a dry run of %s", (_, source) => {
  let commit: (text: string) => void;
  beforeEach(() => {
    ({ commit } = repository());
    publish("1.0.0");
  });

  it("downloads nothing the cache holds, and leaves the cache as it was", async () => {
    const full = await run([source()]);
    expect(full.report).toMatchObject({ ok: true });
    expect(full.bytes).toBeGreaterThan(BIG);
    const before = snapshot(places.state);
    for (let i = 0; i < 2; i++) {
      const { report, bytes, requests } = await preview([source()]);
      expect(report).toMatchObject({ ok: true, sources: [{ status: "unchanged" }] });
      expect(bytes).toBeLessThan(SMALL);
      expect(requests).toBeLessThan(full.requests + 1);
    }
    expect(snapshot(places.state)).toEqual(before);
  });

  it("says what a changed upstream brings, and leaves the cache where the last sync put it", async () => {
    await run([source()]);
    commit("two");
    publish("2.0.0");
    const before = snapshot(places.state);
    const { report, bytes } = await preview([source()]);
    expect(report).toMatchObject({ ok: true, sources: [{ status: "updated" }] });
    expect(snapshot(places.state)).toEqual(before);
    // A new version is a new tarball; a new commit brings only the file it changes.
    if (source().kind === "git") expect(bytes).toBeLessThan(SMALL);

    rmSync(cache, { recursive: true });
    const alone = await preview([source()]);
    expect(alone.bytes).toBeGreaterThan(BIG);
    expect(alone.report).toEqual(report);
    expect(existsSync(cache)).toBe(false);
  });

  it("asks for nothing offline", async () => {
    await run([source()]);
    const before = snapshot(places.state);
    commit("two");
    publish("2.0.0");
    const { report, requests } = await run([source()], { dryRun: true, offline: true });
    expect(report).toMatchObject({ ok: true, sources: [{ status: "offline" }] });
    expect(requests).toBe(0);
    expect(snapshot(places.state)).toEqual(before);
  });

  it("reports a server that is down, and leaves the cache as it was", async () => {
    await run([source()]);
    const before = snapshot(places.state);
    down = true;
    const { report } = await preview([source()]);
    expect(report).toMatchObject({ ok: false, sources: [{ status: "error" }] });
    expect(snapshot(places.state)).toEqual(before);
  });
});

describe("a dry run beside a damaged or changing cache", () => {
  let commit: (text: string) => void;
  const repo = () => join(cache, "git", `${cloneKey(`${base}/team.git`)}.git`);
  const packs = () =>
    readdirSync(join(repo(), "objects/pack"))
      .filter((name) => name.endsWith(".pack"))
      .map((name) => join(repo(), "objects/pack", name));
  /** Writes over `file`, which git keeps read-only. */
  const overwrite = (file: string, text: string | Buffer) => {
    rmSync(file, { force: true });
    writeFileSync(file, text);
  };
  beforeEach(() => ({ commit } = repository()));

  const damage: [string, () => void][] = [
    ["no objects", () => rmSync(join(repo(), "objects"), { recursive: true })],
    ["no packs", () => packs().forEach((pack) => rmSync(pack))],
    [
      "cut packs",
      () =>
        packs().forEach((pack) => {
          const bytes = readFileSync(pack);
          overwrite(pack, bytes);
          truncateSync(pack, Math.floor(bytes.length / 2));
        }),
    ],
    [
      "packs with other bytes in them",
      () => packs().forEach((pack) => overwrite(pack, readFileSync(pack).fill(0x5a, 40))),
    ],
    ["no HEAD", () => rmSync(join(repo(), "HEAD"))],
    ["a config git can't read", () => overwrite(join(repo(), "config"), "[core\n")],
    [
      "a config with a remote of its own",
      () => {
        const name = `toolkit-${cloneKey(`${base}/team.git`)}`;
        git(repo(), "config", `remote.${name}.url`, "https://elsewhere.example/");
      },
    ],
    ["a shallow file git can't read", () => overwrite(join(repo(), "shallow"), "none\n")],
    [
      "a file where the repository was",
      () => {
        rmSync(repo(), { recursive: true });
        writeFileSync(repo(), "");
      },
    ],
  ];
  it.each(damage)("downloads everything when the cache has %s", async (_, spoil) => {
    await run([whole()]);
    // A fetch this small leaves loose objects; a repository of any size comes as a pack.
    git(repo(), "repack", "-adq");
    expect(packs()).toHaveLength(1);
    commit("two");
    const kept = join(root, "kept");
    // What a dry run without the cache says.
    renameSync(cache, kept);
    const { report } = await preview([whole()]);
    expect(report).toMatchObject({ ok: true, sources: [{ status: "updated" }] });
    renameSync(kept, cache);
    spoil();
    const before = snapshot(places.state);
    const damaged = await preview([whole()]);
    expect(damaged.report).toEqual(report);
    expect(damaged.bytes).toBeGreaterThan(BIG);
    expect(snapshot(places.state)).toEqual(before);
  });

  it("takes no lock of a git that runs in the cache", async () => {
    await run([whole()]);
    for (const lock of ["shallow.lock", "index.lock", "objects/pack/tmp_pack_x"])
      writeFileSync(join(repo(), lock), "");
    const { report, bytes } = await preview([whole()]);
    expect(report).toMatchObject({ ok: true, sources: [{ status: "unchanged" }] });
    expect(bytes).toBeLessThan(SMALL);
  });

  it("says the same while a sync moves the cache", async () => {
    await run([whole()]);
    for (let i = 0; i < 6; i++) {
      commit(`change ${i}`);
      const [first, real, second] = await Promise.all([
        preview([whole()]),
        run([whole()]),
        preview([whole()]),
      ]);
      expect(real.report).toMatchObject({ ok: true, sources: [{ status: "updated" }] });
      for (const { report } of [first, second]) {
        expect(report.errors).toEqual([]);
        expect(report.sources[0]?.to).toBe(real.report.sources[0]?.to);
      }
    }
  });

  it("says the same while git packs the cache again", async () => {
    await run([whole()]);
    const exec = promisify(execFile);
    let packing = true;
    let packed = 0;
    const pack = (async () => {
      while (packing)
        await exec("git", ["repack", "-adfq"], { cwd: repo() }).then(
          () => packed++,
          // Windows does not let git remove a pack that a copy has open.
          () => {},
        );
    })();
    try {
      for (let i = 0; i < 6; i++) {
        const { report } = await preview([whole()]);
        expect(report).toMatchObject({ ok: true, sources: [{ status: "unchanged" }] });
      }
    } finally {
      packing = false;
      await pack;
    }
    expect(packed).toBeGreaterThan(1);
  });
});

describe("a dry run of an npm package", () => {
  beforeEach(() => publish("1.0.0"));

  it("asks for nothing when the cache holds the exact version", async () => {
    await run([pkg("pkg@1.0.0")]);
    const { report, requests } = await preview([pkg("pkg@1.0.0")]);
    expect(report).toMatchObject({ ok: true, sources: [{ status: "unchanged" }] });
    expect(requests).toBe(0);
  });

  it("downloads a version whose folder is a file, and reports a name that is no package's", async () => {
    await run([pkg("pkg@1.0.0")]);
    const [registry = ""] = readdirSync(join(cache, "npm"));
    const folder = join(cache, "npm", registry, "pkg@1.0.0");
    rmSync(folder, { recursive: true });
    writeFileSync(folder, "");
    const { report, bytes } = await preview([pkg("pkg@1.0.0"), pkg("p?g@1.0.0", { id: "bad" })]);
    expect(report.sources).toMatchObject([
      { status: "unchanged" },
      { status: "error", error: 'npm "p?g" is not a package name' },
    ]);
    expect(bytes).toBeGreaterThan(BIG);
    expect(statSync(folder).isFile()).toBe(true);
  });
});

it("refuses a team's URLs even when the cache holds what they name", async () => {
  repository();
  publish("1.0.0");
  await run([team(), pkg("pkg@1.0.0")]);
  const { report, requests } = await preview([team({ via: 0 }), pkg("pkg@1.0.0", { via: 0 })]);
  expect(report.sources).toMatchObject([
    { status: "error", error: expect.stringContaining("which is this machine") },
    { status: "error", error: expect.stringContaining("which is this machine") },
  ]);
  expect(requests).toBe(0);
});
