import { AsyncLocalStorage } from "node:async_hooks";
import { expireAfter } from "../io/patience.ts";

const scopedFetch = new AsyncLocalStorage<typeof fetch>();

export function withSkillsFetch<T>(fetcher: typeof fetch, work: () => T): T {
  return scopedFetch.run(fetcher, work);
}

export const skillsFetch: typeof fetch = (input, init) =>
  (scopedFetch.getStore() ?? globalThis.fetch)(input, init);

/** What `skills` limits its requests with, which another source's turn must not use up. */
export const SkillsAbortSignal: Pick<typeof AbortSignal, "timeout"> = {
  timeout(ms) {
    const controller = new AbortController();
    const expired = () =>
      controller.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      );
    expireAfter(ms, expired, { unref: true });
    return controller.signal;
  },
};
