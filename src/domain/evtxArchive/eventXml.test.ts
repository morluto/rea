import { describe, expect, it } from "vitest";
import { EVTX_EVENT_XML_MAX_NODES, readEvtxEventXml } from "./eventXml.js";

const utf16 = (text: string): Buffer => Buffer.from(text, "utf16le");
const utf8 = (text: string): Buffer => Buffer.from(text, "utf8");

const EVENT = `<?xml version="1.0" encoding="UTF-16"?>
<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event">
  <System>
    <Provider Name="Microsoft-Windows-Security-Auditing" Guid="{54849625-5478-4994-a5ba-3e3b0328c30d}"/>
    <EventID>4624</EventID>
    <Version>0</Version>
    <Level>0</Level>
    <Task>12544</Task>
    <Opcode>0</Opcode>
    <Keywords>0x8020000000000000</Keywords>
    <TimeCreated SystemTime="2023-11-14T22:13:20.0001234Z"/>
    <EventRecordID>77</EventRecordID>
    <Correlation ActivityID="{bbbbbbbb-1111-2222-3333-444444444444}" RelatedActivityID="{aaaaaaaa-1111-2222-3333-444444444444}"/>
    <Execution ProcessID="4" ThreadID="8"/>
    <Channel>Security</Channel>
    <Computer>host.example</Computer>
  </System>
  <EventData>
    <Data Name="TargetUserName">alice</Data>
    <Data Name="TargetDomainName">EXAMPLE</Data>
    <Data>unnamed value</Data>
  </EventData>
</Event>`;

const read = (document: string | Buffer) => {
  const result = readEvtxEventXml(
    typeof document === "string" ? utf8(document) : document,
  );
  if (!result.ok)
    throw new Error(`Unreadable event: ${JSON.stringify(result.problem)}`);
  return result.value;
};

const bigEndian = (text: string): Buffer => utf16(text).swap16();

const WIDE_EVENT = `<Event><System/><EventData>${"<Data Name='v'>x</Data>".repeat(9_000)}</EventData></Event>`;

const BINXML_TOKENS = [
  0x0f, 0x01, 0x01, 0x00, 0x0c, 0x01, 0x00, 0x00, 0xff, 0xfe, 0xc0,
];

