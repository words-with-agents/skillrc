// Codex's hooks: matcher groups in `$CODEX_HOME/hooks.json`.
import {
  decideEntry,
  dict,
  editConfigFile,
  type EntryDecision,
  hashValue,
  isRecord,
  type KeyEdit,
  sameValue,
  tildify,
} from "../../io/index.ts";
import { type Places } from "fleethosts/places";
import {
  codexHooksWith,
  hookMark,
  type HookEvents,
  HookFileError,
} from "../../definitions/index.ts";
import { type AgentKinds } from "../plan.ts";
import { type OwnedEntry } from "../state.ts";
import { type Definitions, hookDefinitions, type Ledger, writes } from "./model.ts";

/** The groups each owner has under each event, in file order. */
function ownedGroups(places: Places, root: Record<string, unknown> | undefined) {
  const owned = new Map<string, { index: number; group: unknown }[]>();
  const hooks = root?.hooks;
  if (!isRecord(hooks)) return owned;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const [index, group] of groups.entries()) {
      const owner = isRecord(group) ? group[hookMark(places)] : undefined;
      if (typeof owner !== "string" || owner === "") continue;
      const key = `${owner}/${event}`;
      if (!owned.has(key)) owned.set(key, []);
      owned.get(key)!.push({ index, group });
    }
  }
  return owned;
}

function matchCodexGroups(
  existing: { index: number; group: unknown }[],
  records: (OwnedEntry | undefined)[],
) {
  const matches = new Map<number, number>();
  const used = new Set<number>();
  const assign = (index: number, ordinal: number) => {
    matches.set(index, ordinal);
    used.add(ordinal);
  };
  const hashes = existing.map(({ group }) => hashValue(group));
  for (const [ordinal, { index }] of existing.entries()) {
    if (records[ordinal]?.hash === hashes[ordinal]) assign(index, ordinal);
  }
  const byHash = new Map<string, number[]>();
  for (const [ordinal, record] of records.entries()) {
    if (!record || used.has(ordinal)) continue;
    if (!byHash.has(record.hash)) byHash.set(record.hash, []);
    byHash.get(record.hash)!.push(ordinal);
  }
  for (const [position, { index }] of existing.entries()) {
    if (matches.has(index)) continue;
    const ordinal = byHash.get(hashes[position]!)?.shift();
    if (ordinal !== undefined) assign(index, ordinal);
  }
  const indicesByHash = new Map<string, number[]>();
  for (const [position, { index }] of existing.entries()) {
    if (!matches.has(index)) continue;
    const hash = hashes[position]!;
    if (!indicesByHash.has(hash)) indicesByHash.set(hash, []);
    indicesByHash.get(hash)!.push(index);
  }
  for (const indices of indicesByHash.values()) {
    if (indices.length < 2) continue;
    const ordinals = indices
      .map((index) => matches.get(index)!)
      .sort((left, right) => left - right);
    for (const [position, index] of indices.entries()) matches.set(index, ordinals[position]!);
  }
  let vacant = 0;
  for (const [ordinal, { index }] of existing.entries()) {
    if (matches.has(index)) continue;
    while (used.has(vacant)) vacant++;
    assign(index, used.has(ordinal) ? vacant : ordinal);
  }
  return matches;
}

/**
 * Codex's hooks: matcher groups in `$CODEX_HOME/hooks.json`, each marked with its definition's
 * name (definitions/hooks.ts). Codex keys each hook's approval by its place in the file, so no group moves;
 * a group written new or changed waits for approval in /hooks.
 */
