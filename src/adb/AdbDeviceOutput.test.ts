import { describe, expect, it } from "vitest";

import {
  parseAdbDevicesOutput,
  parseGetpropOutput,
  parsePackageListOutput,
  parsePmPathOutput,
  splitScreencapOutput,
} from "./AdbDeviceOutput.js";

describe("parseAdbDevicesOutput", () => {
  it("parses emulator, USB, and network devices with their metadata", () => {
    const output = [
      "List of devices attached",
      "emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1",
      "07ef9c2a              device usb:1-1 product:raven model:Pixel_6_Pro device:raven transport_id:2",
      "192.168.1.42:5555     device product:mock model:mock transport_id:3",
      "",
    ].join("\n");
    const { devices, unparsedLines, daemonStarted } =
      parseAdbDevicesOutput(output);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(daemonStarted).toBe(false);
    expect(devices).toEqual([
      {
        serial: "emulator-5554",
        state: "device",
        transport: "tcp",
        product: "sdk_gphone64_x86_64",
        model: "sdk_gphone64_x86_64",
        device: "emu64xa",
        transport_identity: {
          status: "reported",
          decimal: "1",
          source_token: "1",
          source_line:
            "emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1",
        },
        kind: "emulator",
        kind_basis: "emulator_serial_prefix",
      },
      {
        serial: "07ef9c2a",
        state: "device",
        transport: "usb",
        product: "raven",
        model: "Pixel_6_Pro",
        device: "raven",
        transport_identity: {
          status: "reported",
          decimal: "2",
          source_token: "2",
          source_line:
            "07ef9c2a              device usb:1-1 product:raven model:Pixel_6_Pro device:raven transport_id:2",
        },
        kind: "physical",
        kind_basis: "usb_transport",
      },
      {
        serial: "192.168.1.42:5555",
        state: "device",
        transport: "tcp",
        product: "mock",
        model: "mock",
        device: null,
        transport_identity: {
          status: "reported",
          decimal: "3",
          source_token: "3",
          source_line:
            "192.168.1.42:5555     device product:mock model:mock transport_id:3",
        },
        kind: "unknown",
        kind_basis: "none",
      },
    ]);
  });

  it("classifies adb mDNS wireless serials as TCP without treating them as USB", () => {
    const output = [
      "List of devices attached",
      "adb-8c4f2a1b4e5d6f70-AbCdEf._adb-tls-connect._tcp device product:cheetah model:Pixel_7_Pro device:cheetah transport_id:4",
      "phone._adb._tcp       device transport_id:5",
      "not-a-service._tcp    device transport_id:6",
      "adb-wired._adb-tls-connect._tcp device usb:1-1 product:raven model:Pixel_6 device:raven transport_id:7",
      "",
    ].join("\n");
    const { devices, unparsedLines } = parseAdbDevicesOutput(output);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(
      devices.map(({ serial, transport, kind, kind_basis }) => ({
        serial,
        transport,
        kind,
        kind_basis,
      })),
    ).toEqual([
      {
        serial: "adb-8c4f2a1b4e5d6f70-AbCdEf._adb-tls-connect._tcp",
        transport: "tcp",
        kind: "unknown",
        kind_basis: "none",
      },
      {
        serial: "phone._adb._tcp",
        transport: "tcp",
        kind: "unknown",
        kind_basis: "none",
      },
      {
        serial: "not-a-service._tcp",
        transport: "unknown",
        kind: "unknown",
        kind_basis: "none",
      },
      {
        serial: "adb-wired._adb-tls-connect._tcp",
        transport: "usb",
        kind: "physical",
        kind_basis: "usb_transport",
      },
    ]);
  });
});

