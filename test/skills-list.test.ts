// `listSkills` is `skills`' own, with the one change that it lists what is installed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listSkills as listAllSkills } from "skills";
import { describe, expect, it } from "vite-plus/test";
import { listSkills } from "../src/sync/skills.ts";
import { scratch } from "./places.ts";

describe("listSkills", () => {
  it("leaves out a skill the lock records that is no longer installed", async () => {
    const cwd = scratch();
    const here = join(cwd, ".agents", "skills", "here");
    mkdirSync(here, { recursive: true });
    writeFileSync(join(here, "SKILL.md"), "---\nname: here\ndescription: Installed\n---\nbody\n");
    const entry = (source: string) => ({ source, sourceType: "github", computedHash: "0" });
    writeFileSync(
      join(cwd, "skills-lock.json"),
      JSON.stringify({
        version: 1,
        skills: { gone: entry("acme/skills"), here: entry("acme/skills") },
      }),
    );
    const options = { cwd, scope: "project", config: { telemetry: false } } as const;

    // What `skills` lists: the stale lock entry too.
    const all = await listAllSkills(options);
    expect(all.skills.map((skill) => skill.name).toSorted()).toEqual(["gone", "here"]);

    const listed = await listSkills(options);

    expect(listed.skills.map((skill) => skill.name)).toEqual(["here"]);
    expect(listed.lockFiles).toEqual(all.lockFiles);
    expect(Object.isFrozen(listed)).toBe(true);
    expect(Object.isFrozen(listed.skills)).toBe(true);
  });
});
