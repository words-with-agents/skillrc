import { AsyncLocalStorage } from "node:async_hooks";
import { patientTimeout } from "../io/patience.ts";

const scopedFetch = new AsyncLocalStorage<typeof fetch>();

export function withSkillsFetch<T>(fetcher: typeof fetch, work: () => T): T {
  return scopedFetch.run(fetcher, work);
}

export const skillsFetch: typeof fetch = (input, init) =>
  (scopedFetch.getStore() ?? globalThis.fetch)(input, init);

/** What `skills` limits its requests with, which another source's turn must not use up. */
export const SkillsAbortSignal: Pick<typeof AbortSignal, "timeout"> = { timeout: patientTimeout };