it("reads a renamed mDNS instance with spaces as one serial beside other transports", () => {
  const lines = [
    "192.0.2.42:5555        device product:kara model:AFTKA device:kara transport_id:17",
    "adb-R52PBERWOI2-n5VvgJ (3)._adb-tls-connect._tcp device product:gts9uwifixx model:SM_X910 device:gts9uwifi transport_id:8",
    "adb-R5PFD4H32S0-41WJ0t (2)._adb-tls-connect._tcp device product:b0quew model:SM_S908U1 device:b0q transport_id:160",
    "adb-R59GRUR6TCP-SMdhvb._adb-tls-connect._tcp device product:gta4lwifixx model:SM_T500 device:gta4lwifi transport_id:7",
    "adb-LMN222OPQ33-Ab12Cd (2)._adb-tls-connect._tcp unauthorized transport_id:9",
    "adb-LMN222OPQ33-Ab12Cd (2)._adb-tls-connect._tcp\toffline",
  ];
  const { devices, unparsedLines } = parseAdbDevicesOutput(
    ["List of devices attached", ...lines, ""].join("\n"),
  );
  expect(unparsedLines).toEqual({ sample: [], total: 0 });
  expect(
    devices.map(
      ({ serial, state, transport, product, model, device, kind }) => ({
        serial,
        state,
        transport,
        product,
        model,
        device,
        kind,
      }),
    ),
  ).toEqual([
    {
      serial: "192.0.2.42:5555",
      state: "device",
      transport: "tcp",
      product: "kara",
      model: "AFTKA",
      device: "kara",
      kind: "unknown",
    },
    {
      serial: "adb-R52PBERWOI2-n5VvgJ (3)._adb-tls-connect._tcp",
      state: "device",
      transport: "tcp",
      product: "gts9uwifixx",
      model: "SM_X910",
      device: "gts9uwifi",
      kind: "unknown",
    },
    {
      serial: "adb-R5PFD4H32S0-41WJ0t (2)._adb-tls-connect._tcp",
      state: "device",
      transport: "tcp",
      product: "b0quew",
      model: "SM_S908U1",
      device: "b0q",
      kind: "unknown",
    },
    {
      serial: "adb-R59GRUR6TCP-SMdhvb._adb-tls-connect._tcp",
      state: "device",
      transport: "tcp",
      product: "gta4lwifixx",
      model: "SM_T500",
      device: "gta4lwifi",
      kind: "unknown",
    },
    {
      serial: "adb-LMN222OPQ33-Ab12Cd (2)._adb-tls-connect._tcp",
      state: "unauthorized",
      transport: "tcp",
      product: null,
      model: null,
      device: null,
      kind: "unknown",
    },
    {
      serial: "adb-LMN222OPQ33-Ab12Cd (2)._adb-tls-connect._tcp",
      state: "offline",
      transport: "tcp",
      product: null,
      model: null,
      device: null,
      kind: "unknown",
    },
  ]);
  const reported = (line: string, token: string) => ({
    status: "reported",
    decimal: token,
    source_token: token,
    source_line: line,
  });
  expect(devices.map(({ transport_identity }) => transport_identity)).toEqual([
    reported(lines[0]!, "17"),
    reported(lines[1]!, "8"),
    reported(lines[2]!, "160"),
    reported(lines[3]!, "7"),
    reported(lines[4]!, "9"),
    { status: "not_reported", source_token: null, source_line: lines[5] },
  ]);
});

