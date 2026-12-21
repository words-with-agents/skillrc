/**
 * A glob as an automaton: `*` matches within one path segment, `**` across segments (a `**`
 * segment at the start or middle is any folders or none, one at the end is the folder and
 * everything in it), `?` one character, and every other character itself, `[`, `{`, `(` and `!`
 * included. Each state has at most two epsilon transitions (`nextA`/`nextB`) and at most two
 * character transitions (`on*`/`on2*`), stored in flat typed arrays for cache-friendly,
 * zero-allocation matching.
 */
interface Automaton {
  start: number;
  accept: number;
  size: number;
  nextA: Int32Array;
  nextB: Int32Array;
  onKind: Int8Array;
  onCode: Uint16Array;
  onTo: Int32Array;
  on2Kind: Int8Array;
  on2Code: Uint16Array;
  on2To: Int32Array;
}

const MATCH_LITERAL = 0;
const MATCH_SEGMENT = 1;
const MATCH_DOT = 2;
const SLASH = 47;
const STAR = 42;
const QUESTION = 63;

function normalizeNfc(value: string): string {
  for (let i = 0; i < value.length; i++)
    if (value.charCodeAt(i) >= 128) return value.normalize("NFC");
  return value;
}

export const MAX_GLOB_LENGTH = 8192;
const MATCH_WORK_LIMIT = 10_000_000;

export class GlobWorkLimitError extends Error {}

export function splitHookPattern(pattern: string): { id: string; glob: string } {
  const at = pattern.indexOf(":");
  return at < 0
    ? { id: "*", glob: pattern }
    : { id: pattern.slice(0, at), glob: pattern.slice(at + 1) };
}

function compile(chars: string): Automaton {
  const nextA: number[] = [];
  const nextB: number[] = [];
  const onKind: number[] = [];
  const onCode: number[] = [];
  const onTo: number[] = [];
  const on2Kind: number[] = [];
  const on2Code: number[] = [];
  const on2To: number[] = [];
  let size = 0;
  const add = (): number => {
    const id = size++;
    nextA.push(-1);
    nextB.push(-1);
    onKind.push(-1);
    onCode.push(0);
    onTo.push(-1);
    on2Kind.push(-1);
    on2Code.push(0);
    on2To.push(-1);
    return id;
  };
  const addNext = (state: number, to: number) => {
    if (nextA[state] === -1) nextA[state] = to;
    else nextB[state] = to;
  };
  const addOn = (state: number, kind: number, code: number, to: number) => {
    if (onKind[state] === -1) {
      onKind[state] = kind;
      onCode[state] = code;
      onTo[state] = to;
    } else {
      on2Kind[state] = kind;
      on2Code[state] = code;
      on2To[state] = to;
    }
  };

  const start = add();
  let at = start;
  for (let i = 0; i < chars.length; i++) {
    const code = chars.charCodeAt(i);
    if (
      code === SLASH &&
      chars.length === i + 3 &&
      chars.charCodeAt(i + 1) === STAR &&
      chars.charCodeAt(i + 2) === STAR
    ) {
      // `(?:/.*)?`: nothing, or `/` and then anything.
      const end = add();
      const rest = add();
      addNext(at, end);
      addOn(at, MATCH_LITERAL, SLASH, rest);
      addOn(rest, MATCH_DOT, 0, rest);
      addNext(rest, end);
      at = end;
      break;
    }
    if (code === STAR && chars.charCodeAt(i + 1) === STAR) {
      const end = add();
      if (chars.charCodeAt(i + 2) === SLASH) {
        // `(?:.*/)?`: nothing, or anything that ends with `/`. `a/**/b` also matches `a/b`.
        const inner = add();
        addNext(at, end);
        addNext(at, inner);
        addOn(inner, MATCH_DOT, 0, inner);
        addOn(inner, MATCH_LITERAL, SLASH, end);
        i += 2;
      } else {
        addOn(at, MATCH_DOT, 0, at);
        addNext(at, end);
        i += 1;
      }
      at = end;
    } else if (code === STAR) {
      const end = add();
      addOn(at, MATCH_SEGMENT, 0, at);
      addNext(at, end);
      at = end;
    } else {
      const end = add();
      addOn(
        at,
        code === QUESTION ? MATCH_SEGMENT : MATCH_LITERAL,
        code === QUESTION ? 0 : code,
        end,
      );
      at = end;
    }
  }
  return {
    start,
    accept: at,
    size,
    nextA: Int32Array.from(nextA),
    nextB: Int32Array.from(nextB),
    onKind: Int8Array.from(onKind),
    onCode: Uint16Array.from(onCode),
    onTo: Int32Array.from(onTo),
    on2Kind: Int8Array.from(on2Kind),
    on2Code: Uint16Array.from(on2Code),
    on2To: Int32Array.from(on2To),
  };
}

