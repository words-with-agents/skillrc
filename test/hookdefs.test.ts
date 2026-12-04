import { describe, expect, it } from "vite-plus/test";
import {
  claudePluginFiles,
  codexHooksWith,
  grokHookFiles,
  grokHookName,
  hookMark,
  HookFileError,
  type HookEvents,
  parseHookFile,
} from "../src/definitions/index.ts";
import type { Places } from "../src/io/index.ts";
import { places } from "./places.ts";

const HOOK_MARK = hookMark(places());

const hooksFile = (hooks: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ...extra, hooks });

const command = (text: string) => ({ type: "command", command: text });

const FORMAT: HookEvents = {
  PostToolUse: [
    { matcher: "Edit|Write", hooks: [{ type: "command", command: "fmt", timeout: 30 }] },
  ],
};
const LOG: HookEvents = { SessionStart: [{ hooks: [command("log-start")] }] };

describe("parseHookFile", () => {
  it("reads each agent's own format", () => {
    expect(parseHookFile("claude-code", hooksFile(FORMAT, { description: "mine" }))).toEqual(
      FORMAT,
    );
    expect(parseHookFile("codex", hooksFile(FORMAT))).toEqual(FORMAT);
    expect(
      parseHookFile(
        "grok",
        hooksFile({
          PreToolUse: [
            {
              matcher: ["Bash", "Edit"],
              hooks: [command("guard"), { type: "http", url: "https://x" }],
            },
          ],
        }),
      ),
    ).toEqual({
      PreToolUse: [
        {
          matcher: ["Bash", "Edit"],
          hooks: [command("guard"), { type: "http", url: "https://x" }],
        },
      ],
    });
    expect(
      parseHookFile(
        "claude-code",
        hooksFile({
          Stop: [{ hooks: [{ type: "prompt", prompt: "Done? $ARGUMENTS", timeout: 30 }] }],
        }),
      ).Stop,
    ).toHaveLength(1);
  });

  it("reads Gemini CLI's groups and Cursor's flat scripts", () => {
    const gemini = {
      BeforeTool: [
        {
          matcher: "write_file|replace",
          sequential: true,
          hooks: [{ ...command("guard"), name: "guard", timeout: 5000, env: { A: "1" } }],
        },
      ],
      SessionStart: [{ hooks: [command("hello")] }],
    };
    expect(parseHookFile("gemini-cli", hooksFile(gemini))).toEqual(gemini);
    const cursor = {
      preToolUse: [
        { command: "./guard.sh", matcher: "Shell", timeout: 30, failClosed: true },
        { type: "prompt", prompt: "Is this safe?", model: "fast" },
      ],
      stop: [{ command: "./again.sh", loop_limit: null }],
    };
    expect(parseHookFile("cursor", hooksFile(cursor, { version: 1 }))).toEqual(cursor);
  });

  it("rejects Gemini CLI and Cursor files with a message naming the mistake", () => {
    const cases: Array<[Parameters<typeof parseHookFile>[0], string, string]> = [
      ["gemini-cli", hooksFile({ PreToolUse: [] }), `has event "PreToolUse", which gemini-cli`],
      [
        "gemini-cli",
        hooksFile({ BeforeTool: [{ hooks: [{ command: "x" }] }] }),
        `hooks.BeforeTool[0].hooks[0] has a type that isn't one of "command"`,
      ],
      [
        "gemini-cli",
        hooksFile({ BeforeTool: [{ hooks: [{ ...command("x"), timeout: 0 }] }] }),
        `that isn't a number of milliseconds`,
      ],
      [
        "gemini-cli",
        hooksFile({ BeforeTool: [{ sequential: "yes", hooks: [command("x")] }] }),
        `has "sequential" that isn't true or false`,
      ],
      [
        "gemini-cli",
        hooksFile({ BeforeTool: [{ when: "x", hooks: [command("x")] }] }),
        `a matcher group has "matcher", "sequential" and "hooks"`,
      ],
      [
        "cursor",
        hooksFile({ PreToolUse: [] }),
        `has event "PreToolUse", which cursor doesn't fire`,
      ],
      [
        "cursor",
        hooksFile({ stop: [{ hooks: [command("x")] }] }),
        `hooks.stop[0] has "hooks", which a "command" hook doesn't take here`,
      ],
      ["cursor", hooksFile({ stop: [{ matcher: "(" }] }), `needs "command", a non-empty string`],
      ["cursor", hooksFile({ stop: [{ command: "x", matcher: "(" }] }), `that isn't a regex`],
      ["cursor", hooksFile({ stop: [{ type: "prompt", prompt: "p", model: "" }] }), `"model"`],
      [
        "cursor",
        hooksFile({ stop: [{ command: "x", loop_limit: 0 }] }),
        `"loop_limit" that isn't a positive integer or null`,
      ],
      ["cursor", hooksFile({ stop: [{ command: "x", failClosed: 1 }] }), `"failClosed"`],
      ["cursor", hooksFile({}, { version: "1" }), `has "version" that isn't a positive integer`],
      ["cursor", hooksFile({}, { description: "x" }), `cursor takes "hooks", "version"`],
    ];
    for (const [agent, text, message] of cases) {
      expect(() => parseHookFile(agent, text, "hooks.json"), `${agent} ${text}`).toThrow(
        HookFileError,
      );
      expect(() => parseHookFile(agent, text, "hooks.json"), `${agent} ${text}`).toThrow(message);
    }
  });

  it("rejects invalid files with a message naming the mistake", () => {
    const cases: Array<[Parameters<typeof parseHookFile>[0], string, string]> = [
      ["claude-code", "{", "hooks.json is not valid JSON"],
      [
        "claude-code",
        JSON.stringify(FORMAT),
        `hooks.json must be an object with a "hooks" object of events`,
      ],
      [
        "claude-code",
        hooksFile({ PreTooluse: [] }),
        `hooks.json has event "PreTooluse", which claude-code doesn't fire`,
      ],
      [
        "codex",
        hooksFile({ TaskCreated: [] }),
        `has event "TaskCreated", which codex doesn't fire`,
      ],
      [
        "codex",
        hooksFile({}, { version: 1 }),
        `has "version" at the top; codex takes "hooks", "description"`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), timeout: 1.5 }] }] }),
        `hooks.Stop[0].hooks[0] has "timeout" that isn't whole seconds`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), onFailure: "fail" }] }] }),
        `hooks.Stop[0].hooks[0] has "onFailure" that isn't "continue" or "block"`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), async: "yes" }] }] }),
        `hooks.Stop[0].hooks[0] has "async" that isn't true or false`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), commandWindows: ["x"] }] }] }),
        `hooks.Stop[0].hooks[0] has "commandWindows" that isn't a string`,
      ],
      [
        "codex",
        hooksFile({
          Stop: [{ hooks: [{ type: "mcp_tool", server: "s", tool: "t", input: "x" }] }],
        }),
        `hooks.Stop[0].hooks[0] has "input" that isn't an object TOML can hold`,
      ],
      [
        "codex",
        hooksFile({
          Stop: [{ hooks: [{ type: "mcp_tool", server: "s", tool: "t", input: { a: [null] } }] }],
        }),
        `hooks.Stop[0].hooks[0] has "input" that isn't an object TOML can hold`,
      ],
      [
        "codex",
        hooksFile({
          Stop: [{ hooks: [{ ...command("x"), commandWindows: "a", command_windows: "b" }] }],
        }),
        `hooks.Stop[0].hooks[0] has both "commandWindows" and "command_windows"; keep one`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), additionalContextLimit: -1 }] }] }),
        `hooks.Stop[0].hooks[0] has "additionalContextLimit" that isn't a whole number from 0`,
      ],
      [
        "grok",
        hooksFile({}, { description: "x" }),
        `has "description" at the top; grok takes "hooks"`,
      ],
      ["claude-code", hooksFile({ Stop: {} }), "hooks.Stop must be a list of matcher groups"],
      [
        "claude-code",
        hooksFile({ Stop: [{ hooks: [] }] }),
        `hooks.Stop[0] needs "hooks", a non-empty list`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ matcher: ["a"], hooks: [command("x")] }] }),
        `hooks.Stop[0] has a "matcher" that isn't a string`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ hooks: [{ type: "command" }] }] }),
        `hooks.Stop[0].hooks[0] needs "command", a non-empty string`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ hooks: [{ type: "shell", command: "x" }] }] }),
        `hooks.Stop[0].hooks[0] has a type that isn't one of "command", "http", "mcp_tool", "prompt", "agent"`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ type: "prompt", prompt: "x" }] }] }),
        `has a type that isn't one of "command", "mcp_tool"`,
      ],
      [
        "codex",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), timeoutSec: 5 }] }] }),
        `has "timeoutSec", which a "command" hook doesn't take here`,
      ],
      [
        "grok",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), statusMessage: "hi" }] }] }),
        `has "statusMessage", which a "command" hook doesn't take here`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), timeout: "10" }] }] }),
        `has "timeout" that isn't a number of seconds`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), timeout: 0 }] }] }),
        `has "timeout" that isn't a number of seconds`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ hooks: [{ ...command("x"), args: "a b" }] }] }),
        `has "args" that isn't a list of strings`,
      ],
      [
        "claude-code",
        hooksFile({ Stop: [{ when: "x", hooks: [command("x")] }] }),
        `hooks.Stop[0] has "when"; a matcher group has "matcher" and "hooks"`,
      ],
    ];
    for (const [agent, text, message] of cases) {
      expect(() => parseHookFile(agent, text, "hooks.json"), `${agent} ${text}`).toThrow(
        HookFileError,
      );
      expect(() => parseHookFile(agent, text, "hooks.json"), `${agent} ${text}`).toThrow(message);
    }
    expect(
      parseHookFile("grok", hooksFile({ Stop: [{ hooks: [{ ...command("x"), timeout: 0 }] }] }))
        .Stop,
    ).toHaveLength(1);
  });
});

