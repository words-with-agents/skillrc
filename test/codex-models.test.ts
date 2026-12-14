import { expect, it } from "vite-plus/test";
import { codexModelWith } from "skillrc/definitions";
import { manageTomlString, readToml } from "skillrc/io";

it("round-trips the root catalog path beside a nested key and a multi-line string", () => {
  const key = "model_catalog_json";
  const path = '/a "quoted" path/models.json';
  const original =
    '# local\r\nx = """\r\nmodel_catalog_json = "other"\r\n"""\r\n[mcp_servers.a]\r\nmodel_catalog_json = "mine"';
  const edit = manageTomlString(original, key, path, true);
  if ("refused" in edit) throw new Error(edit.refused);
  expect(readToml(edit.text)).toEqual({ ...readToml(original), [key]: path });
  expect(manageTomlString(edit.text, key, path, true)).toEqual(edit);
  expect(manageTomlString(edit.text, key, path, false)).toEqual({ text: original });
  expect(manageTomlString(edit.text, key, "other", true)).toHaveProperty("refused");
  expect(manageTomlString(edit.text.replace(" = ", "="), key, path, false)).toHaveProperty(
    "refused",
  );
});

it("limits one model without changing its provider metadata or the source", () => {
  const model = {
    slug: "example",
    context_window: 272000,
    max_context_window: 872000,
    supported_reasoning_levels: [{ effort: "high" }],
    support_verbosity: true,
  };
  expect(codexModelWith(model, {})).toEqual(model);
  expect(
    codexModelWith(model, {
      contextWindow: 271000,
      autoCompact: 230000,
      reasoning: "high",
      verbosity: "low",
      toolOutput: 8000,
    }),
  ).toEqual({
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