/** Compile once and share a work budget across all candidate paths in this filter. */
export function globFilter(glob: string, label = "glob"): (path: string) => boolean {
  if (glob.length > MAX_GLOB_LENGTH)
    throw new Error(`${label} exceeds ${MAX_GLOB_LENGTH} UTF-16 code units`);
  const { start, accept, size, nextA, nextB, onKind, onCode, onTo, on2Kind, on2Code, on2To } =
    compile(normalizeNfc(glob));
  const seen = new Uint32Array(size);
  const stack = new Int32Array(size);
  let current = new Int32Array(size);
  let next = new Int32Array(size);
  let round = 0;
  let remaining = MATCH_WORK_LIMIT;

  // Epsilon closure of `start` never changes across candidate paths.
  const initList: number[] = [];
  {
    let sp = 0;
    seen[start] = 1;
    stack[sp++] = start;
    while (sp > 0) {
      const state = stack[--sp]!;
      initList.push(state);
      const n1 = nextA[state]!;
      if (n1 !== -1 && seen[n1] !== 1) {
        seen[n1] = 1;
        stack[sp++] = n1;
      }
      const n2 = nextB[state]!;
      if (n2 !== -1 && seen[n2] !== 1) {
        seen[n2] = 1;
        stack[sp++] = n2;
      }
    }
  }
  const initStates = Int32Array.from(initList);
  const initLen = initStates.length;
  const initAccept = seen[accept] === 1;
  seen.fill(0);

  return (path) => {
    const text = normalizeNfc(path);
    const len = text.length;
    remaining -= 1 + path.length + size + 1 + initLen;
    if (remaining < 0)
      throw new GlobWorkLimitError(`${label} exceeded the matching work limit; narrow the pattern`);
    if (len === 0) return initAccept;
    let curLen = initLen;
    for (let i = 0; i < initLen; i++) current[i] = initStates[i]!;

    for (let index = 0; index < len; index++) {
      const code = text.charCodeAt(index);
      if (round === 0xffffffff) {
        seen.fill(0);
        round = 1;
      } else round++;
      const r = round;
      let sp = 0;
      let nextLen = 0;
      let hits = 0;
      for (let i = 0; i < curLen; i++) {
        const state = current[i]!;
        const k1 = onKind[state]!;
        if (k1 !== -1) {
          const ok =
            k1 === MATCH_LITERAL
              ? code === onCode[state]
              : k1 === MATCH_SEGMENT
                ? code !== SLASH
                : code !== 10 && code !== 13 && code !== 0x2028 && code !== 0x2029;
          if (ok) {
            hits++;
            const to = onTo[state]!;
            if (seen[to] !== r) {
              seen[to] = r;
              stack[sp++] = to;
            }
          }
          const k2 = on2Kind[state]!;
          if (k2 !== -1) {
            const ok2 =
              k2 === MATCH_LITERAL
                ? code === on2Code[state]
                : k2 === MATCH_SEGMENT
                  ? code !== SLASH
                  : code !== 10 && code !== 13 && code !== 0x2028 && code !== 0x2029;
            if (ok2) {
              hits++;
              const to = on2To[state]!;
              if (seen[to] !== r) {
                seen[to] = r;
                stack[sp++] = to;
              }
            }
          }
        }
      }
      while (sp > 0) {
        const state = stack[--sp]!;
        next[nextLen++] = state;
        const n1 = nextA[state]!;
        if (n1 !== -1 && seen[n1] !== r) {
          seen[n1] = r;
          stack[sp++] = n1;
        }
        const n2 = nextB[state]!;
        if (n2 !== -1 && seen[n2] !== r) {
          seen[n2] = r;
          stack[sp++] = n2;
        }
      }
      remaining -= curLen + hits + nextLen;
      if (remaining < 0)
        throw new GlobWorkLimitError(
          `${label} exceeded the matching work limit; narrow the pattern`,
        );
      if (nextLen === 0) return false;
      const swap = current;
      current = next;
      next = swap;
      curLen = nextLen;
    }
    return seen[accept] === round;
  };
}

/** The folder part of a glob before its first wildcard: `skills/*` gives `skills`. */
export function globBase(glob: string): string {
  const parts = glob.split("/");
  const fixed: string[] = [];
  for (const part of parts) {
    if (/[*?]/.test(part)) break;
    fixed.push(part);
  }
  return fixed.join("/");
}
