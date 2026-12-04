import { AsyncLocalStorage } from "node:async_hooks";

const scopedFetch = new AsyncLocalStorage<typeof fetch>();

export function withSkillsFetch<T>(fetcher: typeof fetch, work: () => T): T {
  return scopedFetch.run(fetcher, work);
}

export const skillsFetch: typeof fetch = (input, init) =>
  (scopedFetch.getStore() ?? globalThis.fetch)(input, init);