it("keeps USB, emulator, and no-permissions rows unchanged in a listing with spaced serials", () => {
  const lines = [
    "emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1",
    "07ef9c2a               device usb:1-1 product:raven model:Pixel_6_Pro device:raven transport_id:2",
    "R58N12AB34C            unauthorized usb:1-2 transport_id:3",
    "R58N12AB34D\tunauthorized",
    "0123456789ABCDEF       no permissions (user tester is not in the plugdev group); see [http://developer.android.com/tools/device.html] usb:1-3 transport_id:4",
    "adb-R52PBERWOI2-n5VvgJ (3)._adb-tls-connect._tcp device product:gts9uwifixx model:SM_X910 device:gts9uwifi transport_id:8",
  ];
  const { devices, unparsedLines } = parseAdbDevicesOutput(
    ["List of devices attached", ...lines, ""].join("\n"),
  );
  expect(unparsedLines).toEqual({ sample: [], total: 0 });
  expect(
    devices.map(({ serial, state, transport, model, kind, kind_basis }) => ({
      serial,
      state,
      transport,
      model,
      kind,
      kind_basis,
    })),
  ).toEqual([
    {
      serial: "emulator-5554",
      state: "device",
      transport: "tcp",
      model: "sdk_gphone64_arm64",
      kind: "emulator",
      kind_basis: "emulator_serial_prefix",
    },
    {
      serial: "07ef9c2a",
      state: "device",
      transport: "usb",
      model: "Pixel_6_Pro",
      kind: "physical",
      kind_basis: "usb_transport",
    },
    {
      serial: "R58N12AB34C",
      state: "unauthorized",
      transport: "usb",
      model: null,
      kind: "physical",
      kind_basis: "usb_transport",
    },
    {
      serial: "R58N12AB34D",
      state: "unauthorized",
      transport: "unknown",
      model: null,
      kind: "unknown",
      kind_basis: "none",
    },
    {
      serial: "0123456789ABCDEF",
      state: "no permissions",
      transport: "usb",
      model: null,
      kind: "physical",
      kind_basis: "usb_transport",
    },
    {
      serial: "adb-R52PBERWOI2-n5VvgJ (3)._adb-tls-connect._tcp",
      state: "device",
      transport: "tcp",
      model: "SM_X910",
      kind: "unknown",
      kind_basis: "none",
    },
  ]);
});

it("anchors the state before the trailing fields, not on a word inside the serial", () => {
  const { devices, unparsedLines } = parseAdbDevicesOutput(
    [
      "adb-device offline (2)._adb._tcp device transport_id:5",
      "adb-R52PBERWOI2-n5VvgJ (3)._adb-tls-connect._tcp device then prose transport_id:6",
      "",
    ].join("\n"),
  );
  expect(devices.map(({ serial, state }) => [serial, state])).toEqual([
    ["adb-device offline (2)._adb._tcp", "device"],
  ]);
  expect(unparsedLines).toEqual({
    sample: [
      "adb-R52PBERWOI2-n5VvgJ (3)._adb-tls-connect._tcp device then prose transport_id:6",
    ],
    total: 1,
  });
});

describe("ADB daemon startup notices", () => {
  it("recognizes daemon startup notices instead of failing the listing", () => {
    const output = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "List of devices attached",
      "emulator-5554          device transport_id:1",
      "",
    ].join("\n");
    const { devices, daemonStarted } = parseAdbDevicesOutput(output);
    expect(daemonStarted).toBe(true);
    expect(devices).toHaveLength(1);
  });

  it("recognizes daemon startup notices emitted on stderr", () => {
    const stdout = [
      "List of devices attached",
      "emulator-5554          device transport_id:1",
      "",
    ].join("\n");
    const stderr = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "",
    ].join("\n");
    const { devices, daemonStarted, unparsedLines } = parseAdbDevicesOutput(
      stdout,
      stderr,
    );
    expect(daemonStarted).toBe(true);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(devices).toHaveLength(1);
  });

  it("recognizes the legacy daemon notice with its trailing marker and CRLF", () => {
    const { daemonStarted, unparsedLines } = parseAdbDevicesOutput(
      "List of devices attached\r\n",
      "* daemon started successfully *\r\n",
    );
    expect(daemonStarted).toBe(true);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
  });

  it("does not treat a daemon startup error containing the success phrase as success", () => {
    const { daemonStarted, unparsedLines } = parseAdbDevicesOutput(
      "List of devices attached\r\n",
      "* daemon not started successfully\r\n",
    );
    expect(daemonStarted).toBe(false);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
  });

  it("ignores non-startup lines and device strings on stderr", () => {
    const stdout = [
      "List of devices attached",
      "emulator-5554          device transport_id:1",
      "",
    ].join("\n");
    const stderr = [
      "adb: warning: some transport warning",
      "emulator-5556          device transport_id:2",
      "",
    ].join("\n");
    const { devices, daemonStarted, unparsedLines } = parseAdbDevicesOutput(
      stdout,
      stderr,
    );
    expect(daemonStarted).toBe(false);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(devices).toHaveLength(1);
    expect(devices[0]?.serial).toBe("emulator-5554");
  });
});

