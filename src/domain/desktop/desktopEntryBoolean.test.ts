import { expect, it } from "vitest";

import { parseDesktopEntry } from "./desktopEntry.js";

it.each(["Hidden", "Terminal"])(
  "reports an unrecognized %s boolean spelling as a malformed line",
  (key) => {
    const entry = parseDesktopEntry(
      `[Desktop Entry]\nType=Application\nName=Example\n${key}=yes\n`,
    );
    expect(entry).toMatchObject({
      ok: true,
      value: {
        malformed_line: 4,
        terminal: false,
        hidden: key === "Hidden" ? null : false,
      },
    });
  },
);

it.each(["true", "false", "1", "0", "  true\t", "0\r "])(
  "keeps the accepted boolean spelling %j valid",
  (value) => {
    const entry = parseDesktopEntry(
      `[Desktop Entry]\nType=Application\nName=Example\nTerminal=${value}\nHidden=${value}\n`,
    );
    expect(entry).toMatchObject({ ok: true });
    expect(entry.ok && entry.value).not.toHaveProperty("malformed_line");
  },
);

it("ignores an invalid boolean in a localized key", () => {
  const entry = parseDesktopEntry(
    "[Desktop Entry]\nType=Application\nName=Example\nTerminal[fr]=yes\n",
  );
  expect(entry).toMatchObject({ ok: true });
  expect(entry.ok && entry.value).not.toHaveProperty("malformed_line");
});
