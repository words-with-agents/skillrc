import { type Places, placePaths } from "fleethosts/places";
import type { IndexSource } from "../plan.ts";
import { sourceState, type SourceState, type State } from "../state.ts";
import { discard, type IndexRead, readIndex } from "./fetch.ts";

// The websites of one sync, each read before its source's turn.

/**
 * What the sites read ahead may hold until their turns, and the npm tarballs too; one that passes
 * it is read in its turn.
 */
export const HELD_LIMIT = 64 * 1024 * 1024;

const originOf = ({ index }: IndexSource) => (URL.canParse(index) ? new URL(index).origin : index);

/**
 * Reads the sites of index sources, up to four at a time, so slow ones are not waited for one by
 * one. The sources of one origin are read one after another, as each read already asks it for eight
 * files at once. A read changes neither the store nor the state: that waits for the source's turn.
 */
export function prefetchIndexSources(
  places: Places,
  sources: readonly IndexSource[],
  state: State,
  signal: AbortSignal,
) {
  const controller = new AbortController();
  // `sourceState` adds what is missing, which is for the source's turn to do.
  const known: State = { ...state, sources: { ...state.sources } };
  let held = 0;

  const prepare = (source: IndexSource) => {
    const { promise, resolve } = Promise.withResolvers<IndexRead | undefined>();
    const tooLarge = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal, tooLarge.signal]);
    let bytes = 0;
    let waiting = true;
    const letGo = () => {
      waiting = false;
      held -= bytes;
      bytes = 0;
    };
    const receive = (size: number) => {
      if (!waiting) return;
      bytes += size;
      held += size;
      if (held <= HELD_LIMIT) return;
      letGo();
      tooLarge.abort();
    };
    const run = async () => {
      const storeDir = placePaths(places).store(source.id);
      const read = readIndex(places, storeDir, source, sourceState(known, source), stop, receive);
      // A site that failed is not asked again: its source reports the failure when its turn comes.
      await read.handle.catch(() => {});
      if (stop.aborted) await discard(read);
      resolve(stop.aborted ? undefined : read);
    };
    return { source, origin: originOf(source), promise, run, letGo };
  };
  const queue = sources.map(prepare);
  const started = new Map<IndexSource, ReturnType<typeof prepare>>();
  /** The read under way at each origin. */
  const active = new Map<string, Promise<void>>();
  /** The origin a source reads in its own turn. */
  let foreground: string | undefined;
  const start = () => {
    while (!signal.aborted && active.size < (foreground ? 3 : 4) && held < HELD_LIMIT) {
      const next = queue.findIndex(({ origin }) => origin !== foreground && !active.has(origin));
      const [job] = next === -1 ? [] : queue.splice(next, 1);
      if (!job) break;
      started.set(job.source, job);
      const done = job.run().finally(() => {
        active.delete(job.origin);
        start();
      });
      active.set(job.origin, done);
    }
  };
  start();

  return {
    take: async (source: IndexSource, current: SourceState): Promise<IndexRead> => {
      const job = started.get(source);
      if (job) {
        started.delete(source);
        job.letGo();
        start();
        const ahead = await job.promise;
        // An edit or a missing copy can make a skipped archive necessary again.
        if (ahead?.budget.stillUnchanged(current)) return ahead;
        if (ahead) await discard(ahead);
      } else {
        const at = queue.findIndex((waiting) => waiting.source === source);
        if (at !== -1) queue.splice(at, 1);
      }
      // Reserve the next free slot and the origin for this turn before starting more sites.
      foreground = originOf(source);
      try {
        await active.get(foreground);
        if (active.size >= 4) await Promise.race(active.values());
        signal.throwIfAborted();
        const read = readIndex(
          places,
          placePaths(places).store(source.id),
          source,
          current,
          signal,
        );
        // The caller needs the refusal details even when the handle rejects.
        await read.handle.catch(() => {});
        return read;
      } finally {
        foreground = undefined;
        start();
      }
    },
    async finish() {
      controller.abort();
      queue.length = 0;
      await Promise.all(active.values());
      for (const job of started.values()) {
        const read = await job.promise;
        if (read) await discard(read);
      }
    },
  };
}