describe("ADB device states", () => {
  it("keeps non-device states such as unauthorized and offline", () => {
    const output = [
      "List of devices attached",
      "emulator-5556          offline transport_id:2",
      "HT84L0240512           unauthorized usb:1-2 transport_id:3",
      "serial-rescue          rescue transport_id:4",
      "serial-detached        detached transport_id:5",
      "",
    ].join("\n");
    const { devices } = parseAdbDevicesOutput(output);
    expect(devices.map((device) => [device.serial, device.state])).toEqual([
      ["emulator-5556", "offline"],
      ["HT84L0240512", "unauthorized"],
      ["serial-rescue", "rescue"],
      ["serial-detached", "detached"],
    ]);
  });

  it("accepts complete multiword states and rejects state prefixes", () => {
    const output = [
      "serial-no-permission no permissions usb:1-1",
      "serial-bad-device deviceXYZ  ",
      "serial-bad-offline offline-ish",
      "serial-bad-auth unauthorizedXYZ",
    ].join("\n");
    const { devices, unparsedLines } = parseAdbDevicesOutput(output);
    expect(devices.map(({ serial, state }) => [serial, state])).toEqual([
      ["serial-no-permission", "no permissions"],
    ]);
    expect(unparsedLines).toEqual({
      sample: [
        "serial-bad-device deviceXYZ  ",
        "serial-bad-offline offline-ish",
        "serial-bad-auth unauthorizedXYZ",
      ],
      total: 3,
    });
  });

  it.each([
    [
      "without a reason",
      "no permissions; see [http://developer.android.com/tools/device.html]",
    ],
    [
      "with a reason",
      "no permissions (user alice is not in the plugdev group); see [http://developer.android.com/tools/device.html]",
    ],
  ])("parses adb's no-permissions help text %s", (_name, stateText) => {
    const { devices, unparsedLines } = parseAdbDevicesOutput(
      [
        "List of devices attached",
        `07ef9c2a               ${stateText} usb:1-1 transport_id:4`,
        "emulator-5554          device product:sdk model:sdk device:emu transport_id:1",
        "",
      ].join("\n"),
    );
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(devices.map(({ serial, state }) => [serial, state])).toEqual([
      ["07ef9c2a", "no permissions"],
      ["emulator-5554", "device"],
    ]);
    expect(devices[0]).toMatchObject({
      transport: "usb",
      product: null,
      model: null,
      device: null,
      transport_identity: {
        status: "reported",
        decimal: "4",
        source_token: "4",
        source_line: `07ef9c2a               ${stateText} usb:1-1 transport_id:4`,
      },
      kind: "physical",
    });
  });

  it("rejects a semicolon after any state other than no permissions", () => {
    const { devices, unparsedLines } = parseAdbDevicesOutput(
      "serial-bad-device device; see [url] transport_id:1\n",
    );
    expect(devices).toEqual([]);
    expect(unparsedLines.total).toBe(1);
  });

  it("returns unrecognized lines instead of dropping them", () => {
    const output = [
      "List of devices attached",
      "this is not a device line",
      "",
    ].join("\n");
    const { unparsedLines } = parseAdbDevicesOutput(output);
    expect(unparsedLines).toEqual({
      sample: ["this is not a device line"],
      total: 1,
    });
  });

  it("reports a non-numeric transport_id as unknown", () => {
    const output = [
      "List of devices attached",
      "emulator-5554          device transport_id:not-a-number",
      "",
    ].join("\n");
    const { devices } = parseAdbDevicesOutput(output);
    expect(devices[0]?.transport_identity).toEqual({
      status: "invalid",
      source_token: "not-a-number",
      source_line: "emulator-5554          device transport_id:not-a-number",
      reason: "invalid_decimal",
    });
  });
});