describe("claudePluginFiles", () => {
  it("writes the plugin manifest and one hooks.json with every definition, in name order", () => {
    const files = claudePluginFiles(places(), {
      log: LOG,
      format: FORMAT,
      late: { SessionStart: [{ hooks: [command("late")] }] },
    });
    expect(Object.keys(files).sort()).toEqual([".claude-plugin/plugin.json", "hooks/hooks.json"]);
    expect(JSON.parse(files[".claude-plugin/plugin.json"]!)).toEqual({
      name: "fleetrc",
      version: "1.0.0",
      description: "Hooks that fleetrc syncs from your manifest. fleetrc rewrites this folder.",
      author: { name: "fleetrc" },
      license: "MIT",
    });
    expect(JSON.parse(files["hooks/hooks.json"]!)).toEqual({
      description: "fleetrc: format, late, log",
      hooks: {
        PostToolUse: FORMAT.PostToolUse,
        SessionStart: [{ hooks: [command("late")] }, { hooks: [command("log-start")] }],
      },
    });
    expect(files["hooks/hooks.json"]!.endsWith("}\n")).toBe(true);
  });

  it("writes nothing when there are no Claude Code hooks, so the folder goes", () => {
    expect(claudePluginFiles(places(), {})).toEqual({});
  });
});

