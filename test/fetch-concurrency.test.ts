import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cloneKey } from "skillrc/io";
import { describe, expect, it } from "vite-plus/test";
import { scratch } from "./places.ts";

const io = import.meta.resolve("skillrc/io");
const sync = import.meta.resolve("skillrc/sync");

function fixture() {
  const root = scratch();
  const manifest = join(root, "manifest.json");
  const state = join(root, "state");
  const cache = join(state, "manifests");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const vendor = join(root, "vendor");
  git(root, "init", "-q", "-b", "main", "--", vendor);
  mkdirSync(join(vendor, "skills", "tool"), { recursive: true });
  writeFileSync(
    join(vendor, "skills", "tool", "SKILL.md"),
    "---\nname: tool\ndescription: A tool\n---\n",
  );
  git(vendor, "add", "skills");
  const commit = () => {
    git(
      vendor,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "update",
    );
    return git(vendor, "rev-parse", "HEAD");
  };
  const head = commit();
  writeFileSync(manifest, "{}\n");
  const entry = join(root, "sync.mjs");
  writeFileSync(
    entry,
    `
    import { fetchClone } from ${JSON.stringify(io)};
    import { sync } from ${JSON.stringify(sync)};
    const [mode, url] = process.argv.slice(2);
    const places = ${JSON.stringify({ program: "coretest", state, config: join(root, "config") })};
    const file = ${JSON.stringify(manifest)};
    const sources = mode === "working" ? [{
      kind: "clone", id: "vendor", git: url, path: ${JSON.stringify(join(root, "working"))}, update: "auto", origin: file,
      adopt: false, followLinks: false,
    }] : [];
    const plan = { root: { file, agents: [], sources, forks: JSON.parse(process.env.FORKS ?? "{}"), hooks: [] }, sources, warnings: [] };
    const report = await sync(places, {
      async load() {
        if (mode === "cache") await fetchClone(places, url, undefined, ${JSON.stringify(cache)});
        return { plan, name: file };
      },
      targets: async () => [], formerTargets: () => [], kinds: {}, command: "coretest", version: "0.0.0",
    });
    if (!report.ok) throw new Error(JSON.stringify(report));
  `,
  );
  const run = (mode: string, url: string, extraEnv: NodeJS.ProcessEnv = {}, preload?: string) => {
    const args = [process.execPath, ...(preload ? ["--import", preload] : []), entry, mode, url];
    const command = args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    const child = spawnSync("script", ["-q", "-e", "-c", `${command} </dev/null`, "/dev/null"], {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        ...extraEnv,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 12_000,
    });
    expect(child.error).toBeUndefined();
    return child;
  };
  return { root, state, cache, vendor, git, run, commit, head };
}

function expectStopped(pid: number) {
  expect(pid).toBeGreaterThan(1);
  const status = spawnSync("ps", ["-A", "-o", "pid=", "-o", "stat="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(status.error).toBeUndefined();
  expect(status.status, status.stderr).toBe(0);
  const processes = status.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/));
  expect(processes.some(([id]) => Number(id) === process.pid)).toBe(true);
  const helper = processes.find(([id]) => Number(id) === pid);
  if (helper) expect(helper[1]).toMatch(/^Z/);
}

function failProcessListing(root: string, commands: string[]) {
  const preload = join(root, "fail-ps.mjs");
  writeFileSync(
    preload,
    `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { spawnSync } = childProcess;
childProcess.spawnSync = (command, ...args) => ${JSON.stringify(commands)}.includes(command)
  ? { error: Object.assign(new Error("spawnSync " + command + " ENOENT"), { code: "ENOENT" }), status: null, stdout: null }
  : spawnSync(command, ...args);
syncBuiltinESMExports();
`,
  );
  return preload;
}