describe("parseGetpropOutput", () => {
  it("projects the whitelisted build identity from a real dump", () => {
    const dump = [
      "[ro.build.version.release]: [14]",
      "[ro.build.version.sdk]: [34]",
      "[ro.build.version.security_patch]: [2024-06-05]",
      "[ro.build.id]: [AP21.240617.014]",
      "[ro.build.fingerprint]: [google/sdk_gphone64_x86_64/emu64xa:14/AP21.240617.014/12094027:userdebug/dev-keys]",
      "[ro.product.brand]: [google]",
      "[ro.product.device]: [emu64xa]",
      "[ro.product.manufacturer]: [Google]",
      "[ro.product.model]: [sdk_gphone64_x86_64]",
      "[ro.product.cpu.abilist]: [x86_64,x86,arm64-v8a,armeabi-v7a,armeabi]",
      "[ro.kernel.qemu]: [1]",
      "[ro.debuggable]: [1]",
      "[sys.unlisted.property]: [dropped]",
      "",
    ].join("\n");
    const { properties, emulatorObserved } = parseGetpropOutput(dump);
    expect(emulatorObserved).toBe(true);
    expect(properties).not.toContainEqual({
      name: "sys.unlisted.property",
      value: "dropped",
    });
    expect(properties).toEqual([
      { name: "ro.build.version.release", value: "14" },
      { name: "ro.build.version.sdk", value: "34" },
      { name: "ro.build.version.security_patch", value: "2024-06-05" },
      { name: "ro.build.id", value: "AP21.240617.014" },
      {
        name: "ro.build.fingerprint",
        value:
          "google/sdk_gphone64_x86_64/emu64xa:14/AP21.240617.014/12094027:userdebug/dev-keys",
      },
      { name: "ro.debuggable", value: "1" },
      { name: "ro.kernel.qemu", value: "1" },
      { name: "ro.product.brand", value: "google" },
      { name: "ro.product.device", value: "emu64xa" },
      { name: "ro.product.manufacturer", value: "Google" },
      { name: "ro.product.model", value: "sdk_gphone64_x86_64" },
      {
        name: "ro.product.cpu.abilist",
        value: "x86_64,x86,arm64-v8a,armeabi-v7a,armeabi",
      },
    ]);
  });

  it("reports an explicit non-emulator build without inventing a value", () => {
    const dump = [
      "[ro.build.version.release]: [13]",
      "[ro.kernel.qemu]: [0]",
      "",
    ].join("\n");
    const { emulatorObserved } = parseGetpropOutput(dump);
    expect(emulatorObserved).toBe(false);
  });

  it.each([
    [
      "the boot property of Android 12 and later",
      ["[ro.boot.qemu]: [1]"],
      true,
    ],
    [
      "either property when they differ",
      ["[ro.kernel.qemu]: [0]", "[ro.boot.qemu]: [1]"],
      true,
    ],
    ["a boot property that denies it", ["[ro.boot.qemu]: [0]"], false],
  ])("reads the emulator indicator from %s", (_, dump, expected) => {
    const { properties, emulatorObserved } = parseGetpropOutput(
      dump.join("\n"),
    );
    expect(emulatorObserved).toBe(expected);
    expect(properties).toHaveLength(dump.length);
  });

  it("reports the emulator indicator unknown when the build omits it", () => {
    const { emulatorObserved } = parseGetpropOutput(
      "[ro.build.version.sdk]: [33]\n",
    );
    expect(emulatorObserved).toBeNull();
  });
});

describe("parsePackageListOutput", () => {
  it("parses package lines with their base APK device paths", () => {
    const output = [
      "package:/data/app/~~xy==/com.example.npzyCvVb1I-YzKIsGFvVYw==/base.apk=com.example",
      "package:/system/app/WebView/WebView.apk=com.android.webview",
      "",
    ].join("\n");
    const { packages, unparsedLines } = parsePackageListOutput(output);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(packages).toEqual([
      {
        package_name: "com.example",
        base_apk_device_path:
          "/data/app/~~xy==/com.example.npzyCvVb1I-YzKIsGFvVYw==/base.apk",
      },
      {
        package_name: "com.android.webview",
        base_apk_device_path: "/system/app/WebView/WebView.apk",
      },
    ]);
  });

  it("preserves the first ten raw unrecognized lines and counts every one", () => {
    const rows = [
      "  garbage line  ",
      ...Array.from({ length: 10 }, (_, index) => `row ${String(index + 1)}`),
    ];
    const { packages, unparsedLines } = parsePackageListOutput(
      ["package:/data/app/x/base.apk=com.ok", ...rows].join("\n"),
    );
    expect(packages).toHaveLength(1);
    expect(unparsedLines).toEqual({ sample: rows.slice(0, 10), total: 11 });
  });
});

