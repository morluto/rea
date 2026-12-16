import { describe, expect, it } from "vitest";

import {
  escapeDesktopEntryValue,
  execTakesFiles,
  expandDesktopExec,
  formatDesktopExec,
  parseDesktopEntry,
  replaceDesktopExec,
  tokenizeDesktopExec,
  unwrapDesktopCommand,
} from "./desktopEntry.js";
import { DESKTOP_LAUNCH_CASES } from "./desktopLaunchSyntax.fixture.js";

describe("parseDesktopEntry", () => {
  it("uses the last main-group declarations, including repeated groups and empty values", () => {
    const text = `[Desktop Entry]
Type=Link
Name=Earlier
Exec=old-app
Path=/old
Icon=old-icon
Categories=Old;
Terminal=false
[Desktop Action New]
Name=Action
Exec=action-app
[Desktop Entry]
Type=Application
Name=Current
Exec=current-app %F
Path=
Icon=current-icon
Categories=A\\;B;Current;
Terminal=true
`;
    expect(parseDesktopEntry(text)).toMatchObject({
      ok: true,
      value: {
        type: "Application",
        name: "Current",
        exec: "current-app %F",
        path: "",
        icon: "current-icon",
        categories: ["A;B", "Current"],
        terminal: true,
      },
    });
  });
  it("reads the main group and ignores localized keys and other groups", () => {
    const parsed = parseDesktopEntry(
      [
        "# comment",
        "[Desktop Entry]",
        "Type=Application",
        "Name[fr]=Bloc-notes",
        "Name=Mousepad",
        "Exec=mousepad %U",
        "Icon=org.xfce.mousepad",
        "Categories=Utility;TextEditor;GTK;",
        "MimeType=text/plain;",
        "Terminal=false",
        "[Desktop Action window]",
        "Name=New Window",
        "Exec=mousepad --new-window",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        type: "Application",
        name: "Mousepad",
        exec: "mousepad %U",
        try_exec: null,
        path: null,
        icon: "org.xfce.mousepad",
        startup_wm_class: null,
        categories: ["Utility", "TextEditor", "GTK"],
        mime_types: ["text/plain"],
        terminal: false,
        hidden: false,
      },
    });
  });

  it("undoes value escapes, keeping escaped semicolons inside list items", () => {
    const parsed = parseDesktopEntry(
      "[Desktop Entry]\nName=Two\\sWords\nCategories=A\\;B;C\n",
    );
    expect(parsed.ok && parsed.value.name).toBe("Two Words");
    expect(parsed.ok && parsed.value.categories).toEqual(["A;B", "C"]);
  });

  it("refuses text without a Desktop Entry group", () => {
    expect(parseDesktopEntry("[Other]\nName=x\n")).toEqual({
      ok: false,
      error: "missing_desktop_entry_group",
    });
  });

  it.each(["\u2028", "\u2029"])(
    "keeps Unicode separator %j inside string and list values",
    (separator) => {
      const parsed = parseDesktopEntry(
        `[Desktop Entry]\nType=Application\nName=${separator}Notes${separator}\nExec=notes --title "A${separator}B"\nCategories=Utility;A${separator}B;\n`,
      );
      expect(parsed).toMatchObject({
        ok: true,
        value: {
          name: `${separator}Notes${separator}`,
          exec: `notes --title "A${separator}B"`,
          categories: ["Utility", `A${separator}B`],
        },
      });
    },
  );
  it.each(["\u00a0", "\u3000", "\ufeff"])(
    "refuses a key indented with %j, which GLib keeps inside the key",
    (padding) => {
      const parsed = parseDesktopEntry(
        `[Desktop Entry]\nType=Application\n${padding}Name=Injected\n`,
      );
      expect(parsed).toMatchObject({
        ok: true,
        value: { name: null, malformed_line: 3 },
      });
    },
  );

  it.each(["\u00a0", "\u3000", "\ufeff"])(
    "does not read a %j line as a blank or a comment",
    (padding) => {
      const blank = parseDesktopEntry(
        `[Desktop Entry]\nType=Application\nName=Notes\n${padding}\n`,
      );
      expect(blank).toMatchObject({ ok: true, value: { malformed_line: 4 } });
      const comment = parseDesktopEntry(
        `[Desktop Entry]\nType=Application\nName=Notes\n${padding}# Hidden=true\n`,
      );
      expect(comment).toMatchObject({ ok: true, value: { malformed_line: 4 } });
    },
  );

  it("keeps accepting keys indented with ASCII spaces and tabs", () => {
    const parsed = parseDesktopEntry(
      "[Desktop Entry]\nType=Application\n \tName=Notes\n  Exec=notes\n \t # note\n",
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: { name: "Notes", exec: "notes" },
    });
    expect(parsed.ok && parsed.value).not.toHaveProperty("malformed_line");
  });
});

