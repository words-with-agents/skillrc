import { isRecord } from "../io/index.ts";

export interface SkillRecord {
  source: string;
  dir: string;
  addedAt: string;
  changedAt: string;
}

export function skillRecord(record: unknown): SkillRecord | undefined {
  if (!isRecord(record)) return undefined;
  const { source, dir, addedAt, changedAt } = record;
  if (
    typeof source !== "string" ||
    !source ||
    typeof dir !== "string" ||
    !dir ||
    typeof addedAt !== "string" ||
    typeof changedAt !== "string"
  )
    return undefined;
  return { source, dir, addedAt, changedAt };
}