export function codexHooks(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
) {
  const cell = kinds.codex?.agentHooks;
  if (cell?.style !== "file") return;
  const file = cell.file();
  const prefix = "agentHooks/codex/";
  const definitions = hookDefinitions("codex", chosen, defs);
  const frozen = defs.frozenHooks.codex;
  if (Object.keys(definitions).length === 0 && ledger.ids(prefix).length === 0) return;
  let done: { id: string; decision: EntryDecision; source: string }[] = [];
  let refused: string | undefined;
  const result = editConfigFile(
    places,
    file,
    (root) => {
      done = [];
      const owned = ownedGroups(places, root);
      const recorded = new Map<string, number>();
      for (const id of ledger.ids(prefix)) {
        const [name, event, nth] = id.slice(prefix.length).split("/");
        const key = `${name}/${event}`;
        recorded.set(key, Math.max(recorded.get(key) ?? 0, Number(nth) + 1));
      }
      const keys = new Set([...owned.keys(), ...recorded.keys()]);
      for (const [name, events] of Object.entries(definitions))
        for (const event of Object.keys(events)) keys.add(`${name}/${event}`);
      const desired = dict<HookEvents>();
      const ordinals = new Map<string, Map<number, number>>();
      for (const key of [...keys].sort()) {
        const [name, event] = key.split("/") as [string, string];
        const existing = owned.get(key) ?? [];
        const count = recorded.get(key) ?? 0;
        const records = Array.from({ length: count }, (_, ordinal) =>
          ledger.record(`${prefix}${key}/${ordinal}`, file),
        );
        const matches = matchCodexGroups(existing, records);
        if (!ordinals.has(event)) ordinals.set(event, new Map());
        const slots = ordinals.get(event)!;
        const have: unknown[] = [];
        for (const { index, group } of existing) {
          const ordinal = matches.get(index)!;
          slots.set(index, ordinal);
          have[ordinal] = group;
        }
        // A definition whose source did not sync keeps its groups as they are.
        if (frozen.has(name) && !Object.hasOwn(definitions, name)) {
          if (have.length > 0) (desired[name] ??= dict())[event] = have as never;
          continue;
        }
        const want = (definitions[name]?.[event] ?? []).map((group) => ({
          [hookMark(places)]: name,
          ...group,
        }));
        const list: unknown[] = [];
        for (let nth = 0; nth < Math.max(want.length, have.length, count); nth++) {
          const id = `${prefix}${name}/${event}/${nth}`;
          const decision = decideEntry({
            file,
            key: `hooks.${event}`,
            current: have[nth],
            record: records[nth],
            desired: want[nth],
          });
          done.push({ id, decision, source: name });
          if (writes(decision)) list[nth] = decision.value;
          else if (decision.action === "keep" || decision.action === "adopt") list[nth] = want[nth];
          // Edited, or marked as this definition's without a record: it stays as it is.
          else if (decision.action === "hold" || decision.action === "foreign")
            list[nth] = have[nth];
        }
        if (list.length > 0) (desired[name] ??= dict())[event] = list as never;
      }
      let next;
      try {
        next = codexHooksWith(places, root, desired, ordinals);
      } catch (error) {
        if (!(error instanceof HookFileError)) throw error;
        refused = `${tildify(file)}: ${error.message}`;
        return [];
      }
      if (!next.changed) return [];
      const before = isRecord(root?.hooks) ? root.hooks : {};
      const after = isRecord(next.file.hooks) ? next.file.hooks : {};
      const edits: KeyEdit[] = [];
      for (const event of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const old = Object.hasOwn(before, event) ? before[event] : undefined;
        let value = Object.hasOwn(after, event) ? after[event] : undefined;
        // A group that reads the same keeps its text, whatever order its keys were written in.
        if (Array.isArray(value) && Array.isArray(old))
          value = value.map((group, index) => (sameValue(group, old[index]) ? old[index] : group));
        if (!sameValue(value, old)) edits.push({ path: ["hooks", event], value });
      }
      return edits;
    },
    { format: "json", create: true, dryRun },
  );
  if (refused) ledger.report.errors.push(refused);
  else if (result.error) ledger.report.errors.push(result.error);
  else if (result.skipped) ledger.skip(file, result.skipped);
  else
    for (const { id, decision, source } of done) {
      ledger.settle(id, file, decision, { source });
      if (writes(decision)) ledger.report.review.push(id);
    }
}