describe("tokenizeDesktopExec", () => {
  it("splits on spaces and honours quoted arguments and their escapes", () => {
    expect(
      tokenizeDesktopExec('"/opt/My App/run" --title "say \\"hi\\"" %F'),
    ).toEqual({
      ok: true,
      value: ["/opt/My App/run", "--title", 'say "hi"', "%F"],
    });
  });

  it("refuses an unterminated quote and an empty command", () => {
    expect(tokenizeDesktopExec('"open')).toEqual({
      ok: false,
      error: "unterminated_quote",
    });
    expect(tokenizeDesktopExec("   ")).toEqual({
      ok: false,
      error: "empty_command",
    });
  });
});

describe("formatDesktopExec", () => {
  it("round-trips arguments that contain spaces and quotes", () => {
    const exec = '"/opt/My App/run" --title "say \\"hi\\"" %F';
    const tokens = tokenizeDesktopExec(exec);
    if (!tokens.ok) throw new Error(tokens.error);
    expect(tokenizeDesktopExec(formatDesktopExec(tokens.value))).toEqual(
      tokens,
    );
  });

  it("escapes the desktop-entry value so a trailing backslash survives a second parse", () => {
    const program = "/opt/app\\dir\\";
    const quoted = 'say "hi"\\';
    const argv = [program, "--title", quoted, "%U"];
    // Command quoting doubles each backslash; the value layer doubles them
    // again, which is the form gio accepts. One fewer level leaves a trailing
    // backslash that escapes the closing quote.
    const escaped = String.raw`Exec="/opt/app\\\\dir\\\\" --title "say \\"hi\\"\\\\" %U`;
    const text = `[Desktop Entry]\nType=Application\nName=App\n${escaped}\n`;

    const parsed = parseDesktopEntry(text);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(tokenizeDesktopExec(parsed.value.exec ?? "")).toEqual({
      ok: true,
      value: argv,
    });
    expect(escapeDesktopEntryValue(formatDesktopExec(argv))).toBe(
      escaped.slice("Exec=".length),
    );

    const rewritten = replaceDesktopExec(
      text,
      formatDesktopExec([program, "--no-sandbox", "--title", quoted, "%U"]),
    );
    if (!rewritten.ok) throw new Error(rewritten.error);
    const again = parseDesktopEntry(rewritten.value);
    if (!again.ok) throw new Error(again.error);
    expect(tokenizeDesktopExec(again.value.exec ?? "")).toEqual({
      ok: true,
      value: [program, "--no-sandbox", "--title", quoted, "%U"],
    });
    expect(rewritten.value).toContain(
      String.raw`Exec="/opt/app\\\\dir\\\\" --no-sandbox --title "say \\"hi\\"\\\\" %U`,
    );
  });
});

