import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isNativeError } from "node:util/types";
import { errorMessage } from "./errors.ts";
import { isErrno, isRecord } from "./fs.ts";
import { expireAfter, patientTimeout } from "./patience.ts";
import { envName, type Places } from "fleethosts/places";
import { extractStripped, gunzipCapped, readTgz } from "./tar.ts";

/** `@scope/name@1.2.3` → name and version or dist-tag (default `latest`). */
export function parseNpmSpec(spec: string): { name: string; want: string } {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at < 0
    ? { name: spec, want: "latest" }
    : { name: spec.slice(0, at), want: spec.slice(at + 1) || "latest" };
}

export const registryUrl = (registry: string | undefined) =>
  (
    registry ??
    process.env.npm_config_registry ??
    process.env.NPM_CONFIG_REGISTRY ??
    "https://registry.npmjs.org"
  ).replace(/\/$/, "");

function headers(sendToken: boolean): Record<string, string> {
  const token = process.env.NPM_TOKEN;
  return token && sendToken ? { authorization: `Bearer ${token}` } : {};
}

export const urlOrigin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

/** npm package names: lowercase URL-safe characters, optionally under one `@scope/`. */
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** One path segment that looks like a version: semver and the looser versions old registries hold. */
const VERSION = /^[0-9A-Za-z](?:[0-9A-Za-z.+_-]{0,126}[0-9A-Za-z])?$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

/**
 * A dist-tag that no semver range can be. Some registries answer a range with its newest version,
 * and `resolveNpm` takes no ranges.
 */
const TAG = /^(?!v+\d|v*[vx](?:\.|$))[a-z][\w.-]*$/i;

/** Largest tarball downloaded, and the most it unpacks to. */
const TARBALL_LIMIT = 100 * 1024 * 1024;