describe("readEvtxEventXml", () => {
  it("decodes the System fields and EventData from UTF-16LE without a BOM", () => {
    const event = read(utf16(EVENT));
    expect(event).toMatchObject({
      namespace: "http://schemas.microsoft.com/win/2004/08/events/event",
      channel: "Security",
      provider_name: "Microsoft-Windows-Security-Auditing",
      provider_guid: "{54849625-5478-4994-a5ba-3e3b0328c30d}",
      event_id: "4624",
      version: "0",
      level: "0",
      task: "12544",
      opcode: "0",
      keywords: "0x8020000000000000",
      timestamp: "2023-11-14T22:13:20.0001234Z",
      computer: "host.example",
      record_id: "77",
      activity_id: "{bbbbbbbb-1111-2222-3333-444444444444}",
      related_activity_id: "{aaaaaaaa-1111-2222-3333-444444444444}",
      process_id: "4",
      thread_id: "8",
      user_data_element: null,
    });
    expect(event.data).toEqual([
      { name: "TargetUserName", value: "alice" },
      { name: "TargetDomainName", value: "EXAMPLE" },
      { name: null, value: "unnamed value" },
    ]);
  });

  const MINIMAL = "<Event><System><EventID>1</EventID></System></Event>";

  it("leaves absent fields null", () => {
    expect(read(MINIMAL)).toMatchObject({
      event_id: "1",
      namespace: null,
      channel: null,
      timestamp: null,
      provider_name: null,
      data: [],
    });
  });

  it.each([
    ["UTF-8 with a BOM", utf8(`\ufeff${MINIMAL}`)],
    ["UTF-16LE with a BOM", utf16(`\ufeff${MINIMAL}`)],
    ["UTF-16BE", bigEndian(MINIMAL)],
    ["UTF-16BE with a BOM", bigEndian(`\ufeff${MINIMAL}`)],
    ["a leading newline", utf8(`\n${MINIMAL}`)],
    ["a leading comment", utf8(`<!-- log -->${MINIMAL}`)],
    [
      "a declaration and trailing NULs",
      utf16(`<?xml version="1.0" encoding="UTF-16"?>\n${MINIMAL}\0\0`),
    ],
  ])("reads a document with %s", (_label, bytes) => {
    expect(read(bytes)).toMatchObject({ event_id: "1", data: [] });
  });

  it("keeps the source spelling of event IDs, GUIDs and accounts", () => {
    expect(
      read(
        '<Event><System><EventID>zero</EventID><Provider Guid="{54849625-5478-4994-A5ba-3E3B0328C30D}"/>' +
          '<Correlation ActivityID="{0A0A0A0A-1B1B-2C2C-3D3D-4e4e4e4e4e4e}"/><Security UserID="S-1-5-18"/></System></Event>',
      ),
    ).toMatchObject({
      event_id: "zero",
      provider_guid: "{54849625-5478-4994-A5ba-3E3B0328C30D}",
      activity_id: "{0A0A0A0A-1B1B-2C2C-3D3D-4e4e4e4e4e4e}",
      user_id: "S-1-5-18",
    });
  });

  it.each([
    ["<UserData><EventXML><Field>x</Field></EventXML></UserData>", "EventXML"],
    ["<UserData/>", null],
  ])("names the child element of %s", (userData, name) => {
    expect(read(`<Event><System/>${userData}</Event>`)).toMatchObject({
      user_data_element: name,
    });
  });

  it("keeps EventData names and values verbatim, including whitespace", () => {
    expect(
      read(
        '<Event><System/><EventData><Data Name=" CommandLine "> command </Data><Data Name="Empty"></Data><Data Name="Blank">   </Data></EventData></Event>',
      ).data,
    ).toEqual([
      { name: " CommandLine ", value: " command " },
      { name: "Empty", value: null },
      { name: "Blank", value: "   " },
    ]);
  });

  it.each([
    ["zero-length", "", "empty"],
    ["blank", " \n\t", "empty"],
    [
      "a truncated UTF-16 code unit",
      Buffer.concat([utf16(MINIMAL), Buffer.of(0x41)]),
      "not-utf8",
    ],
    [
      "a DOCTYPE with an entity",
      `<!DOCTYPE Event [<!ENTITY x "y">]>${MINIMAL}`,
      "doctype-refused",
    ],
    ["an unclosed element", "<Event><System></Event>", "not-well-formed"],
    [
      "damage after a comment",
      "<!-- log --><Event><System></Event>",
      "not-well-formed",
    ],
    [
      "damage after two comments",
      "\n\n<!-- a --><!-- b --><Event><System></Event>",
      "not-well-formed",
    ],
    [
      "damage after an instruction",
      "<?pi foo?><Event><System></Event>",
      "not-well-formed",
    ],
    [
      "a malformed declaration",
      `<?xml nonsense?>${MINIMAL}`,
      "not-well-formed",
    ],
    [
      "nesting over the ceiling",
      `${"<a>".repeat(2_000)}${"</a>".repeat(2_000)}`,
      "element-depth-limit",
    ],
    ["another root element", "<NotAnEvent/>", "missing-event-element"],
    ["no System element", "<Event/>", "missing-system-element"],
    [
      "two System elements",
      "<Event><System/><System/></Event>",
      "repeated-system-element",
    ],
    ["text before the document", `junk ${MINIMAL}`, "binary-xml"],
    ["undecodable bytes", Buffer.of(0x80, 0x80, 0x80, 0x80), "binary-xml"],
    ["a BinXML token stream", Buffer.from(BINXML_TOKENS), "binary-xml"],
    [
      "a BinXML chunk header",
      Buffer.from("ElfChnk\0\x0f\x01\x02\0", "latin1"),
      "binary-xml",
    ],
  ])("refuses a record with %s", (_label, record, problem) => {
    expect(
      readEvtxEventXml(typeof record === "string" ? utf8(record) : record),
    ).toEqual({ ok: false, problem });
  });

  it.each(["", "<!-- log -->", "<!DOCTYPE Event>"])(
    "refuses a wide EventData after %j before building its data array",
    (prolog) => {
      const result = readEvtxEventXml(utf8(prolog + WIDE_EVENT));
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: "node-limit",
          maximum: EVTX_EVENT_XML_MAX_NODES,
          required: expect.toSatisfy(
            (required) => required > EVTX_EVENT_XML_MAX_NODES,
          ),
        },
      });
    },
  );

  it("strips a trailing NUL run after a non-whitespace byte without backtracking", () => {
    const document = `<Event><System/></Event>${"\0".repeat(64_900)}X`;
    const started = performance.now();
    const result = readEvtxEventXml(utf8(document));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result).toEqual({ ok: false, problem: "not-well-formed" });
  });
});