describe("expandDesktopExec", () => {
  const context = { icon: "editor", name: "Editor", location: "/e.desktop" };

  it("drops standalone file codes, expands icon, name and location, and appends arguments", () => {
    expect(
      expandDesktopExec(
        ["editor", "%U", "%i", "--class=%c", "--from=%k", "100%%"],
        context,
        ["/home/ada/notes.txt"],
      ),
    ).toEqual({
      ok: true,
      value: [
        "editor",
        "--icon",
        "editor",
        "--class=Editor",
        "--from=/e.desktop",
        "100%",
        "/home/ada/notes.txt",
      ],
    });
  });

  it("leaves out %i when the entry has no icon", () => {
    expect(
      expandDesktopExec(["editor", "%i"], { ...context, icon: null }, []),
    ).toEqual({ ok: true, value: ["editor"] });
  });

  it("substitutes a file code inside a longer argument in place with the launch's first file", () => {
    expect(
      expandDesktopExec(["app", "--file=%u", "--verbose"], context, [
        "file:///home/u/doc.txt",
      ]),
    ).toEqual({
      ok: true,
      value: ["app", "--file=file:///home/u/doc.txt", "--verbose"],
    });
    expect(
      expandDesktopExec(["app", "--open=%f"], context, ["/d.txt"]),
    ).toEqual({ ok: true, value: ["app", "--open=/d.txt"] });
  });

  it("removes an embedded file code in place when the launch passes no file", () => {
    expect(expandDesktopExec(["app", "--file=%u"], context, [])).toEqual({
      ok: true,
      value: ["app", "--file="],
    });
  });

  it("substitutes a code inside a quoted Exec argument in place, as gio does", () => {
    const tokens = tokenizeDesktopExec('app "--file=%u"');
    if (!tokens.ok) throw new Error(tokens.error);
    expect(expandDesktopExec(tokens.value, context, ["file:///x"])).toEqual({
      ok: true,
      value: ["app", "--file=file:///x"],
    });
  });

  it("drops a standalone %f and lets the appended arguments take its place", () => {
    expect(
      expandDesktopExec(["app", "%f"], context, ["file:///home/u/doc.txt"]),
    ).toEqual({ ok: true, value: ["app", "file:///home/u/doc.txt"] });
    expect(expandDesktopExec(["app", "%f"], context, [])).toEqual({
      ok: true,
      value: ["app"],
    });
  });

  it("appends the arguments of an Exec without field codes", () => {
    expect(expandDesktopExec(["app", "--flag"], context, ["/d.txt"])).toEqual({
      ok: true,
      value: ["app", "--flag", "/d.txt"],
    });
  });

  it("drops arguments the deprecated codes leave empty and keeps a value around them", () => {
    expect(
      expandDesktopExec(
        [
          "app",
          "%d",
          "%D",
          "%n",
          "%N",
          "%v",
          "%m",
          "%d%d",
          "--keep=%d",
          "--keep=%v",
        ],
        context,
        [],
      ),
    ).toEqual({ ok: true, value: ["app", "--keep=", "--keep="] });
  });

  it("refuses a field code the specification does not list without processing the command line", () => {
    expect(expandDesktopExec(["app", "%q"], context, [])).toEqual({
      ok: false,
      error: { reason: "unknown_field_code", code: "%q" },
    });
    expect(
      expandDesktopExec(["app", "--code=%q", "rest"], context, []),
    ).toEqual({
      ok: false,
      error: { reason: "unknown_field_code", code: "%q" },
    });
  });

  it("reads an escaped percent as a literal, never as a field code", () => {
    expect(
      expandDesktopExec(["app", "--file=%%u", "50%%q"], context, ["x"]),
    ).toEqual({ ok: true, value: ["app", "--file=%u", "50%q", "x"] });
  });
});

describe("execTakesFiles", () => {
  it.each([
    ["app %f", true],
    ["app %F", true],
    ["app %u", true],
    ["app %U", true],
    ["app --file=%u", true],
    ["app --input=%f --verbose", true],
    ["app %i %c %k", false],
    ["app 100%%", false],
    ["app --file=%%u", false],
    ["app", false],
    ['"unterminated', false],
  ] as const)("reads Exec %j as taking files: %s", (exec, takes) => {
    expect(execTakesFiles(exec)).toBe(takes);
  });
});

