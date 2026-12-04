// Gemini CLI's and Cursor's hooks: marked items in a JSON file the agent shares with the user.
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
import { hookMark } from "../../definitions/index.ts";
import { type AgentKinds } from "../plan.ts";
import { type OwnedEntry } from "../state.ts";
import { type Definitions, hookDefinitions, type Ledger, writes } from "./model.ts";

/** What a sync does to one event's list: items replaced by index, removed, and added at the end. */
interface ListPlan {
  replace: Map<number, unknown>;
  remove: number[];
  add: { before: number; value: unknown }[];
}

/** The key that keeps a marked hook's slot, `<program>Slot`. */
const hookSlot = (places: Places) => `${places.program}Slot`;

function hookSlots(
  places: Places,
  list: readonly unknown[],
  indices: readonly number[],
  records: readonly (OwnedEntry | undefined)[],
) {
  const slots = new Map<number, number>();
  const legacy: number[] = [];
  for (const index of indices) {
    const item = list[index];
    const slot = isRecord(item) ? item[hookSlot(places)] : undefined;
    if (typeof slot === "number" && Number.isSafeInteger(slot) && slot >= 0) {
      if (slots.has(slot)) return undefined;
      slots.set(slot, index);
    } else legacy.push(index);
  }
  const unmatched = legacy.filter((index) => {
    const hash = hashValue(list[index]);
    const slot = records.findIndex((record, slot) => record?.hash === hash && !slots.has(slot));
    if (slot < 0) return true;
    slots.set(slot, index);
    return false;
  });
  const remaining = records.flatMap((record, slot) => (record && !slots.has(slot) ? [slot] : []));
  if (unmatched.length > 0 && remaining.length > 0 && remaining.length !== unmatched.length)
    return undefined;
  let free = 0;
  unmatched.forEach((index, ordinal) => {
    while (slots.has(free)) free++;
    slots.set(remaining[ordinal] ?? free, index);
  });
  return slots;
}

/**
 * Hooks the program merges into a JSON file the agent shares with the user: Gemini CLI's matcher
 * groups in ~/.gemini/settings.json and Cursor's scripts in ~/.cursor/hooks.json. Each item it
 * writes under `hooks.<event>` carries `"<program>": "<source>"` and is added, changed or removed alone;
 * every other item, and every other byte of the file, stays as it was.
 */
