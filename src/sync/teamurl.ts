// Which URLs and git repositories a team manifest may name: those on another machine, after the
// rewrites git's config applies.
import { isIPv4 } from "node:net";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { git } from "fleethosts/exec";
import { gitUrl, NO_GIT_REDIRECTS } from "../io/index.ts";

/** A URL git fetches over the network: http, https, git or ssh, or ssh's `[user@]host:path`. */
const remoteTransport = (url: string) =>
  /^(?:https?|git|ssh|git\+ssh|ssh\+git):\/\/(?:[^@/?#\\]*@)?[a-z0-9[]/i.test(url) ||
  // A one-letter host would be a Windows drive (C:/repo), which is a path, and `<helper>::` runs
  // a remote helper such as ext::, which runs a command.
  /^(?:[a-z0-9_][\w.-]*@)?[a-z0-9][\w.-]+:(?!\/\/|:)/i.test(url);

/**
 * The host a git URL names: `scheme://[user@]host[:port]/…` or ssh's `[user@]host:path`. The
 * authority ends at the first `/`, `?`, `#` or `\`, as curl and the WHATWG URL parser end it, and
 * the user info at its last `@`. Undefined when parsers could read another host: an `@` after the
 * authority's end and before the path, or a `;` or `\` in the user info.
 */
function gitHost(url: string): string | undefined {
  const upToPath = url.match(/^[a-z][a-z0-9+.-]*:\/\/([^/]*)/i)?.[1];
  if (upToPath !== undefined) {
    const authority = upToPath.replace(/[?#\\].*$/s, "");
    if (upToPath.slice(authority.length).includes("@")) return undefined;
    const at = authority.lastIndexOf("@");
    if (/[;\\]/.test(authority.slice(0, Math.max(at, 0)))) return undefined;
    return authority.slice(at + 1).match(/^(\[[^\]]*\]|[^:]*)/)?.[1];
  }
  return url.match(/^(?:[^@/:]+@)?(\[[^\]/]*\]|[^/:]+):/)?.[1];
}

/** A host as a URL parser reads it: lowercase, IP addresses in one spelling (127.1 is 127.0.0.1). */
function canonicalHost(host: string): string | undefined {
  try {
    return new URL(`http://${host}/`).hostname.replace(/\.+$/, "");
  } catch {
    // A host the URL parser refuses has no canonical form.
    return undefined;
  }
}

/** The 8 groups of an IPv6 address as `URL` writes it (no dotted quad), or undefined. */
function ipv6Groups(ip: string): Groups | undefined {
  const [head = "", tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(zeros, 0)).fill("0"), ...right].map((group) =>
    Number.parseInt(group, 16),
  );
  return isGroups(groups) ? groups : undefined;
}

type Groups = [number, number, number, number, number, number, number, number];

const isGroups = (groups: number[]): groups is Groups =>
  groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff);

/** 0.0.0.0/8, 127.0.0.0/8 and the link-local 169.254.0.0/16 reach this machine or its link. */
function localIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 0 || a === 127 || (a === 169 && b === 254);
}

/** This machine's names and addresses, as `canonicalHost` writes them. */
function ownHosts(): Set<string> {
  const name = hostname().toLowerCase();
  const short = name.replace(/\..*$/, "");
  const own = new Set([name, short, `${short}.local`]);
  for (const addresses of Object.values(networkInterfaces()))
    for (const { address, family } of addresses ?? []) {
      const host = canonicalHost(family === "IPv6" ? `[${address.replace(/%.*$/, "")}]` : address);
      if (host) own.add(host);
    }
  return own;
}

/**
 * Whether a git URL's host is this machine: localhost and *.localhost, a loopback, unspecified
 * or link-local address in any spelling, or one of the machine's own names and addresses. Private
 * ranges (10/8, 192.168/16, fc00::/7) are other machines: a team's own git server lives there.
 */
function isLocalHost(url: string): boolean {
  const raw = gitHost(url);
  return localHost(raw === undefined ? undefined : canonicalHost(raw));
}

/** Whether `host`, as `canonicalHost` writes it, is this machine (see `isLocalHost`). */
function localHost(host: string | undefined): boolean {
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (ownHosts().has(host)) return true;
  if (isIPv4(host)) return localIPv4(host);
  if (!host.startsWith("[")) return false;
  const groups = ipv6Groups(host.slice(1, -1));
  if (!groups) return true;
  // fe80::/10 is link-local.
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if (groups.slice(0, 5).some(Boolean)) return false;
  // ::, ::1 and the IPv4-compatible ::/96; ::ffff:0:0/96 maps an IPv4 address.
  if (groups[5] === 0) return true;
  if (groups[5] !== 0xffff) return false;
  const [hi, lo] = [groups[6], groups[7]];
  return localIPv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
}

/** A URL rewrite from git config: `url.<to>.insteadOf <from>`. */
export interface UrlRewrite {
  from: string;
  to: string;
  push: boolean;
}

