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

describe("readEvtxEventXml", () => {
  it("decodes the System fields and EventData from UTF-16LE without a BOM", () => {
    const result = readEvtxEventXml(utf16(EVENT));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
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
    expect(result.value.data).toEqual([
      { name: "TargetUserName", value: "alice" },
      { name: "TargetDomainName", value: "EXAMPLE" },
      { name: null, value: "unnamed value" },
    ]);
  });

  it("reads UTF-8 documents and leaves absent fields null", () => {
    const result = readEvtxEventXml(
      utf8("<Event><System><EventID>1</EventID></System></Event>"),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.event_id).toBe("1");
    expect(result.value.namespace).toBeNull();
    expect(result.value.channel).toBeNull();
    expect(result.value.timestamp).toBeNull();
    expect(result.value.provider_name).toBeNull();
    expect(result.value.data).toEqual([]);
  });

  it("keeps a non-decimal EventID as the text the log states", () => {
    const result = readEvtxEventXml(
      utf8("<Event><System><EventID>zero</EventID></System></Event>"),
    );
    expect(result.ok && result.value.event_id).toBe("zero");
  });

  it("reports UserData's child element name without decoding its fields", () => {
    const result = readEvtxEventXml(
      utf8(
        "<Event><System><EventID>7</EventID></System><UserData><EventXML><Field>x</Field></EventXML></UserData></Event>",
      ),
    );
    expect(result.ok && result.value.user_data_element).toBe("EventXML");
  });

  it("reports a null UserData element for an empty wrapper", () => {
    const result = readEvtxEventXml(
      utf8("<Event><System><EventID>7</EventID></System><UserData/></Event>"),
    );
    expect(result.ok && result.value.user_data_element).toBeNull();
  });

  it("treats zero-length record XML as empty", () => {
    expect(readEvtxEventXml(Buffer.alloc(0))).toEqual({
      ok: false,
      problem: "empty",
    });
  });

  it("reads a document that opens after a leading newline", () => {
    const result = readEvtxEventXml(
      utf8("\n<Event><System><EventID>1</EventID></System></Event>"),
    );
    expect(result.ok && result.value.event_id).toBe("1");
  });

  it("reads a document that opens after a leading comment", () => {
    const result = readEvtxEventXml(
      utf8("<!-- log --><Event><System><EventID>2</EventID></System></Event>"),
    );
    expect(result.ok && result.value.event_id).toBe("2");
  });

  it("accepts a document with no EventData", () => {
    const result = readEvtxEventXml(
      utf8("<Event><System><EventID>1</EventID></System><EventData/></Event>"),
    );
    expect(result.ok && result.value.data).toEqual([]);
  });

  it("keeps EventData names and values verbatim, including whitespace", () => {
    const result = readEvtxEventXml(
      utf8(
        '<Event><System><EventID>7</EventID></System><EventData><Data Name=" CommandLine "> command </Data><Data Name="Empty"></Data><Data Name="Blank">   </Data></EventData></Event>',
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.data).toEqual([
      { name: " CommandLine ", value: " command " },
      { name: "Empty", value: null },
      { name: "Blank", value: "   " },
    ]);
  });

  it("refuses a DOCTYPE instead of parsing it", () => {
    const result = readEvtxEventXml(
      utf8('<!DOCTYPE Event [<!ENTITY x "y">]><Event><System/></Event>'),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("doctype-refused");
  });

  it("reports ill-formed XML and non-Event documents as problems", () => {
    expect(readEvtxEventXml(utf8("<Event><System></Event>"))).toEqual({
      ok: false,
      problem: "not-well-formed",
    });
    expect(readEvtxEventXml(utf8("<NotAnEvent/>"))).toEqual({
      ok: false,
      problem: "missing-event-element",
    });
  });

  it("leaves declaration syntax to the parser instead of stripping it", () => {
    expect(
      readEvtxEventXml(
        utf8("<?xml nonsense?><Event><System/><EventData/></Event>"),
      ),
    ).toEqual({ ok: false, problem: "not-well-formed" });
    // A well-formed declaration and the writer's trailing NUL padding still read.
    const result = readEvtxEventXml(
      utf16(
        '<?xml version="1.0" encoding="UTF-16"?>\n<Event><System/><EventData/></Event>\u0000\u0000',
      ),
    );
    expect(result.ok).toBe(true);
  });

  it("reports a damaged document that opens after a comment as ill-formed", () => {
    // The parser skips the comment, so the payload is a document; the missing
    // end tag is damage in it, not evidence of an unsupported token stream.
    expect(
      readEvtxEventXml(utf8("<!-- log --><Event><System></Event>")),
    ).toEqual({ ok: false, problem: "not-well-formed" });
    expect(
      readEvtxEventXml(utf8("\n\n<!-- a --><!-- b --><Event><System></Event>")),
    ).toEqual({ ok: false, problem: "not-well-formed" });
    // An instruction the parser did not accept still marks a document.
    expect(readEvtxEventXml(utf8("<?pi foo?><Event><System></Event>"))).toEqual(
      { ok: false, problem: "not-well-formed" },
    );
    // Text that opens with neither trivia nor a tag stays unsupported BinXML.
    expect(readEvtxEventXml(utf8("junk <Event><System/></Event>"))).toEqual({
      ok: false,
      problem: "binary-xml",
    });
  });

  it("reports a repeated System element rather than choosing one", () => {
    const result = readEvtxEventXml(utf8("<Event><System/><System/></Event>"));
    expect(result).toEqual({ ok: false, problem: "repeated-system-element" });
  });

  it("reports a missing System element as absent, not repeated", () => {
    const result = readEvtxEventXml(utf8("<Event/>"));
    expect(result).toEqual({ ok: false, problem: "missing-system-element" });
  });

  it("does not pass undecodable bytes through as a document", () => {
    const result = readEvtxEventXml(Buffer.from([0x80, 0x80, 0x80, 0x80]));
    expect(result.ok).toBe(false);
  });

  it("strips a trailing NUL run after a non-whitespace byte without backtracking", () => {
    // A backward scan is linear; the old /+\s*$/ backtracked from every NUL.
    const document = `<Event><System/></Event>${"\u0000".repeat(64_900)}X`;
    const started = performance.now();
    const result = readEvtxEventXml(utf8(document));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.ok).toBe(false);
  });

  it("reads the Security element's UserID as the account, not a header fact", () => {
    const result = readEvtxEventXml(
      utf8(
        '<Event><System><Security UserID="S-1-5-18"/></System><EventData/></Event>',
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.user_id).toBe("S-1-5-18");
  });

  it("keeps the source spelling of provider and correlation GUIDs", () => {
    const result = readEvtxEventXml(
      utf8(
        '<Event><System><Provider Guid="{54849625-5478-4994-A5ba-3E3B0328C30D}"/>' +
          '<Correlation ActivityID="{0A0A0A0A-1B1B-2C2C-3D3D-4e4e4e4e4e4e}"/></System></Event>',
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.provider_guid).toBe(
      "{54849625-5478-4994-A5ba-3E3B0328C30D}",
    );
    expect(result.value.activity_id).toBe(
      "{0A0A0A0A-1B1B-2C2C-3D3D-4e4e4e4e4e4e}",
    );
  });

  it("reports a truncated UTF-16 code unit as undecodable, not as read", () => {
    // A valid document plus a stray final byte leaves an odd-length payload.
    const document = utf16("<Event><System/></Event>");
    const damaged = Buffer.concat([document, Buffer.from([0x41])]);
    expect(readEvtxEventXml(damaged)).toEqual({
      ok: false,
      problem: "not-utf8",
    });
  });

  it("reports an element depth over the ceiling as a limit, not damage", () => {
    const nested = `${"<a>".repeat(2_000)}${"</a>".repeat(2_000)}`;
    expect(readEvtxEventXml(utf8(nested))).toEqual({
      ok: false,
      problem: "element-depth-limit",
    });
  });

  it("refuses a wide EventData before building its data array", () => {
    // Depth is shallow but width is unbounded: one `Data` per value would make
    // the projected `data` array as large as the file allows. The refusal
    // carries the ceiling and the count that reached it, not just the kind.
    const entries = "<Data Name='v'>x</Data>".repeat(9_000);
    const document = `<Event><System/><EventData>${entries}</EventData></Event>`;
    const result = readEvtxEventXml(utf8(document));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toEqual({
      kind: "node-limit",
      maximum: EVTX_EVENT_XML_MAX_NODES,
      required: expect.any(Number),
    });
    // The count is the first node past the ceiling, so it names the excess.
    const problem = result.problem as { required: number };
    expect(problem.required).toBeGreaterThan(EVTX_EVENT_XML_MAX_NODES);
  });

  it("keeps a node-limit refusal when the document opens after a comment", () => {
    // The opening check skips a leading comment, so it cannot distinguish this
    // document from a token stream that merely decodes as text. The ceiling the
    // parse established is a fact about the document and must survive.
    const entries = "<Data Name='v'>x</Data>".repeat(9_000);
    const document = `<!-- log --><Event><System/><EventData>${entries}</EventData></Event>`;
    const result = readEvtxEventXml(utf8(document));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toEqual({
      kind: "node-limit",
      maximum: EVTX_EVENT_XML_MAX_NODES,
      required: expect.any(Number),
    });
  });

  it("keeps a node-limit refusal that also carries a DOCTYPE", () => {
    // A DOCTYPE is refused when a parsed document has one; the ceiling reached
    // first is the refusal that stopped the walk and must be the reported one.
    const entries = "<Data Name='v'>x</Data>".repeat(9_000);
    const document = `<!DOCTYPE Event><Event><System/><EventData>${entries}</EventData></Event>`;
    const result = readEvtxEventXml(utf8(document));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toEqual({
      kind: "node-limit",
      maximum: EVTX_EVENT_XML_MAX_NODES,
      required: expect.any(Number),
    });
  });

  it("reports a BinXML token stream as unsupported, not as damaged UTF-8", () => {
    // An ordinary Windows record's payload starts with the fragment-header and
    // template-instance tokens, not a `<`. Random binary tokens need not be
    // valid UTF-8, but the payload is unsupported here rather than corrupt.
    const tokens = Buffer.from([
      0x0f, 0x01, 0x01, 0x00, 0x0c, 0x01, 0x00, 0x00, 0xff, 0xfe, 0xc0,
    ]);
    expect(readEvtxEventXml(tokens)).toEqual({
      ok: false,
      problem: "binary-xml",
    });
  });

  it("reports a record that keeps its BinXML token bytes as unsupported", () => {
    // Some producers prepend the chunk's own `ElfChnk` signature to the token
    // stream. Those bytes can decode as text, so detection must not rely on
    // the decoding step failing.
    const tokens = Buffer.concat([
      Buffer.from("ElfChnk\u0000", "latin1"),
      Buffer.from([0x0f, 0x01, 0x02, 0x00]),
    ]);
    expect(readEvtxEventXml(tokens)).toEqual({
      ok: false,
      problem: "binary-xml",
    });
  });

  it("still decodes an EventData that fits the node ceiling", () => {
    const entries = "<Data Name='a'>1</Data><Data Name='b'>2</Data>";
    const result = readEvtxEventXml(
      utf8(`<Event><System/><EventData>${entries}</EventData></Event>`),
    );
    expect(result.ok && result.value.data).toEqual([
      { name: "a", value: "1" },
      { name: "b", value: "2" },
    ]);
  });
});
