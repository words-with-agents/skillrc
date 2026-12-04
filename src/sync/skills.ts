// The parts of the `skills` package the program uses besides the engine, re-exported here so the
// package is bundled once, with the engine that needs it.
export { type AgentInfo, detectAgents, getSupportedAgents, listSkills } from "skills";