/**
 * The `url.<base>.insteadOf` and `pushInsteadOf` rules git reads in `cwd`: from the system,
 * global and repository config, and from the environment (GIT_CONFIG_COUNT, GIT_CONFIG_PARAMETERS).
 */
export async function urlRewrites(cwd = tmpdir(), signal?: AbortSignal): Promise<UrlRewrite[]> {
  const run = await git(
    ["config", "--includes", "-z", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"],
    { cwd, allowFail: true, signal },
  );
  if (run.code !== 0) return [];
  return run.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf("\n");
      const key = entry.slice(0, newline);
      const dot = key.lastIndexOf(".");
      return {
        to: key.slice("url.".length, dot),
        from: entry.slice(newline + 1),
        push: key.slice(dot + 1).toLowerCase() === "pushinsteadof",
      };
    });
}

/**
 * `url` as git rewrites it with `rules` to fetch, or to push: the longest matching prefix wins, and
 * a push URL that no `pushInsteadOf` matches is rewritten as a fetch URL, as in git.
 */
export function rewriteUrl(url: string, rules: readonly UrlRewrite[], push = false): string {
  const longest = (pushRules: boolean) => {
    let best: UrlRewrite | undefined;
    for (const rule of rules)
      if (
        rule.push === pushRules &&
        url.startsWith(rule.from) &&
        rule.from.length > (best?.from.length ?? -1)
      )
        best = rule;
    return best;
  };
  const best = (push ? longest(true) : undefined) ?? longest(false);
  return best ? best.to + url.slice(best.from.length) : url;
}

/**
 * Whether a git source names a repository on another machine: an http, https, git or ssh URL,
 * `[user@]host:path`, or a GitHub or GitLab shorthand, after the user's `insteadOf` and
 * `pushInsteadOf` rules rewrite it. Not a path, a file: URL or a transport such as ext::, which
 * reach this machine's files or run a command, under any alias.
 */
export function isRemoteGit(spec: string, rules: readonly UrlRewrite[] = []): boolean {
  const url = gitUrl(spec);
  return [rewriteUrl(url, rules), rewriteUrl(url, rules, true)].every(otherMachine);
}

/** A URL git fetches over the network from another machine. */
const otherMachine = (url: string) => remoteTransport(url) && !isLocalHost(url);

/**
 * Why a team manifest may not name the repository `spec`, or undefined when it names one on
 * another machine. Git is asked in `cwd` which URL it fetches, so every rewrite it would apply
 * counts, wherever it is configured; `pushInsteadOf` rules count too.
 */
export async function teamGitProblem(
  spec: string,
  cwd = tmpdir(),
  signal?: AbortSignal,
): Promise<string | undefined> {
  const url = gitUrl(spec);
  const asked = url.startsWith("-")
    ? undefined
    : await git(["ls-remote", "--get-url", "--", url], { cwd, allowFail: true, signal });
  const fetched = asked?.code === 0 ? asked.stdout.trim() : undefined;
  const pushed = rewriteUrl(url, await urlRewrites(cwd, signal), true);
  const to = [fetched, pushed].find((rewritten) => rewritten !== url);
  const rewrite = to ? `, which your git config rewrites to ${to}` : "";
  const urls = [url, fetched, pushed];
  const known = urls.filter((each) => each !== undefined);
  if (known.length < urls.length || known.some((each) => !remoteTransport(each)))
    return `a team manifest names only remote repositories (http, https, git, ssh or owner/repo), not ${spec}${rewrite}`;
  if (known.some((each) => isLocalHost(each)))
    return `a team manifest names only repositories on another machine, not ${spec}${rewrite}, which is this machine`;
  if (fetched && /^https?:\/\//i.test(fetched)) {
    const targets = new Set([fetched, `${fetched.replace(/\/$/, "")}/`]);
    for (const target of targets) {
      const config = ["config", "--type=bool", "--get-urlmatch", "http.followRedirects", target];
      const redirects = await git([...NO_GIT_REDIRECTS, ...config], {
        cwd,
        allowFail: true,
        signal,
      });
      if (redirects.code !== 0 || redirects.stdout.trim() !== "false")
        return `cannot fetch team repository ${spec}${rewrite} with Git redirects disabled; check URL-specific http.followRedirects settings`;
    }
  }
  return undefined;
}

/**
 * Why a team manifest's source may not fetch `url`, or undefined when it may: an http or https
 * URL on another machine, by the rule `isLocalHost` applies to git. This holds for an index or an
 * npm registry a team manifest names, for every download either sends the program to, and
 * for each redirect on the way.
 */
export function teamUrlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    parsed = new URL("invalid:");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return `a team manifest fetches only http or https URLs, not ${url}`;
  // The host as fetch reads it, which a backslash or `user@` in the URL cannot disguise.
  if (localHost(canonicalHost(parsed.hostname)))
    return `a team manifest fetches only from another machine, not ${url}, which is this machine`;
  return undefined;
}
