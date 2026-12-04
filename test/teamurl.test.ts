// Which repositories and URLs a team manifest may name: remote ones, after the user's git
// rewrites, never this machine under another spelling (R7-15, CX16, CX18, R8-5).
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { isRemoteGit, rewriteUrl, teamGitProblem, teamUrlProblem } from "../src/sync/teamurl.ts";
import { scratch } from "./places.ts";

describe("remote repositories and URLs", () => {
  it("R7-15. each spelling of a repository is remote or not, after the user's rewrites", () => {
    const remote = [
      "owner/repo",
      "github:owner/repo",
      "gitlab:group/sub/repo",
      "https://git.example.com/team/repo.git",
      "http://gitea.local:3000/team/repo.git",
      "git://git.example.com/repo.git",
      "ssh://git@git.example.com:2222/repo.git",
      "git+ssh://git.example.com/repo.git",
      "git@github.com:owner/repo.git",
      "gitea:team/repo.git",
    ];
    const local = [
      "/srv/git/repo.git",
      "./repo.git",
      "../repo.git",
      "repo.git",
      "C:/git/repo.git",
      "C:\\git\\repo.git",
      "file:///srv/git/repo.git",
      "ext::git %G",
      "ext::sh -c touch% /tmp/pwned",
      "fd::3",
      "persistent-https::https://x/y.git",
    ];
    for (const spec of remote) expect(isRemoteGit(spec), spec).toBe(true);
    for (const spec of local) expect(isRemoteGit(spec), spec).toBe(false);
    const rules = [
      { from: "https://mirror.example/", to: "/srv/mirror/", push: false },
      { from: "https://push.example/", to: "file:///srv/push/", push: true },
      { from: "gh:", to: "https://github.com/", push: false },
      { from: "https://mirror.example/remote/", to: "https://git.example.com/", push: false },
    ];
    expect(isRemoteGit("https://mirror.example/team.git", rules)).toBe(false);
    // The longest prefix wins, as in git.
    expect(isRemoteGit("https://mirror.example/remote/team.git", rules)).toBe(true);
    expect(isRemoteGit("https://push.example/team.git", rules)).toBe(false);
    expect(isRemoteGit("gh:owner/repo", rules)).toBe(true);
    expect(rewriteUrl("gh:owner/repo", rules)).toBe("https://github.com/owner/repo");
  });

  it("CX16. each loopback or local spelling of a host is local", () => {
    const local = [
      "git://localhost/repo.git",
      "http://LOCALHOST./repo.git",
      "https://git.localhost/repo.git",
      "ssh://127.0.0.1/repo.git",
      "ssh://git@127.0.0.2:22/repo.git",
      "https://127.1/repo.git",
      "https://2130706433/repo.git",
      "https://0x7f000001/repo.git",
      "ssh://[::1]/repo.git",
      "ssh://[0:0:0:0:0:0:0:1]/repo.git",
      "https://[::ffff:127.0.0.1]/repo.git",
      "git://0.0.0.0/repo.git",
      "git://[::]/repo.git",
      "http://169.254.169.254/repo.git",
      "http://[fe80::1]/repo.git",
      "LOCALHOST:/repo.git",
      "git@localhost:repo.git",
      "git@127.0.0.1:repo.git",
      `${hostname()}:repo.git`,
      `https://${hostname()}/repo.git`,
    ];
    const remote = [
      "https://github.com/owner/repo.git",
      "ssh://git@10.213.47.9/repo.git",
      "https://192.168.213.47/team/repo.git",
      "git@git.example.com:owner/repo.git",
      "https://localhost.example.com/repo.git",
    ];
    for (const spec of local) expect(isRemoteGit(spec), spec).toBe(false);
    for (const spec of remote) expect(isRemoteGit(spec), spec).toBe(true);
  });

  it("CX18. each URL a team manifest may fetch is on another machine, over http or https", () => {
    const local = [
      "http://127.0.0.1:8080",
      "http://localhost/",
      "https://LOCALHOST./skills",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:4873",
      "http://[::ffff:7f00:1]/",
      "http://0x7f000001/",
      "http://2130706433/",
      "http://0.0.0.0:3000",
      "http://[fe80::1]/",
      // A URL parser reads the backslash as a slash, so the host is 127.0.0.1.
      "http://127.0.0.1\\@skills.example.com/",
      `http://${hostname()}:8080/`,
    ];
    const refused = ["file:///etc/skills", "ftp://skills.example.com/", "data:,{}", "not a url"];
    const remote = [
      "https://skills.example.com",
      "http://user@skills.example.com:8080/",
      "http://10.0.0.5:4873",
      "https://192.168.1.20/",
      "https://registry.npmjs.org",
    ];
    for (const url of local) expect(teamUrlProblem(url), url).toMatch(/this machine/);
    for (const url of refused) expect(teamUrlProblem(url), url).toMatch(/http or https/);
    for (const url of remote) expect(teamUrlProblem(url), url).toBeUndefined();
  });
});