async function readCapped(
  response: Response,
  label: string,
  onChunk: (bytes: number, declared: number) => void = () => {},
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > TARBALL_LIMIT)
    throw new Error(`${label}: the tarball is too large (${declared} bytes)`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  onChunk(0, declared);
  for await (const chunk of response.body ?? []) {
    onChunk(chunk.byteLength, declared);
    size += chunk.byteLength;
    if (size > TARBALL_LIMIT) throw new Error(`${label}: the tarball is larger than 100 MB`);
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Statuses whose response has no body, which `new Response` refuses one for. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * How long a download may wait: for the server to answer, for its next bytes, in all, and for all
 * the downloads of one source. A server that stops answering would otherwise hold the sync, and
 * its lock, forever. `<PROGRAM>_FETCH_WAIT_MS` shortens the wait for an answer or the next bytes,
 * for tests.
 */
function fetchLimits(places: Places) {
  const set = Number(process.env[envName(places, "FETCH_WAIT_MS")]);
  const waitMs = set > 0 && set < 30_000 ? set : 30_000;
  return {
    answerMs: waitMs,
    idleMs: waitMs,
    totalMs: 5 * 60_000,
    sourceMs: 15 * 60_000,
    /** Downloads of one source at a time: `skills` starts every file of a skill at once. */
    concurrent: 8,
  };
}

/**
 * What a source's downloads may hold: `createCappedFetch` refuses a download it gives a reason for.
 * The budget reports its own refusals; they do not go into `refused`.
 */
export interface FetchBudget {
  /** Why `url` is not downloaded at all. */
  before(url: string): string | undefined;
  /** Why the body of `url` is refused; `unpacked` is a gzip body, unpacked. */
  after(url: string, body: Uint8Array, unpacked: Buffer | undefined): string | undefined;
  /** Told the size of each piece of a body as it arrives. */
  received?(bytes: number): void;
}

/**
 * Returns a fetch function that reads each body under the tarball limit and checks gzip bodies
 * against the unpack limit before returning a response. Each wrapper has its own source deadline,
 * concurrency limit, and optional budget. Download failures go into `refused`.
 */
export function createCappedFetch(
  places: Places,
  refused: string[],
  budget?: FetchBudget,
  original: typeof fetch = globalThis.fetch,
): typeof fetch {
  const limits = fetchLimits(places);
  const source = AbortSignal.timeout(limits.sourceMs);
  let running = 0;
  const waiting: (() => void)[] = [];
  const slot = async () => {
    if (running < limits.concurrent) running++;
    else await new Promise<void>((done) => waiting.push(done));
  };
  // A finished download hands its slot to the next one waiting.
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const early = budget?.before(url);
    if (early) throw new Error(`${url} ${early}`);
    await slot();
    const stop = new AbortController();
    let why = "";
    let over: string | undefined;
    const after = (ms: number, what: string) =>
      expireAfter(ms, () => {
        why = what;
        stop.abort(new Error(what));
      });
    const callerSignal =
      init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
    const signals = [stop.signal, source, ...(callerSignal ? [callerSignal] : [])];
    const total = after(limits.totalMs, `took more than ${limits.totalMs / 60_000} minutes`);
    let idle = after(limits.answerMs, `did not answer in ${limits.answerMs / 1000} s`);
    let body: Uint8Array<ArrayBuffer> | null = null;
    let response: Response;
    try {
      response = await original(input, { ...init, signal: AbortSignal.any(signals) });
      if (!NO_BODY.has(response.status)) {
        body = await readCapped(response, response.url || url, (bytes) => {
          budget?.received?.(bytes);
          idle();
          idle = after(limits.idleMs, `sent nothing for ${limits.idleMs / 1000} s`);
        });
        const unpacked =
          body[0] === 0x1f && body[1] === 0x8b ? gunzipCapped(places, body) : undefined;
        over = response.ok ? budget?.after(url, body, unpacked) : undefined;
        if (over) throw new Error(`${url} ${over}`);
      }
    } catch (error) {
      if (over) throw error;
      const message = why
        ? why
        : source.aborted
          ? `the source's downloads took more than ${limits.sourceMs / 60_000} minutes`
          : errorMessage(error);
      refused.push(`${url}: ${message}`);
      throw why || source.aborted ? new Error(`${url} ${message}`) : error;
    } finally {
      total();
      idle();
      release();
    }
    const capped = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    Object.defineProperty(capped, "url", { value: response.url });
    return capped;
  };
}

function verificationHash({ integrity, shasum }: { integrity?: unknown; shasum?: unknown }) {
  if (typeof integrity === "string") {
    const [algorithm, expected] = integrity.split(/-(.*)/s);
    if (algorithm && expected && ["sha512", "sha384", "sha256", "sha1"].includes(algorithm))
      return { algorithm, expected, encoding: "base64" } as const;
  }
  if (typeof shasum === "string" && shasum)
    return { algorithm: "sha1", expected: shasum, encoding: "hex" } as const;
  return undefined;
}

function verify(bytes: Uint8Array, dist: NpmDist, label: string) {
  const hash = verificationHash(dist);
  if (!hash) throw new Error(`${label}: the registry gave no integrity hash`);
  const { algorithm, expected, encoding } = hash;
  if (createHash(algorithm).update(bytes).digest(encoding) === expected) return;
  if (encoding === "hex") throw new Error(`${label}: tarball shasum mismatch`);
  throw new Error(`${label}: tarball integrity mismatch (${algorithm})`);
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

/**
 * `fetch`, with each URL it would request checked by `problem` first: the one asked for and every
 * redirect, which it follows itself, as fetch does. A URL with a problem is never requested.
 */
export function guardedFetch(
  problem: (url: string) => string | undefined,
  base: typeof fetch = globalThis.fetch,
): typeof fetch {
  return async (input, init) => {
    let url = input instanceof Request ? input.url : String(input);
    const first = problem(url);
    if (first) throw new Error(first);
    if (init?.redirect === "manual" || init?.redirect === "error") return base(input, init);
    let options: RequestInit =
      input instanceof Request
        ? { method: input.method, headers: input.headers, signal: input.signal, ...init }
        : { ...init };
    for (let hops = 0; ; hops++) {
      const response = await base(url, { ...options, redirect: "manual" });
      const location = response.headers.get("location");
      if (!REDIRECTS.has(response.status) || location === null) return response;
      await response.body?.cancel();
      if (hops === MAX_REDIRECTS) throw new Error(`${url}: more than ${MAX_REDIRECTS} redirects`);
      const to = new URL(location, url).toString();
      const why = problem(to);
      if (why) throw new Error(`${url} redirects to ${to}; ${why}`);
      // As fetch does: a token stays with its origin, and a 303 is followed with a GET.
      const headers = new Headers(options.headers);
      if (urlOrigin(to) !== urlOrigin(url)) headers.delete("authorization");
      options = { ...options, headers };
      if (response.status === 303) options = { ...options, method: "GET", body: undefined };
      url = to;
    }
  };
}

/** A version found for an npm spec, and where the cache keeps it. */
export interface NpmRelease {
  name: string;
  dir: string;
  version: string;
  packageKey: string;
  /** Undefined for a cached exact version, which needs no request. */
  dist?: NpmDist;
}

/** What a download needs of the registry's `dist` entry, which can hold much more. */
interface NpmDist {
  tarball: string;
  integrity?: string;
  shasum?: string;
}

interface NpmRequest {
  sendToken?: boolean;
  /** What fetches the registry's answers and the tarball. */
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

function deadline(ms: number, cancel: AbortSignal | undefined) {
  const timeout = patientTimeout(ms);
  return cancel ? AbortSignal.any([cancel, timeout]) : timeout;
}

/** The package `spec` names, and the folders the cache keeps its versions in. */
function npmPackage(spec: string, registry: string | undefined, cacheRoot: string) {
  const { name, want } = parseNpmSpec(spec);
  if (!PACKAGE_NAME.test(name)) throw new Error(`npm "${name}" is not a package name`);
  const base = registryUrl(registry);
  const registryKey = createHash("sha256").update(base).digest("hex");
  const registryCache = join(cacheRoot, registryKey);
  const packageKey = `${registryKey}/${name}`;
  const folder = (version: string) => {
    const dir = join(registryCache, `${name.replace("/", "+")}@${version}`);
    const inside = relative(registryCache, dir);
    if (!inside || inside.startsWith("..") || /[/\\]/.test(inside))
      throw new Error(`npm ${name}@${version}: the cache folder would be outside the cache`);
    return dir;
  };
  return { name, want, base, packageKey, folder };
}

/**
 * The exact version `spec` names, when the cache holds it. A published version never changes, so
 * one already downloaded from this registry needs no request.
 */
export function cachedNpm(
  spec: string,
  registry: string | undefined,
  cacheRoot: string,
): NpmRelease | undefined {
  const { name, want, packageKey, folder } = npmPackage(spec, registry, cacheRoot);
  if (!EXACT_VERSION.test(want) || !VERSION.test(want)) return undefined;
  const dir = folder(want);
  return existsSync(dir) ? { name, dir, version: want, packageKey } : undefined;
}

/**
 * What `<package>/<version or tag>` answered, or undefined when only the packument can tell:
 * GitHub Packages, Azure Artifacts and JSR do not serve this path.
 */
async function readManifest(response: Response, name: string, want: string) {
  const { status } = response;
  // The packument would keep the caller waiting on a server in trouble. A 401 or 403 can be about
  // this path alone, from a proxy that allows only the ones npm requests.
  if (status === 429 || status >= 500) throw new Error(`npm ${name}: registry answered ${status}`);
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const manifest: unknown = await response.json().catch((error: unknown) => {
    // A web page, not a dropped connection.
    if (isNativeError(error) && error.name === "SyntaxError") return undefined;
    throw error;
  });
  if (!isRecord(manifest) || manifest.name !== name || !isRecord(manifest.dist)) return undefined;
  const { version, dist } = manifest;
  if (typeof version !== "string" || (EXACT_VERSION.test(want) && version !== want))
    return undefined;
  // Huawei's mirror gives a path here.
  if (typeof dist.tarball !== "string" || !urlOrigin(dist.tarball)) return undefined;
  if (!verificationHash(dist)) return undefined;
  return { version, dist };
}

/** Finds the version `spec` names, asking the registry unless the cache holds it. Writes nothing. */
export async function resolveNpm(
  spec: string,
  registry: string | undefined,
  cacheRoot: string,
  { sendToken = true, fetch = globalThis.fetch, signal: cancel }: NpmRequest = {},
): Promise<NpmRelease> {
  const cached = cachedNpm(spec, registry, cacheRoot);
  if (cached) return cached;
  const { name, want, base, packageKey, folder } = npmPackage(spec, registry, cacheRoot);
  cancel?.throwIfAborted();
  const signal = deadline(30_000, cancel);
  const request = (path: string, accept: string, redirect?: "manual") =>
    fetch(`${base}/${name.replace("/", "%2f")}${path}`, {
      headers: { accept, ...headers(sendToken) },
      signal,
      redirect,
    });
  const requestPackument = async () => {
    let response = await request(
      "",
      "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8",
    );
    if (response.status === 406 || response.status === 404) {
      await response.body?.cancel();
      response = await request("", "application/json");
    }
    if (!response.ok) throw new Error(`npm ${name}: registry answered ${response.status}`);
    const packument: unknown = await response.json();
    if (!isRecord(packument) || !isRecord(packument.versions))
      throw new Error(`npm ${name}: unexpected registry response`);
    const tags = isRecord(packument["dist-tags"]) ? packument["dist-tags"] : {};
    const tagged = EXACT_VERSION.test(want) ? undefined : tags[want];
    const version = typeof tagged === "string" ? tagged : want;
    const manifest = packument.versions[version];
    return { version, dist: isRecord(manifest) && isRecord(manifest.dist) ? manifest.dist : {} };
  };
  // A packument holds every version, megabytes for some packages, so ask for the one first. Its
  // redirects are not followed: GitLab sends this path to npmjs even for a package it holds, where
  // anyone can publish that name.
  const single =
    EXACT_VERSION.test(want) || TAG.test(want)
      ? await readManifest(
          await request(`/${encodeURIComponent(want)}`, "application/json", "manual"),
          name,
          want,
        )
      : undefined;
  const { version, dist } = single ?? (await requestPackument());
  const { tarball, integrity, shasum } = dist;
  if (typeof tarball !== "string") throw new Error(`npm ${name}: no version or tag "${want}"`);
  if (!VERSION.test(version)) throw new Error(`npm ${name}: the registry gave an invalid version`);
  return {
    name,
    dir: folder(version),
    version,
    packageKey,
    dist: {
      tarball,
      ...(typeof integrity === "string" ? { integrity } : {}),
      ...(typeof shasum === "string" ? { shasum } : {}),
    },
  };
}

/** Downloads the tarball of `release` and verifies it. Writes nothing. */
export async function downloadNpm(
  { name, version }: NpmRelease,
  dist: NpmDist,
  registry: string | undefined,
  { sendToken = true, fetch = globalThis.fetch, signal: cancel }: NpmRequest = {},
  /** Told the size of each piece as it arrives, and what the server said the whole one is. */
  onChunk?: (bytes: number, declared: number) => void,
) {
  cancel?.throwIfAborted();
  const url = dist.tarball;
  // The token is for the registry; a packument can point the tarball at any host.
  const tarballOrigin = urlOrigin(url);
  const sameOrigin =
    tarballOrigin !== undefined && tarballOrigin === urlOrigin(registryUrl(registry));
  const tarball = await fetch(url, {
    headers: headers(sendToken && sameOrigin),
    signal: deadline(60_000, cancel),
  });
  if (!tarball.ok)
    throw new Error(`npm ${name}@${version}: tarball download answered ${tarball.status}`);
  const bytes = await readCapped(tarball, `npm ${name}@${version}`, onChunk);
  cancel?.throwIfAborted();
  verify(bytes, dist, `npm ${name}@${version}`);
  return bytes;
}

/** Unpacks the tarball of `release` into the cache. */
export function unpackNpm(
  places: Places,
  { name, dir, version }: NpmRelease,
  bytes: Uint8Array<ArrayBuffer>,
) {
  let files: Map<string, Uint8Array>;
  try {
    files = readTgz(places, bytes);
  } catch (error) {
    throw new Error(`npm ${name}@${version}: ${errorMessage(error)}`);
  }
  mkdirSync(dirname(dir), { recursive: true });
  const temp = mkdtempSync(`${dir}.${process.pid}.`);
  try {
    extractStripped(files, temp);
    try {
      renameSync(temp, dir);
    } catch (error) {
      if (!(
        (isErrno(error, "EEXIST") || isErrno(error, "ENOTEMPTY") || isErrno(error, "EPERM")) &&
        existsSync(dir)
      ))
        throw error;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Downloads an npm package into `cacheRoot/<registry hash>/<name>@<version>` and returns that folder.
 * `skills` has no npm source type; it discovers skills in the unpacked folder like any local path.
 */
export async function fetchNpm(
  places: Places,
  spec: string,
  registry: string | undefined,
  cacheRoot: string,
  request: NpmRequest = {},
) {
  const release = await resolveNpm(spec, registry, cacheRoot, request);
  const { dir, version, packageKey, dist } = release;
  if (dist && !existsSync(dir))
    unpackNpm(places, release, await downloadNpm(release, dist, registry, request));
  return { dir, version, packageKey };
}