describe.skipIf(process.platform !== "linux")("foreground Git", () => {
  it("keeps the controlling terminal for a working clone and its updates", () => {
    const test = fixture();
    const transport = join(test.root, "ssh");
    writeFileSync(
      transport,
      `#!/bin/sh\n(: </dev/tty) || exit 1\nexec git-upload-pack '${test.vendor}'\n`,
      { mode: 0o755 },
    );
    const update = (expected: string) => {
      const child = test.run("working", "ssh://git@example.test/repo", {
        GIT_SSH_COMMAND: transport,
        GIT_SSH_VARIANT: "simple",
      });
      expect(child.status, child.stdout + child.stderr).toBe(0);
      expect(test.git(join(test.root, "working"), "rev-parse", "HEAD")).toBe(expected);
    };
    update(test.head);
    update(test.commit());
  });

  it("lets one fork's repository at a time ask for a password", () => {
    const test = fixture();
    const transport = join(test.root, "ssh");
    const log = join(test.root, "asked");
    const asking = join(test.root, "asking");
    writeFileSync(
      transport,
      `#!/bin/sh
(: </dev/tty) || exit 1
mkdir '${asking}' && echo alone >> '${log}' || echo together >> '${log}'
sleep 0.2
git-upload-pack '${test.vendor}'
rmdir '${asking}'
`,
      { mode: 0o755 },
    );
    test.git(test.vendor, "config", "uploadpack.allowAnySHA1InWant", "true");
    test.commit();
    const forks = Object.fromEntries(
      ["one", "two", "three"].map((name) => [
        name,
        {
          from: `ssh://git@example.test/${name}`,
          path: "skills/tool",
          base: test.head,
          upstream: "git",
        },
      ]),
    );
    const child = test.run("forks", "", {
      FORKS: JSON.stringify(forks),
      GIT_SSH_COMMAND: transport,
      GIT_SSH_VARIANT: "simple",
    });
    expect(child.status, child.stdout + child.stderr).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("alone\n".repeat(6));
    const saved = JSON.parse(readFileSync(join(test.state, "state.json"), "utf8"));
    expect(Object.keys(saved.forks)).toEqual(Object.keys(forks));
  });

  it("stops a working-clone fetch helper before unlocking even without ps", () => {
    const test = fixture();
    const transport = join(test.root, "ssh");
    const pidFile = join(test.root, "helper.pid");
    const url = "ssh://git@example.test/repo";
    writeFileSync(
      transport,
      `#!/bin/sh
if [ "$CORETEST_STALL_SSH" = 1 ]; then
  (: </dev/tty) || exit 1
  sh -c 'trap "" HUP; echo "$$" > "$1"; exec sleep 20' sh '${pidFile}' </dev/null >/dev/null 2>&1 &
  wait
else
  exec git-upload-pack '${test.vendor}'
fi
`,
      { mode: 0o755 },
    );
    const env = { GIT_SSH_COMMAND: transport, GIT_SSH_VARIANT: "simple" };
    const seeded = test.run("working", url, env);
    expect(seeded.status, seeded.stdout + seeded.stderr).toBe(0);
    const working = join(test.root, "working");
    const updated = test.commit();

    const preload = failProcessListing(test.root, ["/bin/ps", "ps", "/usr/bin/ps"]);
    const stopped = test.run(
      "working",
      url,
      { ...env, CORETEST_STALL_SSH: "1", CORETEST_SYNC_TIMEOUT_MS: "2000" },
      preload,
    );
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      expect(stopped.status, stopped.stdout + stopped.stderr).toBe(1);
      expect(stopped.stdout).toContain("while fetching vendor");
      expect(existsSync(join(test.state, "sync.lock"))).toBe(false);
      expectStopped(pid);
      expect(test.git(working, "rev-parse", "HEAD")).toBe(test.head);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    const recovered = test.run("working", url, env);
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(test.git(working, "rev-parse", "HEAD")).toBe(updated);
  });

  it("uses ps on PATH to stop a foreground Git helper before unlocking the manifest cache", () => {
    const test = fixture();
    const seeded = test.run("cache", test.vendor);
    expect(seeded.status, seeded.stdout + seeded.stderr).toBe(0);
    const pidFile = join(test.root, "helper.pid");
    const execPath = test.git(test.root, "--exec-path");
    writeFileSync(
      join(test.root, "git"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = fetch ]; then
    (: </dev/tty) || exit 1
    touch shallow.lock
    sh -c 'trap "" HUP; echo "$$" > "$1"; exec sleep 20' sh '${pidFile}' &
    wait
    exit 1
  fi
done
exec '${join(execPath, "git")}' "$@"
`,
      { mode: 0o755 },
    );
    const preload = failProcessListing(test.root, ["/bin/ps"]);
    const stopped = test.run(
      "cache",
      test.vendor,
      {
        PATH: [test.root, process.env.PATH ?? ""].join(delimiter),
        CORETEST_SYNC_TIMEOUT_MS: "2000",
      },
      preload,
    );
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      expect(stopped.status, stopped.stdout + stopped.stderr).toBe(1);
      expect(stopped.stdout).toContain("while loading the manifest");
      expect(existsSync(join(test.state, "sync.lock"))).toBe(false);
      expect(existsSync(join(test.cache, `${cloneKey(test.vendor)}.git`, "shallow.lock"))).toBe(
        false,
      );
      expectStopped(pid);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    const recovered = test.run("cache", test.vendor);
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
  });
});