describe("parsePmPathOutput", () => {
  it("classifies base and split APKs from their file names", () => {
    const output = [
      "package:/data/app/~~a==/com.example.b==/base.apk",
      "package:/data/app/~~a==/com.example.b==/split_config.arm64_v8a.apk",
      "package:/data/app/~~a==/com.example.b==/split_config.en.apk",
      "",
    ].join("\n");
    const { paths, unparsedLines } = parsePmPathOutput(output, "linux");
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
    expect(paths).toEqual([
      {
        device_path: "/data/app/~~a==/com.example.b==/base.apk",
        file_name: "base.apk",
        role: "base",
      },
      {
        device_path:
          "/data/app/~~a==/com.example.b==/split_config.arm64_v8a.apk",
        file_name: "split_config.arm64_v8a.apk",
        role: "split",
      },
      {
        device_path: "/data/app/~~a==/com.example.b==/split_config.en.apk",
        file_name: "split_config.en.apk",
        role: "split",
      },
    ]);
  });

  it("reports an unknown role for names that follow neither convention", () => {
    const { paths } = parsePmPathOutput(
      "package:/system/app/X/Y.apk\n",
      "linux",
    );
    expect(paths[0]).toEqual({
      device_path: "/system/app/X/Y.apk",
      file_name: "Y.apk",
      role: "unknown",
    });
  });

  it("preserves whitespace and the exact POSIX device path", () => {
    const devicePath = "/data/app/My App/résumé:final\\draft*.apk";
    const { paths, rejectedPaths, unparsedLines } = parsePmPathOutput(
      `package:${devicePath}\r\n`,
      "linux",
    );
    expect(paths).toEqual([
      {
        device_path: devicePath,
        file_name: "résumé:final\\draft*.apk",
        role: "unknown",
      },
    ]);
    expect(rejectedPaths).toEqual([]);
    expect(unparsedLines).toEqual({ sample: [], total: 0 });
  });

  it("rejects an empty final component without normalizing the source", () => {
    const devicePath = "/data/app/pkg/base.apk/";
    const parsed = parsePmPathOutput(`package:${devicePath}\n`, "linux");
    expect(parsed.paths).toEqual([]);
    expect(parsed.rejectedPaths).toEqual([
      { device_path: devicePath, reason: "empty_file_name" },
    ]);
  });

  it("retains malformed lines including surrounding whitespace", () => {
    expect(
      parsePmPathOutput(" package:/data/app/pkg/base.apk \n", "linux")
        .unparsedLines,
    ).toEqual({ sample: [" package:/data/app/pkg/base.apk "], total: 1 });
  });
});

it.each([
  ["1", "reported", "1"],
  ["2147483648", "reported", "2147483648"],
  ["9007199254740991", "reported", "9007199254740991"],
  ["9007199254740993", "reported", "9007199254740993"],
  ["18446744073709551615", "reported", "18446744073709551615"],
  ["0001", "reported", "1"],
  ["0", "invalid", "reserved_zero"],
  ["-1", "invalid", "invalid_decimal"],
  ["1e3", "invalid", "invalid_decimal"],
  ["", "invalid", "invalid_decimal"],
  ["18446744073709551616", "invalid", "outside_uint64"],
] as const)("retains exact transport identity %s", (token, status, fact) => {
  const { devices } = parseAdbDevicesOutput(
    `serial device model:Pixel transport_id:${token}\r\n`,
  );
  expect(devices[0]).toMatchObject({
    serial: "serial",
    model: "Pixel",
    transport_identity: {
      status,
      source_token: token,
      ...(status === "reported" ? { decimal: fact } : { reason: fact }),
    },
  });
});

