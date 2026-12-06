// Codex's hooks: matcher groups in `$CODEX_HOME/hooks.json`, each marked with its definition's
// name (definitions/hooks.ts). Codex keys each hook's approval by its place in the file, so no
// group moves; a group written new or changed waits for approval in /hooks.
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
import {
  codexHooksWith,
  type HookEvents,
  hookMark,
  HookFileError,
  type HookItem,
} from "../../definitions/index.ts";
import { placeholder } from "../../definitions/hooks.ts";
import { type OwnedEntry } from "../state.ts";
import {
  append,
  type HookCtx,
  type HookDone,
  hookDefinitions,
  hookKeys,
  type Ledger,
  editHookFile,
  type HookPlan,
  knownDefinition,
  oldMarkedItems,
  oldMarkedRemoved,
  type OwnedGroup,
  ownedGroups,
  recordedSlots,
  splitLast,
  wantedItems,
  writes,
} from "./model.ts";

const PREFIX = "agentHooks/codex/";

/**
 * Which slot, the nth group of its definition for the event, each group of the file holds: the
 * slot whose record it still matches, else one whose record has the same hash, else the first free.
 */
function matchCodexGroups(
  existing: readonly OwnedGroup[],
  records: readonly (OwnedEntry | undefined)[],
) {
  const groups = existing.map((owned) => ({ ...owned, hash: hashValue(owned.group) }));
  const matches = new Map<number, number>();
  const used = new Set<number>();
  const assign = (index: number, ordinal: number) => {
    matches.set(index, ordinal);
    used.add(ordinal);
  };
  for (const [ordinal, { index, hash }] of groups.entries()) {
    if (records[ordinal]?.hash === hash) assign(index, ordinal);
  }
  const byHash = new Map<string, number[]>();
  for (const [ordinal, record] of records.entries())
    if (record && !used.has(ordinal)) append(byHash, record.hash, ordinal);
  for (const { index, hash } of groups) {
    if (matches.has(index)) continue;
    const ordinal = byHash.get(hash)?.shift();
    if (ordinal !== undefined) assign(index, ordinal);
  }
  // Groups that read the same take their slots in file order.
  const matchedByHash = new Map<string, { index: number; ordinal: number }[]>();
  for (const { index, hash } of groups) {
    const ordinal = matches.get(index);
    if (ordinal !== undefined) append(matchedByHash, hash, { index, ordinal });
  }
  for (const same of matchedByHash.values()) {
    if (same.length < 2) continue;
    const ordinals = same.map(({ ordinal }) => ordinal).sort((left, right) => left - right);
    for (const { index } of same) {
      const ordinal = ordinals.shift();
      if (ordinal !== undefined) matches.set(index, ordinal);
    }
  }
  let vacant = 0;
  return groups.map(({ index, group }, position) => {
    const matched = matches.get(index);
    if (matched !== undefined) return { index, group, ordinal: matched };
    while (used.has(vacant)) vacant++;
    const ordinal = used.has(position) ? vacant : position;
    assign(index, ordinal);
    return { index, group, ordinal };
  });
}

/** A slot's decision, and the group it leaves in the file: what is wanted, or what stays. */
function decideCodexSlots(
  file: string,
  event: string,
  id: (nth: number) => string,
  have: readonly unknown[],
  want: readonly unknown[],
  records: readonly (OwnedEntry | undefined)[],
) {
  const done: Omit<HookDone, "source">[] = [];
  const list: unknown[] = [];
  for (let nth = 0; nth < Math.max(want.length, have.length, records.length); nth++) {
    const decision = decideEntry({
      file,
      key: `hooks.${event}`,
      current: have[nth],
      record: records[nth],
      desired: want[nth],
    });
    done.push({ id: id(nth), decision });
    if (writes(decision)) list[nth] = decision.value;
    else if (decision.action === "keep" || decision.action === "adopt") list[nth] = want[nth];
    // Edited, or marked as this definition's without a record: it stays as it is.
    else if (decision.action === "hold" || decision.action === "foreign") list[nth] = have[nth];
  }
  return { done, list };
}

