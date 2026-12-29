// The sync lock: who holds it, when it is stale, and that a takeover admits one holder. These came
// from fleetrc's end-to-end rounds (R7-2, R7-2b, R7-3, CX4) and call the lock directly.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { create, type LockHolder, LockHeldError, lockText, takeLock } from "../src/io/lock.ts";
import { processStartedAt, whereabouts } from "../src/io/process.ts";
import { withSyncLock } from "../src/sync/sync.ts";
import { placePaths } from "fleethosts/places";
import { places, scratch } from "./places.ts";

const isWindows = process.platform === "win32";
const read = (path: string) => readFileSync(path, "utf8");

describe("the lock's process-start identity", () => {
  it.skipIf(process.platform !== "linux")(
    "R7-2. a clock set forward during a sync (NTP at boot) does not let a second sync break the running one's lock",
    async () => {
      // A running sync: a live process. It recorded its start by its clock before NTP stepped the
      // clock an hour forward; Linux now places its start through a boot time an hour later.
      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
      try {
        await new Promise((done) => setTimeout(done, 200));
        const started = processStartedAt(holder.pid!);
        expect(started).toBeDefined();
        const dir = join(scratch(), "state");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "sync.lock");
        writeFileSync(
          file,
          JSON.stringify({
            pid: holder.pid,
            started: started! - 3_600_000,
            at: Date.now(),
            host: hostname(),
          }),
        );
        const mine = JSON.stringify({ pid: process.pid, started: Date.now(), at: Date.now() });
        expect(() => takeLock(places(), file, mine)).toThrow(LockHeldError);
      } finally {
        holder.kill();
      }
    },
  );

  it.skipIf(isWindows)(
    "R7-2b. a lock taken before the clock jumped more than two hours forward still guards its running sync",
    async () => {
      // A Raspberry Pi without a clock boots at its last saved time; the timer catches up at once, and
      // NTP sets the clock days ahead mid-sync. `at` is then "more than two hours old".
      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
      try {
        await new Promise((done) => setTimeout(done, 200));
        const started = processStartedAt(holder.pid!) ?? Date.now();
        const dir = join(scratch(), "state");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "sync.lock");
        writeFileSync(
          file,
          JSON.stringify({
            pid: holder.pid,
            started,
            at: Date.now() - 3 * 86_400_000,
            host: hostname(),
          }),
        );
        const mine = JSON.stringify({ pid: process.pid, started: Date.now(), at: Date.now() });
        expect(() => takeLock(places(), file, mine)).toThrow(LockHeldError);
      } finally {
        holder.kill();
      }
    },
  );
});

describe("R7-3. a sync lock taken on another machine or in another container", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const lockFile = () => {
    dir = mkdtempSync(join(tmpdir(), "fleetrc-lock-"));
    return join(dir, "sync.lock");
  };
  const mine = () => JSON.stringify({ pid: process.pid, at: Date.now() });
  // A pid that runs nothing here: what another machine's sync looks like from this one.
  const elsewherePid = 2 ** 22 - 3;

  it("is held while its pid runs nothing here, and the error names the machine", () => {
    const file = lockFile();
    const here = whereabouts();
    writeFileSync(
      file,
      JSON.stringify({
        pid: elsewherePid,
        started: Date.now(),
        at: Date.now(),
        host: "laptop",
        boot: "b",
        uptime: 1,
      }),
    );
    expect(here.host).not.toBe("laptop");
    expect(() => takeLock(places(), file, mine())).toThrow(`(pid ${elsewherePid} on laptop)`);
  });

  it.runIf(process.platform === "linux")(
    "is held when the same host name runs it in another pid namespace (a container)",
    () => {
      const file = lockFile();
      const here = whereabouts();
      writeFileSync(
        file,
        JSON.stringify({
          pid: elsewherePid,
          started: Date.now(),
          at: Date.now(),
          ...here,
          ns: "pid:[1]",
        }),
      );
      expect(() => takeLock(places(), file, mine())).toThrow(LockHeldError);
    },
  );

  it("is broken once it is more than two hours old", () => {
    const file = lockFile();
    writeFileSync(
      file,
      JSON.stringify({
        pid: elsewherePid,
        started: Date.now() - 3 * 3_600_000,
        at: Date.now() - 3 * 3_600_000,
        host: "laptop",
        boot: "b",
        uptime: 1,
      }),
    );
    expect(takeLock(places(), file, mine())).toContain("on laptop took it more than two hours ago");
  });

  it("is broken when its holder names no host or start, as lockText always writes both", () => {
    const file = lockFile();
    writeFileSync(file, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    expect(takeLock(places(), file, mine())).toContain("it names no running sync");
  });

  it.runIf(process.platform === "linux")(
    "on this machine, a lock from before a restart is broken",
    () => {
      const file = lockFile();
      const here = whereabouts();
      writeFileSync(
        file,
        JSON.stringify({
          pid: process.ppid,
          started: 0,
          at: Date.now(),
          ...here,
          boot: "an-earlier-boot",
        }),
      );
      expect(takeLock(places(), file, mine())).toContain("the machine restarted");
    },
  );
});

