// What `fetchClone` downloads when its caller reads only the skills of a repository. Requests and
// files are counted, never timed. HOME and git's config are temporary ones.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cloneKey, fetchClone, type Places, withGitTree } from "skillrc/io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

let root: string;
let cache: string;
let places: Places;
let gitConfig: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const CONFIG = `[user]
	name = toolkit test
	email = test@example.com
[init]
	defaultBranch = main
[commit]
	gpgsign = false
[core]
	autocrlf = false
[protocol "file"]
	allow = always
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "git-skills-")));
  cache = join(root, "cache");
  gitConfig = join(root, "gitconfig");
  writeFileSync(gitConfig, CONFIG);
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
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const FILES = {
  "README.md": "readme\n",
  "docs/guide.md": "guide\n",
  "skills/a/SKILL.md": "a\n",
  "skills/a/scripts/run.sh": "run\n",
  "skills/b/SKILL.md": "b\n",
  "src/five.ts": "five\n",
  "src/four.ts": "four\n",
  "src/one.ts": "one\n",
  "src/six.ts": "six\n",
  "src/three.ts": "three\n",
  "src/two.ts": "two\n",
};
type Files = Record<string, string>;

/** A bare repository whose server sends part of a commit when asked to, and what pushes to it. */
function upstream(files: Files = FILES, filters = true) {
  const bare = join(root, "remote.git");
  const work = join(root, "work");
  git(root, "init", "--quiet", "--bare", bare);
  git(bare, "config", "uploadpack.allowFilter", String(filters));
  git(root, "init", "--quiet", work);
  git(work, "remote", "add", "origin", bare);
  const commit = (changes: Files, ...push: string[]) => {
    for (const [file, text] of Object.entries(changes)) write(join(work, file), text);
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "--allow-empty", "-m", "change");
    git(work, "push", "--quiet", ...push, "origin", "HEAD:main");
    return git(work, "rev-parse", "HEAD");
  };
  return { url: bare, work, commit, first: commit(files) };
}

/** Runs `run` and returns how many times git asked a remote for something meanwhile. */
async function requests(run: () => Promise<unknown>) {
  const trace = join(root, "trace");
  write(trace, "");
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  try {
    await run();
  } finally {
    vi.stubEnv("GIT_TRACE2_EVENT", undefined);
  }
  return readFileSync(trace, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line): { event: string; argv?: string[] } => JSON.parse(line))
    .filter(({ event, argv }) => event === "start" && argv?.includes("fetch")).length;
}

const fetchSkills = (url: string, options: Parameters<typeof fetchClone>[4] = {}, ref?: string) =>
  fetchClone(places, url, ref, cache, { skillsOnly: true, ...options });

const filesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(dir.length + 1)
        .replaceAll("\\", "/"),
    )
    .sort();

/** The files of `commit` whose content the cache does not hold. */
function missing(url: string, commit: string, ref?: string) {
  const repo = join(cache, `${cloneKey(url, ref)}.git`);
  const gone = git(repo, "rev-list", "--objects", "--missing=print", `${commit}^{tree}`)
    .split("\n")
    .filter((line) => line.startsWith("?"))
    .map((line) => line.slice(1));
  return git(repo, "ls-tree", "-r", commit)
    .split("\n")
    .filter((line) => gone.includes(line.split(/\s/)[2]!))
    .map((line) => line.split("\t")[1]);
}

const SKILLS = ["skills/a/SKILL.md", "skills/a/scripts/run.sh", "skills/b/SKILL.md"];
const OUTSIDE = Object.keys(FILES).filter((file) => !SKILLS.includes(file));

describe("a clone of a repository's skills", () => {
  it("downloads and writes only their files, asking for them together", async () => {
    const { url, commit, first } = upstream();
    expect(
      await requests(async () => {
        const clone = await fetchSkills(url);
        expect(clone).toMatchObject({ commit: first, skillsOnly: true });
        expect(filesIn(clone.dir)).toEqual(SKILLS);
      }),
    ).toBe(2);
    expect(missing(url, first)).toEqual(OUTSIDE);

    expect(await requests(() => fetchSkills(url))).toBe(1);

    const outside = commit({ "src/one.ts": "changed\n" });
    expect(await requests(() => fetchSkills(url))).toBe(1);
    expect(missing(url, outside)).toEqual(OUTSIDE);

    commit({ "skills/a/SKILL.md": "changed\n", "packages/c/skill.md": "c\n" });
    expect(await requests(() => fetchSkills(url))).toBe(2);
    const { dir } = await fetchSkills(url, { offline: true });
    expect(filesIn(dir)).toEqual(["packages/c/skill.md", ...SKILLS]);
    expect(readFileSync(join(dir, "skills/a/SKILL.md"), "utf8")).toBe("changed\n");
  });

  it("brings the other files to a caller that wants them, at the same commit", async () => {
    const { url, first } = upstream();
    await fetchSkills(url);
    await requests(async () => {
      const all = await fetchSkills(url, { skillsOnly: false });
      expect(all).toMatchObject({ commit: first });
      expect(all.skillsOnly).toBeUndefined();
      expect(all.previous).toBeUndefined();
      expect(filesIn(all.dir)).toEqual(Object.keys(FILES));
    });
    expect(missing(url, first)).toEqual([]);
    expect(filesIn((await fetchSkills(url)).dir)).toEqual(Object.keys(FILES));
  });

  it("reads a pinned commit without asking again, and completes it when asked to", async () => {
    const { url, commit, first } = upstream();
    commit({ "docs/guide.md": "later\n" });
    git(url, "config", "uploadpack.allowReachableSHA1InWant", "true");
    for (const ref of [first, first.slice(0, 10)]) {
      await fetchSkills(url, {}, ref);
      expect(missing(url, first, ref)).toEqual(OUTSIDE);
      expect(await requests(() => fetchSkills(url, {}, ref))).toBe(0);
      const all = await fetchSkills(url, { skillsOnly: false }, ref);
      expect(all.commit).toBe(first);
      expect(readFileSync(join(all.dir, "docs/guide.md"), "utf8")).toBe("guide\n");
    }
    expect(
      await requests(async () => {
        await expect(fetchSkills(url, {}, "0".repeat(40))).rejects.toThrow("not our ref");
      }),
    ).toBe(1);
  });

  it("follows a tag and a branch that was pushed over", async () => {
    const { url, work, commit, first } = upstream();
    git(work, "push", "--quiet", "origin", `${first}:refs/tags/v1`);
    commit({ "skills/a/SKILL.md": "second\n" });
    const read = async (ref?: string) =>
      readFileSync(join((await fetchSkills(url, {}, ref)).dir, "skills/a/SKILL.md"), "utf8");
    expect(await read("v1")).toBe("a\n");
    expect(await read()).toBe("second\n");
    git(work, "reset", "--quiet", "--hard", first);
    commit({ "skills/a/SKILL.md": "forced\n" }, "--force");
    expect(await read()).toBe("forced\n");
  });

  // Windows needs a permission to make links.
  it.skipIf(process.platform === "win32")(
    "keeps every folder and link, and takes every file when a skill holds a link",
    async () => {
      const { url, work, commit } = upstream();
      mkdirSync(join(work, "linked"));
      symlinkSync("../skills/a", join(work, "linked/a"));
      commit({});
      const some = await fetchSkills(url);
      expect(some.skillsOnly).toBe(true);
      expect(readFileSync(join(some.dir, "linked/a/SKILL.md"), "utf8")).toBe("a\n");
      expect(readdirSync(some.dir).sort()).toEqual(["docs", "linked", "skills", "src"]);
      expect(readdirSync(join(some.dir, "docs"))).toEqual([]);

      symlinkSync("../../docs/guide.md", join(work, "skills/b/guide.md"));
      const head = commit({});
      const all = await fetchSkills(url);
      expect(all.skillsOnly).toBeUndefined();
      expect(readFileSync(join(all.dir, "skills/b/guide.md"), "utf8")).toBe("guide\n");
      expect(missing(url, head)).toEqual([]);
    },
  );

  it("asks once for each update of a repository that is mostly skills", async () => {
    const { "src/one.ts": one, "README.md": readme } = FILES;
    const skills = Object.fromEntries(SKILLS.map((file) => [file, `${file}\n`]));
    const files = { "README.md": readme, ...skills, "src/one.ts": one };
    const { url, commit } = upstream(files);
    expect(await requests(() => fetchSkills(url))).toBe(2);
    commit({ "skills/a/SKILL.md": "changed\n" });
    expect(
      await requests(async () => {
        const { dir, skillsOnly } = await fetchSkills(url);
        expect(skillsOnly).toBeUndefined();
        expect(filesIn(dir)).toEqual(Object.keys(files));
        expect(readFileSync(join(dir, "skills/a/SKILL.md"), "utf8")).toBe("changed\n");
      }),
    ).toBe(1);
  });

  it("takes every file when the repository is a skill", async () => {
    const { url } = upstream({ ...FILES, "SKILL.md": "root\n" });
    const { dir, skillsOnly } = await fetchSkills(url);
    expect(skillsOnly).toBeUndefined();
    expect(filesIn(dir)).toEqual(["README.md", "SKILL.md", ...Object.keys(FILES).slice(1)]);
  });

  it("still names every path a system leaves out, and every submodule", async () => {
    const { url, work, first } = upstream();
    // git on Windows refuses to add a name Windows reserves.
    git(work, "config", "core.protectNTFS", "false");
    git(work, "update-index", "--add", "--cacheinfo", `160000,${first},vendor/lib`);
    const blob = git(work, "rev-parse", "HEAD:README.md");
    for (const path of ["src/aux.txt", "src/ONE.ts"])
      git(work, "update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    git(work, "commit", "--quiet", "-m", "names");
    git(work, "push", "--quiet", "origin", "HEAD:main");
    const { collisions, refused, submodules } = await fetchSkills(url);
    expect(collisions).toEqual([{ path: "src/one.ts", kept: "src/ONE.ts" }]);
    expect(refused).toMatchObject([{ path: "src/aux.txt" }]);
    expect(submodules).toEqual(["vendor/lib"]);
    rmSync(cache, { recursive: true, force: true });
    const all = await fetchSkills(url, { skillsOnly: false });
    expect(all).toMatchObject({ collisions, refused, submodules });
  });

  it("reads what configures discovery and how git writes files", async () => {
    const read = {
      ".claude-plugin/plugin.json": "{}\n",
      ".gitattributes": "*.md eol=crlf\n",
      "skills.sh.json": "{}\n",
      "skills/.gitattributes": "b/*.md eol=lf\n",
    };
    const { url } = upstream({ ...FILES, ...read });
    const { dir } = await fetchSkills(url);
    expect(filesIn(dir)).toEqual([...Object.keys(read), ...SKILLS]);
    expect(readFileSync(join(dir, "skills/a/SKILL.md"), "utf8")).toBe("a\r\n");
    expect(readFileSync(join(dir, "skills/b/SKILL.md"), "utf8")).toBe("b\n");
  });

  it("works offline from the cache, and downloads nothing for a caller it does not serve", async () => {
    const { url, first } = upstream();
    const { dir, repo } = await fetchSkills(url);
    rmSync(dir, { recursive: true });
    expect(
      await requests(async () => {
        expect(filesIn((await fetchSkills(url, { offline: true })).dir)).toEqual(SKILLS);
        expect(filesIn((await fetchSkills(url, { readOnly: true })).dir)).toEqual(SKILLS);
        for (const options of [{ offline: true }, { readOnly: true }])
          await expect(fetchSkills(url, { ...options, skillsOnly: false })).rejects.toThrow(
            "has only its skills in the cache",
          );
        expect(await withGitTree(repo!, first, filesIn, { skillsOnly: true })).toEqual(SKILLS);
      }),
    ).toBe(0);
    await expect(withGitTree(repo!, first, filesIn)).rejects.toThrow();
    expect(missing(url, first)).toEqual(OUTSIDE);
  });

  it("starts over when the cache lost its files", async () => {
    const { url, commit } = upstream();
    const { repo } = await fetchSkills(url);
    rmSync(join(repo!, "objects"), { recursive: true });
    mkdirSync(join(repo!, "objects/pack"), { recursive: true });
    commit({ "skills/a/SKILL.md": "changed\n" });
    const { dir } = await fetchSkills(url);
    expect(filesIn(dir)).toEqual(SKILLS);
    expect(readFileSync(join(dir, "skills/a/SKILL.md"), "utf8")).toBe("changed\n");
  });

  it("resumes filtering after a root skill moves into a folder", async () => {
    const { url, work, commit } = upstream({ ...FILES, "SKILL.md": "root" });
    await fetchSkills(url);
    git(work, "rm", "SKILL.md");
    commit({});
    await fetchSkills(url);
    const next = commit({ "src/one.ts": "changed" });
    await fetchSkills(url);
    expect(missing(url, next)).toEqual(["src/one.ts"]);
  });

  it("rejects read-only access during checkout publication", async () => {
    const { url } = upstream();
    const { dir } = await fetchSkills(url, { skillsOnly: false });
    write(dir + ".999999.pending", "{}");
    await expect(fetchSkills(url, { skillsOnly: false, readOnly: true })).rejects.toThrow(
      "unfinished checkout",
    );
  });

  it("ignores an unrelated remote named after the program", async () => {
    const { url, first } = upstream();
    write(gitConfig, CONFIG + '[remote "toolkit"]\n url = /unrelated\n');
    expect((await fetchSkills(url)).commit).toBe(first);
  });

  it("writes only the skills of a repository it has whole, at the next commit", async () => {
    const { url, commit } = upstream();
    await fetchSkills(url, { skillsOnly: false });
    const next = commit({ "src/one.ts": "changed\n" });
    expect(
      await requests(async () => {
        expect(filesIn((await fetchSkills(url)).dir)).toEqual(SKILLS);
      }),
    ).toBe(1);
    expect(missing(url, next)).toEqual(["src/one.ts"]);
  });
});

describe("a clone of a repository's skills from a server that sends whole commits", () => {
  it("takes what a server without filters sends, in one request", async () => {
    const { url, commit, first } = upstream(FILES, false);
    expect(
      await requests(async () => {
        expect(filesIn((await fetchSkills(url)).dir)).toEqual(SKILLS);
      }),
    ).toBe(1);
    expect(missing(url, first)).toEqual([]);
    commit({ "skills/a/SKILL.md": "changed\n" });
    expect(await requests(() => fetchSkills(url))).toBe(1);
  });

  it.each([
    // git's first protocol serves a file by its id only when told to.
    ["files by their id", 3, () => write(gitConfig, `${CONFIG}[protocol]\n\tversion = 0\n`)],
    [
      "this filter",
      2,
      (url: string) => git(url, "config", "uploadpackfilter.blob:none.allow", "false"),
    ],
  ])("starts over once without a filter when it refuses %s", async (_, cold, refuse) => {
    const { url, commit, first } = upstream();
    refuse(url);
    expect(
      await requests(async () => {
        expect(filesIn((await fetchSkills(url)).dir)).toEqual(SKILLS);
      }),
    ).toBe(cold);
    expect(missing(url, first)).toEqual([]);
    // Later runs do not ask again.
    for (const change of ["two\n", "three\n"]) {
      commit({ "skills/a/SKILL.md": change });
      expect(
        await requests(async () => {
          const { dir } = await fetchSkills(url);
          expect(readFileSync(join(dir, "skills/a/SKILL.md"), "utf8")).toBe(change);
        }),
      ).toBe(1);
    }
  });
});

// The transport is a shell script.
describe.skipIf(process.platform === "win32")("a clone of skills over a poor connection", () => {
  const url = "ssh://git:hunter2@example.test/remote";
  const callsFile = () => join(root, "calls");

  /** A remote reached through a script that does `action` in place of the connection FAIL_AT. */
  function remote(action: string) {
    const server = upstream();
    git(server.url, "config", "uploadpack.allowAnySHA1InWant", "true");
    const transport = join(root, "transport");
    writeFileSync(
      transport,
      `#!/bin/sh
