import { expect, expectTypeOf, it } from "vite-plus/test";
import { codexModelWith } from "skillrc/definitions";
import { manageTomlString, readToml } from "skillrc/io";

it("round-trips the root catalog path beside a nested key and a multi-line string", () => {
  const key = "model_catalog_json";
  const path = '/a "quoted" path/models.json';
  const original =
    '# local\r\nx = """\r\nmodel_catalog_json = "other"\r\n"""\r\n[mcp_servers.a]\r\nmodel_catalog_json = "mine"';
  const doc = readToml(original);
  const edit = manageTomlString(original, key, path, true, doc);
  if ("refused" in edit) throw new Error(edit.refused);
  expect(edit.doc).toEqual({ ...doc, [key]: path });
  expect(edit.doc).toStrictEqual(readToml(edit.text));
  const kept = manageTomlString(edit.text, key, path, true, edit.doc);
  if ("refused" in kept) throw new Error(kept.refused);
  expect(kept.doc).toBe(edit.doc);
  const removed = manageTomlString(edit.text, key, path, false, edit.doc);
  expect(removed).toStrictEqual({ text: original, doc });
  expect(edit.doc[key]).toBe(path);
  expect(manageTomlString(edit.text, key, "other", true)).toHaveProperty("refused");
  expect(manageTomlString(edit.text.replace(" = ", "="), key, path, false)).toHaveProperty(
    "refused",
  );
});

it("treats Object prototype names as ordinary TOML keys", () => {
  for (const key of ["constructor", "toString"]) {
    const text = `${key} = "models.json"\n`;
    expect(manageTomlString("", key, "models.json", true)).toEqual({
      text,
      doc: { [key]: "models.json" },
    });
    expect(manageTomlString(text, key, "other.json", true)).toHaveProperty("refused");
    expect(manageTomlString(text, key, "models.json", false)).toEqual({ text: "", doc: {} });
  }
});

it("keeps a leading TOML BOM in place when enabling and disabling", () => {
  const original = "\uFEFF# comment\r\n[other]\r\nx = 1";
  const key = "model_catalog_json";
  const edit = manageTomlString(original, key, "models.json", true);
  expect(edit).toMatchObject({ text: `\uFEFF${key} = "models.json"\r\n${original.slice(1)}` });
  if ("refused" in edit) throw new Error(edit.refused);
  expect(manageTomlString(edit.text, key, "models.json", true)).toEqual(edit);
  expect(manageTomlString(edit.text, key, "models.json", false)).toEqual({
    text: original,
    doc: readToml(original),
  });
});

it("handles an unrelated long TOML key on either side of the catalog path", () => {
  const key = "model_catalog_json";
  const value = "models.json";
  const other = `${"a".repeat(257)} = 1\n`;
  const line = `${key} = "${value}"\n`;
  expect(manageTomlString(other, key, value, true)).toMatchObject({ text: line + other });
  expect(manageTomlString(line + other, key, value, false)).toMatchObject({ text: other });
  expect(manageTomlString(other + line, key, value, false)).toMatchObject({ text: other });
  expect(manageTomlString(line + other, key, "other.json", true)).toHaveProperty("refused");
});

it("limits one model without changing its provider metadata or the source", () => {
  const model = {
    slug: "example",
    context_window: 272000,
    max_context_window: 872000,
    default_reasoning_level: "medium",
    supported_reasoning_levels: [{ effort: "high" }],
    support_verbosity: true,
  } as const;
  expect(codexModelWith(model, {})).toEqual(model);
  const edited = codexModelWith(model, {
    contextWindow: 271000,
    autoCompact: 230000,
    reasoning: "high",
    verbosity: "low",
    toolOutput: 8000,
  });
  expectTypeOf(edited.slug).toEqualTypeOf<"example">();
  expectTypeOf(edited.supported_reasoning_levels).toEqualTypeOf<
    typeof model.supported_reasoning_levels
  >();
  expectTypeOf(edited.context_window).toEqualTypeOf<number | null | undefined>();
  expectTypeOf(edited.default_reasoning_level).toEqualTypeOf<string | null | undefined>();
  expect(edited).toEqual({
    ...model,
    context_window: 271000,
    max_context_window: 271000,
    auto_compact_token_limit: 230000,
    default_reasoning_level: "high",
    default_verbosity: "low",
    truncation_policy: { mode: "tokens", limit: 8000 },
  });
  expect(model.context_window).toBe(272000);
  for (const invalid of [
    { contextWindow: 900000 },
    { autoCompact: 245000 },
    { toolOutput: -1 },
    { reasoning: "max" },
  ])
    expect(() => codexModelWith(model, invalid)).toThrow(RangeError);
});