describe("CX4. stale lock takeover admits one sync", () => {
  /** Lock texts for fake syncs; pid 1 left the stale lock and is gone. */
  const holder = (pid: number) =>
    JSON.stringify({ pid, started: 1, at: Date.now(), host: hostname() });
  const staleBecause = (lock: LockHolder) => (lock.pid === 1 ? "its sync is gone" : undefined);
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Sync 2 breaks the stale lock. Sync 3 runs at step `first` of sync 2's takeover, and sync 5 at
   * step `second`; sync 4 runs at step `inner` of sync 3's attempt. Returns the syncs that believe
   * they hold the lock.
   */
  function race(first: number, second: number, inner: number) {
    dir = mkdtempSync(join(tmpdir(), "fleetrc-lock-"));
    const file = join(dir, "sync.lock");
    writeFileSync(file, holder(1));
    const holders: number[] = [];
    const attempt = (pid: number, step?: () => void) => {
      try {
        takeLock(places(), file, holder(pid), { staleBecause, step });
        holders.push(pid);
      } catch (error) {
        if (!(error instanceof LockHeldError)) throw error;
      }
    };
    let steps = 0;
    attempt(2, () => {
      const at = steps++;
      if (at === first) {
        let own = 0;
        attempt(3, () => {
          if (own++ === inner) attempt(4);
        });
      }
      if (at === second) attempt(5);
    });
    return { holders, file };
  }

  it("CX4. whatever runs between the steps of a takeover, exactly one sync holds the lock", () => {
    for (let first = 0; first < 8; first++)
      for (let second = first; second < 8; second++)
        for (let inner = 0; inner < 8; inner++) {
          const { holders, file } = race(first, second, inner);
          const when = `sync 3 at step ${first} (sync 4 at its step ${inner}), sync 5 at step ${second}`;
          expect(holders, when).toHaveLength(1);
          expect(existsSync(file) && JSON.parse(read(file)).pid, when).toBe(holders[0]);
          rmSync(dir, { recursive: true, force: true });
        }
  });
});

describe("a claim file written without hard links", () => {
  it("waits out an empty claim for 2 s, as without hard links its holder may still be writing it", async () => {
    // What create() does without hard links: an exclusive open, then the write.
    const dir = join(scratch(), "locks");
    mkdirSync(dir);
    const file = join(dir, "hook-attempt.claim");
    const mine = lockText("hook");
    expect(create(file, mine, false)).toBe(true);
    expect(read(file)).toBe(mine);
    expect(create(file, "another", false)).toBe(false);
    // Between that open and write, a contender finds the file empty.
    writeFileSync(file, "");
    expect(() => takeLock(places(), file, mine, { link: false })).toThrow(LockHeldError);
    const old = new Date(Date.now() - 5000);

    utimesSync(file, old, old);
    takeLock(places(), file, mine, { link: false });
    expect(read(file)).toBe(mine);
  });
});

describe("waiting for a running sync", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([0, 100, 501])("limits the wait to %i ms and leaves the holder alone", async (ms) => {
    vi.stubEnv("FLEETRC_LOCK_WAIT_MS", String(ms));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "performance"] });
    const target = { ...places(), state: scratch() };
    const file = placePaths(target).lock();
    const owner = lockText();
    writeFileSync(file, owner);
    const start = Date.now();
    const waiting = expect(withSyncLock(target, "merge", async () => {})).rejects.toThrow(
      "try again when it finishes",
    );
    await vi.runAllTimersAsync();
    await waiting;
    expect(Date.now() - start).toBe(ms);
    expect(read(file)).toBe(owner);
  });

  it("rejects a late retry even if the holder has released the lock", async () => {
    vi.stubEnv("FLEETRC_LOCK_WAIT_MS", "100");
    vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
    const target = { ...places(), state: scratch() };
    const file = placePaths(target).lock();
    writeFileSync(file, lockText());
    const waiting = withSyncLock(target, "merge", async () => {});
    // Delay the awaiting continuation until after the holder releases past the deadline.
    vi.advanceTimersByTime(101);
    rmSync(file);
    await expect(waiting).rejects.toThrow("try again when it finishes");
  });

  it("takes over once the process holding the lock exits", async () => {
    const target = { ...places(), state: scratch() };
    const file = placePaths(target).lock();
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
    try {
      await once(holder, "spawn");
      const owner = JSON.stringify({ pid: holder.pid, started: Date.now(), host: hostname() });
      writeFileSync(file, owner);
      expect(() => takeLock(target, file, lockText())).toThrow(LockHeldError);
      expect(read(file)).toBe(owner);
    } finally {
      const exited = once(holder, "exit");
      holder.kill();
      await exited;
    }
    vi.stubEnv("FLEETRC_LOCK_WAIT_MS", "0");
    await withSyncLock(target, "merge", async () => {
      expect(JSON.parse(read(file)).pid).toBe(process.pid);
    });
    expect(existsSync(file)).toBe(false);
  });
});