export function markedHooks(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  agent: "gemini-cli" | "cursor",
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
) {
  const cell = kinds[agent]?.agentHooks;
  if (cell?.style !== "entries") return;
  const file = cell.file();
  const prefix = `agentHooks/${agent}/`;
  const definitions = hookDefinitions(agent, chosen, defs);
  const frozen = defs.frozenHooks[agent];
  if (Object.keys(definitions).length === 0 && ledger.ids(prefix).length === 0) return;
  let done: { id: string; decision: EntryDecision; source: string }[] = [];
  let refused: string | undefined;
  const result = editConfigFile(
    places,
    file,
    (root) => {
      done = [];
      const hooks = root?.hooks;
      if (hooks !== undefined && !isRecord(hooks)) {
        refused = `${tildify(file)} has "hooks" that isn't an object, so ${agent}'s hooks were not synced`;
        return [];
      }
      const lists = dict<unknown[]>();
      const owned = new Map<string, number[]>();
      for (const [event, items] of Object.entries(hooks ?? {})) {
        // Gemini CLI keeps settings such as `enabled` beside the events.
        if (!Array.isArray(items)) continue;
        lists[event] = items;
        items.forEach((item, index) => {
          const owner = isRecord(item) ? item[hookMark(places)] : undefined;
          if (typeof owner !== "string" || owner === "") return;
          const key = `${owner}/${event}`;
          owned.set(key, [...(owned.get(key) ?? []), index]);
        });
      }
      const recorded = new Map<string, number>();
      for (const id of ledger.ids(prefix)) {
        const rest = id.slice(prefix.length);
        const cut = rest.lastIndexOf("/");
        const key = rest.slice(0, cut);
        recorded.set(key, Math.max(recorded.get(key) ?? 0, Number(rest.slice(cut + 1)) + 1));
      }
      const keys = new Set([...owned.keys(), ...recorded.keys()]);
      for (const [name, events] of Object.entries(definitions))
        for (const event of Object.keys(events)) keys.add(`${name}/${event}`);
      const plans = new Map<string, ListPlan>();
      for (const key of [...keys].sort()) {
        const cut = key.lastIndexOf("/");
        const [name, event] = [key.slice(0, cut), key.slice(cut + 1)];
        // A definition whose source did not sync keeps its items, and their records, as they are.
        if (frozen.has(name) && !Object.hasOwn(definitions, name)) continue;
        if (hooks && Object.hasOwn(hooks, event) && !Object.hasOwn(lists, event)) {
          ledger.report.errors.push(
            `${tildify(file)} has "hooks.${event}" that isn't a list, so ${name}'s ${agent} hooks for it were not synced`,
          );
          continue;
        }
        const list = lists[event] ?? [];
        const have = owned.get(key) ?? [];
        const want = (definitions[name]?.[event] ?? []).map((item) => ({
          [hookMark(places)]: name,
          ...item,
        }));
        const entryId = (slot: number) => `${prefix}${key}/${slot}`;
        const records = Array.from({ length: recorded.get(key) ?? 0 }, (_, slot) =>
          ledger.record(entryId(slot), file),
        );
        const slots = hookSlots(places, list, have, records);
        if (!slots) {
          for (const [slot, record] of records.entries())
            if (record) ledger.report.held.push({ id: entryId(slot), file });
          ledger.report.warnings.push(
            `${tildify(file)}: could not identify ${name}'s ${event} hook slots; left them unchanged`,
          );
          continue;
        }
        const plan: ListPlan = plans.get(event) ?? { replace: new Map(), remove: [], add: [] };
        plans.set(event, plan);
        const order = [
          ...new Set([...Array(Math.max(want.length, records.length)).keys(), ...slots.keys()]),
        ].sort((left, right) => left - right);
        for (const nth of order) {
          const id = entryId(nth);
          const index = slots.get(nth);
          const current = index === undefined ? undefined : list[index];
          const desired = want[nth];
          const decision = decideEntry({
            file,
            key: `hooks.${event}`,
            current,
            record: records[nth],
            desired:
              desired &&
              (!records[nth] && sameValue(current, desired)
                ? desired
                : { ...desired, [hookSlot(places)]: nth }),
          });
          done.push({ id, decision, source: name });
          if (writes(decision))
            if (index === undefined) {
              const nextSlot = order.find((slot) => slot > nth && slots.has(slot));
              plan.add.push({
                before: nextSlot === undefined ? list.length : slots.get(nextSlot)!,
                value: decision.value,
              });
            } else plan.replace.set(index, decision.value);
          else if (decision.action === "prune" && index !== undefined) plan.remove.push(index);
        }
      }
      const edits: KeyEdit[] = [];
      for (const [event, { replace, remove, add }] of [...plans].sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        const path = ["hooks", event];
        const length = lists[event]?.length ?? 0;
        // An event the program empties goes.
        if (length > 0 && remove.length === length && add.length === 0) {
          edits.push({ path });
          continue;
        }
        for (const [item, value] of replace) edits.push({ path, item, value });
        for (const item of remove.sort((a, b) => b - a)) edits.push({ path, item });
        add
          .sort((left, right) => left.before - right.before)
          .forEach(({ before, value }, index) => {
            const item = before - remove.filter((removed) => removed < before).length + index;
            edits.push({ path, item, value, insert: true });
          });
      }
      if (root === undefined && edits.length > 0)
        for (const [key, value] of Object.entries(cell.seed ?? {}))
          edits.unshift({ path: [key], value });
      return edits;
    },
    { format: cell.format, create: true, dryRun },
  );
  if (refused) ledger.report.errors.push(refused);
  else if (result.error) ledger.report.errors.push(result.error);
  else if (result.skipped) ledger.skip(file, result.skipped);
  else for (const { id, decision, source } of done) ledger.settle(id, file, decision, { source });
}