it("uses only the final transport field and distinguishes a missing field", () => {
  const { devices } = parseAdbDevicesOutput(
    [
      "first device product:foo transport_id:7 model:Pixel transport_id:9",
      "second device product:foo transport_id:7 model:Pixel",
    ].join("\n"),
  );
  expect(devices[0]).toMatchObject({
    transport_identity: { status: "reported", decimal: "9", source_token: "9" },
  });
  expect(devices[1]).toMatchObject({
    transport_identity: { status: "not_reported", source_token: null },
  });
});

it("parses the placeholder adb prints for a transport with no serial", () => {
  const output = [
    "List of devices attached",
    "(no serial number)     device usb:1-3 product:beryllium model:POCO_F1 device:beryllium transport_id:2",
    "(no serial number)     offline usb:1-4 transport_id:3",
    "",
  ].join("\n");
  const { devices, unparsedLines } = parseAdbDevicesOutput(output);
  expect(unparsedLines).toEqual({ sample: [], total: 0 });
  expect(
    devices.map(({ serial, state, transport, kind }) => ({
      serial,
      state,
      transport,
      kind,
    })),
  ).toEqual([
    {
      serial: null,
      state: "device",
      transport: "usb",
      kind: "physical",
    },
    {
      serial: null,
      state: "offline",
      transport: "usb",
      kind: "physical",
    },
  ]);
  expect(devices[0]?.transport_identity).toMatchObject({
    status: "reported",
    decimal: "2",
  });
  expect(devices[1]?.transport_identity).toMatchObject({
    status: "reported",
    decimal: "3",
  });
});

it("keeps the other attached devices when one transport has no serial", () => {
  const output = [
    "List of devices attached",
    "emulator-5554\tdevice",
    "07ef9c2a\tdevice",
    "(no serial number)     offline usb:1-4 transport_id:3",
    "",
  ].join("\n");
  const { devices, unparsedLines } = parseAdbDevicesOutput(output);
  expect(unparsedLines.total).toBe(0);
  expect(devices.map(({ serial }) => serial)).toEqual([
    "emulator-5554",
    "07ef9c2a",
    null,
  ]);
});

it("parses the placeholder in the short listing too", () => {
  const { devices, unparsedLines } = parseAdbDevicesOutput(
    ["List of devices attached", "(no serial number)\tdevice", ""].join("\n"),
  );
  expect(unparsedLines.total).toBe(0);
  expect(devices[0]).toMatchObject({
    serial: null,
    state: "device",
  });
});

describe("splitScreencapOutput", () => {
  const png = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");

  it("separates a printed notice from the PNG", () => {
    const split = splitScreencapOutput(
      Buffer.concat([Buffer.from("[Warning] Multiple displays\n"), png]),
    );
    expect(split.notice).toBe("[Warning] Multiple displays");
    expect(split.png.equals(png)).toBe(true);
  });

  it("separates a notice longer than 1024 bytes from the PNG", () => {
    const notice = `[Warning] ${"x".repeat(1500)}`;
    const split = splitScreencapOutput(
      Buffer.concat([Buffer.from(`${notice}\n`), png]),
    );
    expect(split.notice).toBe(notice);
    expect(split.png.equals(png)).toBe(true);
  });

  it.each([
    ["output that starts with the PNG", png],
    ["output without a PNG", Buffer.from("[Warning] no display\n")],
    ["a binary prefix", Buffer.concat([Buffer.from([0, 1, 10]), png])],
    ["invalid UTF-8", Buffer.concat([Buffer.from([0xff, 10]), png])],
    ["an unterminated line", Buffer.concat([Buffer.from("notice"), png])],
    ["a zero-width space", Buffer.concat([Buffer.from("\u200B\n"), png])],
    ["a right-to-left override", Buffer.concat([Buffer.from("\u202E\n"), png])],
    ["a line separator", Buffer.concat([Buffer.from("\u2028\n"), png])],
    ["a private-use character", Buffer.concat([Buffer.from("\uE000\n"), png])],
    ["an unassigned code point", Buffer.concat([Buffer.from("\u0378\n"), png])],
  ])("leaves %s unchanged", (_name, output) => {
    expect(splitScreencapOutput(output)).toEqual({ png: output, notice: null });
  });
});