describe("grokHookFiles", () => {
  it("writes one owned file per definition", () => {
    expect(grokHookFiles(places(), { log: LOG, format: FORMAT })).toEqual({
      "fleetrc-format.json": `${JSON.stringify({ hooks: FORMAT }, null, 2)}\n`,
      "fleetrc-log.json": `${JSON.stringify({ hooks: LOG }, null, 2)}\n`,
    });
    expect(grokHookName(places(), "fleetrc-log.json")).toBe("log");
    expect(grokHookName(places(), "session-start.json")).toBeUndefined();
  });

  it("refuses a name that can't be a file name", () => {
    expect(() => grokHookFiles(places(), { "a/b": LOG })).toThrow(
      'Hook definition "a/b" contains a slash',
    );
  });
});

describe("another program's hooks", () => {
  const other: Places = {
    program: "deskhooks",
    state: "/nowhere/state",
    config: "/nowhere/config",
  };

  it("carry its name in the plugin, Grok's files and Codex's mark, never fleetrc's", () => {
    const plugin = claudePluginFiles(other, { log: LOG });
    expect(JSON.parse(plugin[".claude-plugin/plugin.json"]!)).toMatchObject({
      name: "deskhooks",
      author: { name: "deskhooks" },
    });
    expect(Object.keys(grokHookFiles(other, { log: LOG }))).toEqual(["deskhooks-log.json"]);
    expect(grokHookName(other, "deskhooks-log.json")).toBe("log");
    expect(grokHookName(other, "fleetrc-log.json")).toBeUndefined();
    expect(grokHookName(other, "deskhooks-.json")).toBeUndefined();
    const codex = codexHooksWith(other, undefined, { log: LOG });
    expect((codex.file.hooks as HookEvents).SessionStart![0]).toEqual({
      "x-hook-owner:deskhooks": "log",
      ...LOG.SessionStart![0],
    });
    expect(JSON.stringify([plugin, codex.file])).not.toContain("fleetrc");
  });

  it.each(["hooks", "matcher"])("keeps owned slots stable for a program named %s", (program) => {
    const at = { ...other, program };
    const first = codexHooksWith(at, undefined, { format: FORMAT });
    expect(first.slots).toEqual([{ name: "format", event: "PostToolUse", index: 0 }]);
    const again = codexHooksWith(at, first.file, { format: FORMAT });
    expect(again.file).toEqual(first.file);
    expect(again.slots).toEqual(first.slots);
    expect(again.review).toEqual([]);
  });
});

