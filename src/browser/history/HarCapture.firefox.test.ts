import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const FIREFOX = { name: "Firefox", version: "111.0.1" };
const CACHE_ENTRY = {
  expires: "4294967295",
  lastFetched: "",
  fetchCount: "",
  _dataSize: "",
  _lastModified: "1680134301",
  _device: "",
};

const firefoxHar = (
  overrides: readonly object[],
  creator: object = FIREFOX,
) => {
  const { log } = historicalHar();
  return {
    log: {
      ...log,
      creator,
      entries: overrides.map((override) => ({
        ...log.entries[0]!,
        ...override,
      })),
    },
  };
};
const cached = (afterRequest: unknown) => ({ cache: { afterRequest } });
const decode = (document: object) =>
  decodeHarCapture(JSON.stringify(document), []).records;

const limited = (document: object) =>
  decode(document).map(({ limitations }) =>
    limitations.some((text) =>
      text.includes(
        "declares Firefox 76 or later and leaves out values that HAR",
      ),
    ),
  );
const { request, response } = historicalHar().log.entries[0]!;
const { headersSize: _requestSize, ...unsizedRequest } = request;
const { headersSize: _responseSize, ...unsizedResponse } = response;
const OMISSIONS = [
  { name: "cache fields", override: cached(CACHE_ENTRY) },
  { name: "every timing", override: { time: 0, timings: {} } },
  {
    name: "the request header size",
    override: { request: { ...request, headersSize: null } },
  },
  { name: "the response header size", override: { response: unsizedResponse } },
  {
    name: "the content size",
    override: { response: { ...response, content: { mimeType: "image/png" } } },
  },
];

it.each(OMISSIONS)(
  "retains a Firefox entry without $name and says so",
  ({ override }) => {
    const document = firefoxHar([{}, override]);
    expect(decode(document)[1]?.reported).toEqual(
      expect.objectContaining(override),
    );
    expect(limited(document)).toEqual([false, true]);
  },
);

it("reports every Firefox omission of one entry under one limitation", () => {
  const override = {
    ...cached(CACHE_ENTRY),
    time: 0,
    timings: {},
    request: { ...request, headersSize: null },
    response: { ...unsizedResponse, content: { mimeType: "image/png" } },
  };
  const [record] = decode(firefoxHar([override]));
  expect(record?.reported).toEqual(expect.objectContaining(override));
  expect(
    record?.limitations.filter((text) => text.includes("leaves out values")),
  ).toHaveLength(1);
});

it("keeps an explicitly sensitive Firefox version out of the limitations", () => {
  const capture = decodeHarCapture(
    JSON.stringify(firefoxHar([{ timings: {} }])),
    ["111.0.1"],
  );
  expect(capture.records[0]?.limitations.join(" ")).toContain(
    "declares Firefox 76 or later",
  );
  expect(JSON.stringify(capture)).not.toContain("111.0.1");
});

it.each(["76.0", "107.0.1", "115.9.0esr", "154.0a1"])(
  "accepts a Firefox %s cache entry",
  (version) => {
    const [record] = decode(
      firefoxHar([cached({ ...CACHE_ENTRY, eTag: "" })], {
        ...FIREFOX,
        version,
      }),
    );
    expect(record?.limitations.join(" ")).toContain(
      "declares Firefox 76 or later and leaves out values",
    );
  },
);

it("adds no limitation when Firefox records cache.afterRequest with every HAR field", () => {
  const complete = {
    expires: "2026-10-07T13:00:00Z",
    lastAccess: "2026-10-07T13:00:00Z",
    eTag: "",
    hitCount: 1,
  };
  expect(limited(firefoxHar([cached(complete)]))).toEqual([false]);
});

it.each([
  { name: "Firefox", version: "75.0" },
  { name: "Firefox", version: "nightly" },
  { name: "Firefox", version: 111 },
  { name: "firefox", version: "111.0.1" },
  { name: "Fixture", version: "111.0.1" },
])("still refuses each omission from $name $version", (creator) => {
  for (const { override } of OMISSIONS)
    expect(() => decode(firefoxHar([override], creator))).toThrow(
      "HAR schema validation failed",
    );
});

it.each([
  { override: cached({}), pointer: "/cache/afterRequest" },
  {
    override: cached({ ...CACHE_ENTRY, fetchCount: 1 }),
    pointer: "/cache/afterRequest",
  },
  {
    override: cached({ ...CACHE_ENTRY, other: "" }),
    pointer: "/cache/afterRequest",
  },
  { override: cached([]), pointer: "/cache/afterRequest" },
  { override: { cache: null }, pointer: "/cache" },
  { override: { timings: { send: 0 } }, pointer: "/timings" },
  { override: { timings: null }, pointer: "/timings" },
  {
    override: { request: { ...request, headersSize: "" } },
    pointer: "/request/headersSize",
  },
  { override: { request: unsizedRequest }, pointer: "/request" },
  { override: { request: null }, pointer: "/request" },
  { override: { response: null }, pointer: "/response" },
  {
    override: { response: { ...response, content: null } },
    pointer: "/response/content",
  },
  {
    override: { response: { ...response, headersSize: null } },
    pointer: "/response/headersSize",
  },
  {
    override: {
      response: { ...response, content: { mimeType: "", size: null } },
    },
    pointer: "/response/content",
  },
])(
  "still refuses another malformed Firefox value at $pointer %#",
  ({ override, pointer }) => {
    expect(() => decode(firefoxHar([override]))).toThrow(
      expect.objectContaining({
        pointer: expect.stringContaining(`/log/entries/0${pointer}`),
      }),
    );
  },
);