echo call >> '${callsFile()}'
if [ "$(wc -l < '${callsFile()}')" -eq "\${FAIL_AT:-0}" ]; then ${action}; fi
exec git-upload-pack '${server.url}'
`,
      { mode: 0o755 },
    );
    vi.stubEnv("GIT_SSH_COMMAND", transport);
    vi.stubEnv("GIT_SSH_VARIANT", "simple");
    const failAt = (call: number) => {
      write(callsFile(), "");
      vi.stubEnv("FAIL_AT", String(call));
    };
    return { ...server, failAt };
  }

  it("keeps the copy it had when the connection drops between the two requests", async () => {
    const { commit, first, failAt } = remote("exit 1");
    failAt(2);
    await expect(fetchSkills(url)).rejects.toThrow("Could not read from remote");
    expect(existsSync(join(cache, `${cloneKey(url)}.git`))).toBe(false);

    failAt(0);
    await fetchSkills(url);
    const second = commit({ "skills/a/SKILL.md": "changed\n" });
    failAt(2);
    await expect(fetchSkills(url)).rejects.toThrow("Could not read from remote");
    const kept = await fetchSkills(url, { offline: true });
    expect(kept.commit).toBe(first);
    expect(readFileSync(join(kept.dir, "skills/a/SKILL.md"), "utf8")).toBe("a\n");
    failAt(0);
    expect(await fetchSkills(url)).toMatchObject({ commit: second, previous: first });
  });

  it("finishes what a run killed between the two requests began", async () => {
    const { failAt } = remote("exec sleep 3");
    failAt(2);
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { fetchClone } from ${JSON.stringify(new URL("../dist/io.mjs", import.meta.url).href)};
await fetchClone(${JSON.stringify(places)}, ${JSON.stringify(url)}, undefined, ${JSON.stringify(cache)}, { skillsOnly: true });`,
      ],
      { stdio: "ignore" },
    );
    const closed = once(child, "close");
    await vi.waitFor(
      () => expect(readFileSync(callsFile(), "utf8").match(/call/g)).toHaveLength(2),
      { timeout: 20_000, interval: 50 },
    );
    child.kill("SIGKILL");
    await closed;
    await expect(fetchSkills(url, { offline: true })).rejects.toThrow("has never been fetched");
    failAt(0);
    expect(filesIn((await fetchSkills(url)).dir)).toEqual(SKILLS);
  });

  it("keeps no password of the URL on disk", async () => {
    remote("exit 1");
    await fetchSkills(url);
    const held = filesIn(cache).filter((file) =>
      readFileSync(join(cache, file)).includes("hunter2"),
    );
    expect(held).toEqual([]);
  });
});

it("asks its caller about the URL before each request", async () => {
  const { url } = upstream();
  const asked = vi.fn(async () => undefined);
  await fetchSkills(url, { check: asked });
  expect(asked).toHaveBeenCalledTimes(2);
});
