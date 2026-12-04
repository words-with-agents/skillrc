// Hooks the program merges into a JSON file the agent shares with the user: Gemini CLI's matcher
// groups in ~/.gemini/settings.json and Cursor's scripts in ~/.cursor/hooks.json. Each item it
// writes under `hooks.<event>` carries `"<program>": "<source>"` and is added, changed or removed
// alone; every other item, and every other byte of the file, stays as it was.
import { type Places } from "fleethosts/places";
import {
  decideEntry,
  dict,
  hashValue,
  isRecord,
  type KeyEdit,
  sameValue,
  tildify,
} from "../../io/index.ts";
import { type HookDefAgent, type HookEvents } from "../../definitions/index.ts";
import { type OwnedEntry } from "../state.ts";
import {
  editHookFile,
  type HookCtx,
  type HookDone,
  hookDefinitions,
  hookKeys,
  type HookPlan,
  type Ledger,
  ownedGroups,
  recordedSlots,
  splitLast,
  wantedItems,
  writes,
} from "./model.ts";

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
  // Entries without a slot: written before slots (2026-11-22) by the first releases of the program built on this, and matched by hash.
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

/** Where in the list the item of slot `nth` goes: before the next slot's item, else at the end. */
function insertBefore(
  order: readonly number[],
  slots: ReadonlyMap<number, number>,
  nth: number,
  end: number,
) {
  for (const slot of order) {
    const index = slot > nth ? slots.get(slot) : undefined;
    if (index !== undefined) return index;
  }
  return end;
}

/** Where a marked hook file's entries are: its file, the agent's ids and the ledger. */
interface MarkedFile {
  places: Places;
  ledger: Ledger;
  file: string;
  agent: HookDefAgent;
  prefix: string;
}

/** One `<definition>/<event>`: its items in the file, what is wanted, and how many slots are recorded. */
interface MarkedKey {
  key: string;
  name: string;
  event: string;
  list: readonly unknown[];
  have: readonly number[];
  want: readonly Record<string, unknown>[];
  count: number;
}

/** Decides each slot of one definition's event, adding to the event's plan. */
function planMarkedKey(
  { places, ledger, file, prefix }: MarkedFile,
  { key, name, event, list, have, want, count }: MarkedKey,
  plans: Map<string, ListPlan>,
  done: HookDone[],
) {
  const entryId = (slot: number) => `${prefix}${key}/${slot}`;
  const records = Array.from({ length: count }, (_, slot) => ledger.record(entryId(slot), file));
  const slots = hookSlots(places, list, have, records);
  if (!slots) {
    for (const [slot, record] of records.entries())
      if (record) ledger.report.held.push({ id: entryId(slot), file });
    ledger.report.warnings.push(
      `${tildify(file)}: could not identify ${name}'s ${event} hook slots; left them unchanged`,
    );
    return;
  }
  const plan: ListPlan = plans.get(event) ?? { replace: new Map(), remove: [], add: [] };
  plans.set(event, plan);
  const order = [
    ...new Set([...Array(Math.max(want.length, records.length)).keys(), ...slots.keys()]),
  ].sort((left, right) => left - right);
  for (const nth of order) {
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
    done.push({ id: entryId(nth), decision, source: name });
    if (writes(decision))
      if (index === undefined)
        plan.add.push({
          before: insertBefore(order, slots, nth, list.length),
          value: decision.value,
        });
      else plan.replace.set(index, decision.value);
    else if (decision.action === "prune" && index !== undefined) plan.remove.push(index);
  }
}

/** The edits of the events' plans, in event order. */
function listEdits(
  plans: ReadonlyMap<string, ListPlan>,
  lists: Readonly<Record<string, unknown[]>>,
) {
  const edits: KeyEdit[] = [];
  for (const [event, { replace, remove, add }] of [...plans].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = ["hooks", event];
    const length = (Object.hasOwn(lists, event) ? lists[event]?.length : undefined) ?? 0;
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
  return edits;
}

function planMarked(
  ctx: HookCtx,
  m: MarkedFile,
  definitions: Readonly<Record<string, HookEvents>>,
  seed: Readonly<Record<string, unknown>> | undefined,
  root: Record<string, unknown> | undefined,
): HookPlan {
  const { places, ledger, file, agent, prefix } = m;
  const frozen = ctx.defs.frozenHooks[agent];
  const hooks = root?.hooks;
  if (hooks !== undefined && !isRecord(hooks))
    return {
      edits: [],
      done: [],
      refused: `${tildify(file)} has "hooks" that isn't an object, so ${agent}'s hooks were not synced`,
    };
  const lists = dict<unknown[]>();
  for (const [event, items] of Object.entries(hooks ?? {}))
    // Gemini CLI keeps settings such as `enabled` beside the events.
    if (Array.isArray(items)) lists[event] = items;
  const owned = ownedGroups(places, root);
  const recorded = recordedSlots(ledger, prefix);
  const done: HookDone[] = [];
  const plans = new Map<string, ListPlan>();
  for (const key of hookKeys(owned, recorded, definitions)) {
    const [name, event] = splitLast(key);
    // A definition whose source did not sync keeps its items, and their records, as they are.
    if (frozen.has(name) && !Object.hasOwn(definitions, name)) continue;
    if (hooks && Object.hasOwn(hooks, event) && !Object.hasOwn(lists, event)) {
      ledger.report.errors.push(
        `${tildify(file)} has "hooks.${event}" that isn't a list, so ${name}'s ${agent} hooks for it were not synced`,
      );
      continue;
    }
    planMarkedKey(
      m,
      {
        key,
        name,
        event,
        list: lists[event] ?? [],
        have: (owned.get(key) ?? []).map(({ index }) => index),
        want: wantedItems(places, definitions, name, event),
        count: recorded.get(key) ?? 0,
      },
      plans,
      done,
    );
  }
  const edits = listEdits(plans, lists);
  if (root === undefined && edits.length > 0)
    for (const [key, value] of Object.entries(seed ?? {})) edits.unshift({ path: [key], value });
  return { edits, done };
}

export function markedHooks(ctx: HookCtx, agent: "gemini-cli" | "cursor", ledger: Ledger) {
  const cell = ctx.kinds[agent]?.agentHooks;
  if (cell?.style !== "entries") return;
  const file = cell.file();
  const prefix = `agentHooks/${agent}/`;
  const definitions = hookDefinitions(ctx, agent);
  if (Object.keys(definitions).length === 0 && ledger.ids(prefix).length === 0) return;
  const marked = { places: ctx.places, ledger, file, agent, prefix };
  const done = editHookFile(ctx, ledger, file, cell.format, (root) =>
    planMarked(ctx, marked, definitions, cell.seed, root),
  );
  for (const { id, decision, source } of done) ledger.settle(id, file, decision, { source });
}