/** The edits that turn the file's `hooks` into `after`, an item at a time, untouched where equal. */
function hookEdits(before: Record<string, unknown>, after: Record<string, unknown>) {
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
}

/**
 * `root` with each group `oldMarkedItems` finds turned into an empty placeholder, which codexHooksWith
 * fills with a new group or drops, so no other group moves; and the report line for each event.
 */
function withoutOldGroups(
  places: Places,
  file: string,
  root: Record<string, unknown> | undefined,
  known: (name: string) => boolean,
) {
  const old = oldMarkedItems(places, root, known);
  if (old.size === 0 || !isRecord(root?.hooks)) return { root, notes: [] };
  const hooks = dict<unknown>(Object.entries(root.hooks));
  for (const [event, indices] of old) {
    const list = hooks[event];
    if (!Array.isArray(list)) continue;
    const groups = [...list];
    for (const index of indices) groups[index] = placeholder(hookMark(places));
    hooks[event] = groups;
  }
  return {
    root: { ...root, hooks },
    notes: [...old.keys()].map((event) => oldMarkedRemoved(places, file, event)),
  };
}

function planCodex(
  ctx: HookCtx,
  ledger: Ledger,
  file: string,
  definitions: Readonly<Record<string, HookEvents>>,
  current: Record<string, unknown> | undefined,
): HookPlan {
  const { places } = ctx;
  const frozen = ctx.defs.frozenHooks.codex;
  const known = knownDefinition(ledger, PREFIX, definitions, frozen);
  const { root, notes } = withoutOldGroups(places, file, current, known);
  const owned = ownedGroups(places, root);
  const recorded = recordedSlots(ledger, PREFIX);
  const done: HookDone[] = [];
  const desired = dict<HookEvents>();
  const ordinals = new Map<string, Map<number, number>>();
  for (const key of hookKeys(owned, recorded, definitions)) {
    const [name, event] = splitLast(key);
    const id = (nth: number) => `${PREFIX}${key}/${nth}`;
    const records = Array.from({ length: recorded.get(key) ?? 0 }, (_, nth) =>
      ledger.record(id(nth), file),
    );
    let slots = ordinals.get(event);
    if (!slots) ordinals.set(event, (slots = new Map()));
    const have: unknown[] = [];
    for (const { index, group, ordinal } of matchCodexGroups(owned.get(key) ?? [], records)) {
      slots.set(index, ordinal);
      have[ordinal] = group;
    }
    let list = have;
    // A definition whose source did not sync keeps its groups as they are.
    if (!(frozen.has(name) && !Object.hasOwn(definitions, name))) {
      const decided = decideCodexSlots(
        file,
        event,
        id,
        have,
        wantedItems(places, definitions, name, event),
        records,
      );
      done.push(...decided.done.map((entry) => ({ ...entry, source: name })));
      list = decided.list;
    }
    if (list.length > 0) {
      // SAFETY: the file's own groups, which codexHooksWith passes through unread.
      const items = list as HookItem[];
      (desired[name] ??= dict())[event] = items;
    }
  }
  let next;
  try {
    next = codexHooksWith(places, root, desired, ordinals);
  } catch (error) {
    if (!(error instanceof HookFileError)) throw error;
    return { edits: [], done, refused: `${tildify(file)}: ${error.message}` };
  }
  if (!next.changed && notes.length === 0) return { edits: [], done };
  const before = isRecord(current?.hooks) ? current.hooks : {};
  const after = isRecord(next.file.hooks) ? next.file.hooks : {};
  return { edits: hookEdits(before, after), done, notes };
}

export function codexHooks(ctx: HookCtx, ledger: Ledger) {
  const cell = ctx.kinds.codex?.agentHooks;
  if (cell?.style !== "file") return;
  const file = cell.file();
  const definitions = hookDefinitions(ctx, "codex");
  if (Object.keys(definitions).length === 0 && ledger.ids(PREFIX).length === 0) return;
  const done = editHookFile(ctx, ledger, file, "json", (root) =>
    planCodex(ctx, ledger, file, definitions, root),
  );
  for (const { id, decision, source } of done) {
    ledger.settle(id, file, decision, { source });
    if (writes(decision)) ledger.report.review.push(id);
  }
}