describe("unwrapDesktopCommand", () => {
  it.each(DESKTOP_LAUNCH_CASES)(
    "reads $name from an authored Exec value",
    ({
      prefix,
      program,
      suffix,
      decodedProgram,
      environment,
      clear,
      unsets,
      chdir,
    }) => {
      const parsed = parseDesktopEntry(
        `[Desktop Entry]\nExec=${prefix}${program}${suffix}\n`,
      );
      if (!parsed.ok) throw new Error(parsed.error);
      const tokens = tokenizeDesktopExec(parsed.value.exec ?? "");
      if (!tokens.ok) throw new Error(tokens.error);
      const command = unwrapDesktopCommand(tokens.value);
      expect(command.kind).toBe("direct");
      expect(command.program).toBe(decodedProgram);
      expect(tokens.value[command.index]).toBe(decodedProgram);
      expect(command.argumentIndex).toBe(command.index + 1);
      expect(command.environment).toEqual(environment);
      expect(command.clearEnvironment).toBe(clear);
      expect(command.unsetEnvironment).toEqual(unsets);
      expect(command.invalidUnset).toBeUndefined();
      expect(command.chdir).toEqual(chdir);
    },
  );
  it("keeps env assignments as the program's environment", () => {
    expect(
      unwrapDesktopCommand([
        "env",
        "BAMF_DESKTOP_FILE_HINT=/x.desktop",
        "PATH=/opt/notes/bin:/usr/bin",
        "PATH=/opt/notes/bin",
        "notes",
      ]),
    ).toEqual({
      kind: "direct",
      program: "notes",
      index: 4,
      argumentIndex: 5,
      environment: {
        BAMF_DESKTOP_FILE_HINT: "/x.desktop",
        PATH: "/opt/notes/bin",
      },
    });
    expect(
      Object.entries(
        unwrapDesktopCommand(["env", "__proto__=x", "notes"]).environment,
      ),
    ).toEqual([["__proto__", "x"]]);
  });

  it("recognises flatpak launchers and their application id", () => {
    expect(
      unwrapDesktopCommand([
        "/usr/bin/flatpak",
        "run",
        "--branch=stable",
        "--command=joplin",
        "net.cozic.joplin_desktop",
        "@@u",
        "@@",
      ]),
    ).toEqual({
      kind: "flatpak",
      program: "/usr/bin/flatpak",
      index: 0,
      argumentIndex: 5,
      environment: {},
      application_id: "net.cozic.joplin_desktop",
    });
  });

  it.each([
    [["--branch", "stable", "org.example.Notes"]],
    [["--filesystem", "home", "-d", "--command", "notes", "org.example.Notes"]],
    [["--user", "org.example.Notes//beta", "--new"]],
    [["--", "org.example.Notes/x86_64/stable"]],
  ])(
    "reads the flatpak application id after option values: %j",
    (arguments_) => {
      expect(unwrapDesktopCommand(["flatpak", "run", ...arguments_])).toEqual(
        expect.objectContaining({
          kind: "flatpak",
          application_id: "org.example.Notes",
        }),
      );
    },
  );

  it("leaves the flatpak application id unknown when no operand names one", () => {
    expect(
      unwrapDesktopCommand(["flatpak", "run", "--branch", "stable"]),
    ).toMatchObject({ kind: "flatpak", application_id: null });
  });
});

it.each([
  ["1", true],
  ["0", false],
  ["\f1\t", true],
  ["1\r ", true],
  ["1\u00a0", false],
  ["1\v", false],
  ["true\u2028", false],
  [String.raw`1\s`, false],
] as const)("reads GLib's terminal flag %j as %s", (flag, terminal) => {
  expect(
    parseDesktopEntry(
      `[Desktop Entry]\nName=Editor\nType=Application\nExec=editor\nTerminal=${flag}\n`,
    ),
  ).toMatchObject({ ok: true, value: { terminal } });
});
