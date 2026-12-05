// The parts of the `skills` package the program uses besides the engine, re-exported here so the
// package is bundled once, with the engine that needs it.
import { listSkills as listAllSkills } from "skills";

export { type AgentInfo, detectAgents, getSupportedAgents } from "skills";

/**
 * The skills installed on disk. `skills` 1.10 also lists a lock entry whose skill is gone, with
 * `status: "missing"`; callers of this function, written for 1.9, take those out.
 */
export async function listSkills(...args: Parameters<typeof listAllSkills>) {
  const listed = await listAllSkills(...args);
  return Object.freeze({
    ...listed,
    skills: Object.freeze(listed.skills.filter((skill) => skill.status !== "missing")),
  });
}
