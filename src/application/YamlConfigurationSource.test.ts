import { describe, expect, it } from "vitest";

import {
  editGooseConfigurationYaml,
  parseGooseConfigurationYaml,
  stringifyGooseConfigurationYaml,
} from "./GooseConfigurationYaml.js";
import {
  editHermesConfigurationYaml,
  parseHermesConfigurationYaml,
  stringifyHermesConfigurationYaml,
} from "./HermesConfigurationYaml.js";

describe.each([
  {
    client: "Hermes",
    section: "mcp_servers",
    edit: editHermesConfigurationYaml,
    parse: parseHermesConfigurationYaml,
    stringify: stringifyHermesConfigurationYaml,
  },
  {
    client: "Goose",
    section: "extensions",
    edit: editGooseConfigurationYaml,
    parse: parseGooseConfigurationYaml,
    stringify: stringifyGooseConfigurationYaml,
  },
])("$client YAML strings", ({ section, edit, parse, stringify }) => {
  it.each([
    {
      style: "double-quoted",
      source:
        'prompt: "Always answer in Chinese.\\n \\nPreserve user preferences." # personal\n',
      prompt: "Always answer in Chinese.\n \nPreserve user preferences.",
    },
    {
      style: "folded",
      source:
        "prompt: >- # personal\n  Example:\n    print(42)\n    \n  Explain the output.\n",
      prompt: "Example:\n  print(42)\n  \nExplain the output.",
    },
    {
      style: "commented empty literal",
      source: "prompt: |- # personal\n",
      prompt: "",
    },
    {
      style: "commented empty folded",
      source: "prompt: > # personal\n",
      prompt: "",
    },
    {
      style: "explicitly indented",
      source: "prompt: |2- # personal\n    \t\n",
      prompt: "  \t",
    },
  ])(
    "preserves $style prompt text through setup and removal",
    ({ source, prompt }) => {
      const path = [section, "rea"];
      const other = "summary: >-\n  Other prompt\n";
      const added = edit(source + other, path, { enabled: true });
      for (const text of [added, edit(added, path, undefined)]) {
        expect(parse(text)).toMatchObject({ prompt });
        expect(text).toContain("# personal");
        expect(text).toContain(other);
      }
    },
  );

  it("preserves spaces and tabs when a new value contains only blank lines", () => {
    const settings = { separator: "\n \n", indent: "\t\n \n" };
    expect(parse(stringify(settings))).toEqual(settings);
  });

  it("escapes controls and line separators in keys and values on creation and edit", () => {
    const settings = {
      "a\u0085b": "A\u007f\u009b31m\u2028B\u2029\ufffe\uffff",
    };
    const source =
      'settings: {"a\\Nb": "A\\x7f\\x9b31m\\LB\\P\\ufffe\\uffff"}\n';
    for (const text of [
      stringify({ settings }),
      edit(source, [section, "rea"], { enabled: true }),
    ]) {
      expect(text).not.toMatch(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/u);
      expect(parse(text)).toMatchObject({ settings });
    }
  });
});