describe("codexHooksWith", () => {
  const user = (text: string, matcher?: string) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [command(text)],
  });
  const fleetSessionHook = user(
    'test -x "$HOME/.local/state/fleetrc/bin/fleetrc" && "$HOME/.local/state/fleetrc/bin/fleetrc" hook run codex 2>/dev/null; true',
  );

  it("appends to a missing file and marks the groups", () => {
    const result = codexHooksWith(places(), undefined, { log: LOG });
    expect(result.file).toEqual({
      hooks: { SessionStart: [{ [HOOK_MARK]: "log", ...LOG.SessionStart![0] }] },
    });
    expect(result.changed).toBe(true);
    expect(result.slots).toEqual([{ name: "log", event: "SessionStart", index: 0 }]);
    expect(result.review).toEqual(result.slots);
  });

  it("never moves an existing slot", () => {
    const current = {
      description: "mine",
      hooks: {
        SessionStart: [fleetSessionHook, user("echo hi")],
        PreToolUse: [user("guard", "Bash")],
      },
    };
    const first = codexHooksWith(places(), current, { log: LOG, format: FORMAT });
    const after = first.file.hooks as Record<string, unknown[]>;
    expect(first.file.description).toBe("mine");
    expect(after.SessionStart!.slice(0, 2)).toEqual(current.hooks.SessionStart);
    expect(after.SessionStart![2]).toEqual({ [HOOK_MARK]: "log", ...LOG.SessionStart![0] });
    expect(after.PreToolUse).toEqual(current.hooks.PreToolUse);
    expect(after.PostToolUse).toEqual([{ [HOOK_MARK]: "format", ...FORMAT.PostToolUse![0] }]);

    // A user adds a group after ours; then ours changes, and then goes.
    after.SessionStart!.push(user("later"));
    const changed = codexHooksWith(places(), first.file, {
      log: { SessionStart: [{ hooks: [command("log-v2")] }] },
      format: FORMAT,
    });
    const changedHooks = changed.file.hooks as Record<string, unknown[]>;
    expect(changedHooks.SessionStart!.map((group) => JSON.stringify(group))).toEqual([
      JSON.stringify(fleetSessionHook),
      JSON.stringify(user("echo hi")),
      JSON.stringify({ [HOOK_MARK]: "log", hooks: [command("log-v2")] }),
      JSON.stringify(user("later")),
    ]);
    expect(changed.review).toEqual([{ name: "log", event: "SessionStart", index: 2 }]);

    const removed = codexHooksWith(places(), changed.file, { format: FORMAT });
    const removedHooks = removed.file.hooks as Record<string, unknown[]>;
    expect(removedHooks.SessionStart![2]).toEqual({ [HOOK_MARK]: "", hooks: [] });
    expect(removedHooks.SessionStart![3]).toEqual(user("later"));
    expect(removed.review).toEqual([]);

    // A new group takes the free slot instead of going to the end.
    const reused = codexHooksWith(places(), removed.file, { format: FORMAT, log: LOG });
    expect((reused.file.hooks as Record<string, unknown[]>).SessionStart![2]).toEqual({
      [HOOK_MARK]: "log",
      ...LOG.SessionStart![0],
    });
    expect(reused.review).toEqual([{ name: "log", event: "SessionStart", index: 2 }]);
  });

  it("drops trailing slots and events it emptied, and changes nothing when nothing changed", () => {
    const first = codexHooksWith(
      places(),
      { hooks: { SessionStart: [user("echo hi")] } },
      { log: LOG, format: FORMAT },
    );
    const again = codexHooksWith(places(), first.file, { log: LOG, format: FORMAT });
    expect(again.changed).toBe(false);
    expect(again.review).toEqual([]);
    expect(again.slots).toEqual(first.slots);

    const gone = codexHooksWith(places(), first.file, {});
    expect(gone.file).toEqual({ hooks: { SessionStart: [user("echo hi")] } });
    expect(gone.changed).toBe(true);
    expect(gone.slots).toEqual([]);

    expect(codexHooksWith(places(), undefined, {})).toEqual({
      file: {},
      changed: false,
      slots: [],
      review: [],
    });
  });

  it("replaces each definition's groups by their place among its own", () => {
    const two: HookEvents = {
      SessionStart: [{ hooks: [command("a")] }, { hooks: [command("b")] }],
    };
    const first = codexHooksWith(places(), { hooks: { SessionStart: [user("x")] } }, { two });
    const first2 = first.file.hooks as Record<string, unknown[]>;
    first2.SessionStart!.splice(2, 0, user("between"));
    const next = codexHooksWith(places(), first.file, {
      two: { SessionStart: [{ hooks: [command("a")] }] },
    });
    expect((next.file.hooks as Record<string, unknown[]>).SessionStart).toEqual([
      user("x"),
      { [HOOK_MARK]: "two", hooks: [command("a")] },
      user("between"),
    ]);
  });

  it("never fills a placeholder before a definition's own groups", () => {
    const two: HookEvents = {
      SessionStart: [{ hooks: [command("a")] }, { hooks: [command("b")] }],
    };
    // A placeholder left by another definition sits before `two`'s groups.
    const start = {
      hooks: {
        SessionStart: [
          { [HOOK_MARK]: "", hooks: [] },
          { [HOOK_MARK]: "two", hooks: [command("a")] },
          { [HOOK_MARK]: "two", hooks: [command("b")] },
          user("mine"),
        ],
      },
    };
    const three = { SessionStart: [...two.SessionStart!, { hooks: [command("c")] }] };
    const next = codexHooksWith(places(), start, { two: three });
    expect((next.file.hooks as Record<string, unknown[]>).SessionStart).toEqual([
      { [HOOK_MARK]: "", hooks: [] },
      { [HOOK_MARK]: "two", hooks: [command("a")] },
      { [HOOK_MARK]: "two", hooks: [command("b")] },
      user("mine"),
      { [HOOK_MARK]: "two", hooks: [command("c")] },
    ]);
  });

  it("refuses a file that isn't a hooks file", () => {
    expect(() => codexHooksWith(places(), [], {})).toThrow(HookFileError);
    expect(() => codexHooksWith(places(), { hooks: { SessionStart: {} } }, { log: LOG })).toThrow(
      `Codex's hooks.json has "SessionStart" that isn't a list of groups`,
    );
  });
});