describe("team git hosts, with HOME and git config in a temporary folder", () => {
  // HOME, the XDG folders and git's global config point into a temporary folder for this block.
  const root = scratch();
  const saved = { ...process.env };
  beforeAll(() => {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(root, "gitconfig"), "");
    Object.assign(process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      npm_config_userconfig: join(root, "npmrc"),
    });
  });
  afterAll(() => {
    process.env = saved;
  });

  function write(file: string, value: unknown) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
    return path;
  }

  describe("team git URLs that git reads with another host", () => {
    // `gitHost` takes everything before the last `@` up to the first `/` as user info, but curl ends
    // the host at `?` or `#`: git asks 127.0.0.1 for `/?@github.com/x/info/refs`, and the rule calls
    // it github.com. (Checked by hand: `git ls-remote http://127.0.0.1:<port>?@github.com/x` reaches a
    // server on 127.0.0.1.)
    for (const url of [
      "http://127.0.0.1:9418?@github.com/x.git",
      "http://127.0.0.1#@github.com/x.git",
      "https://127.0.0.1/?@github.com/x.git",
      "http://127.0.0.1;@github.com/x.git",
      "http://127.0.0.1\\@github.com/x.git",
      "http://user\\@127.0.0.1\\@github.com/x.git",
      "git://localhost?x@github.com/x.git",
    ])
      it(`R8-5. refuses ${url}, which reaches this machine`, async () => {
        expect.soft(isRemoteGit(url)).toBe(false);
        expect.soft(await teamGitProblem(url)).toMatch(/this machine|remote repositories/);
      });
  });

  it("R8-5. still takes user info and a query on a host elsewhere", async () => {
    for (const url of [
      "https://user:token@github.com/x.git",
      "https://github.com/x.git?ref=main",
      "ssh://git@github.com/x.git",
    ])
      expect.soft(isRemoteGit(url), url).toBe(true);
  });

  it("gives the rewrite rules git reads through the library's sync entry", async () => {
    const { urlRewrites, rewriteUrl: rewrite } = await import("skillrc/sync");
    write("gitconfig", '[url "https://git.example.com/"]\n\tinsteadOf = work:\n');
    try {
      const rules = await urlRewrites(root);
      expect(rules).toEqual([{ to: "https://git.example.com/", from: "work:", push: false }]);
      expect(rewrite("work:team/repo.git", rules)).toBe("https://git.example.com/team/repo.git");
    } finally {
      write("gitconfig", "");
    }
  });

  it("uses the transport's config for the team Git redirect check", async () => {
    const url = "https://example.com/team.git";
    const redirects = `[http "${url}"]\n\tfollowRedirects = true\n`;
    const alternate = write("alternate.gitconfig", redirects);
    const previous = process.env.GIT_CONFIG;
    process.env.GIT_CONFIG = alternate;
    try {
      expect(await teamGitProblem(url, root)).toBeUndefined();
      write("gitconfig", redirects);
      write("alternate.gitconfig", "");
      expect(await teamGitProblem(url, root)).toMatch(/with Git redirects disabled/);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG;
      else process.env.GIT_CONFIG = previous;
      write("gitconfig", "");
    }
  });
});
