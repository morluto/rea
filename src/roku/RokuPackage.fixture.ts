import { Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { addText } from "../domain/zip/zipTextMember.fixture.js";

export const defaultRokuManifest = `# Channel identity
title=Demo Channel
major_version=2
minor_version=1
build_version=00042
ui_resolutions=fhd, hd
bs_const=DEBUG=true;TRACE=false
splash_color=#000000
`;

export const defaultMainBrs = `' Channel entry
sub Main(args as Dynamic)
    screen = CreateObject("roSGScreen")
    port = CreateObject("roMessagePort")
    screen.setMessagePort(port)
    scene = screen.CreateScene("HomeScene")
    screen.show()
    LogStart("main") ' print("not a call")
    while true
        msg = wait(0, port)
    end while
end sub

function LogStart(tag as String) as Boolean
    REM Http("ignored")
    print "start(" + tag + ")"
    return true
end function
`;

export const defaultHomeSceneXml = `<?xml version="1.0" encoding="utf-8" ?>
<component name="HomeScene" extends="BaseScene">
  <interface>
    <field id="selected" type="string" onChange="onSelected" alwaysNotify="true" />
    <function name="reload" />
  </interface>
  <script type="text/brightscript" uri="pkg:/components/HomeScene.brs" />
  <script type="text/brightscript" uri="Missing.brs" />
  <script type="text/brightscript" uri="libpkg:/shared.brs" />
</component>
`;

export const defaultBaseSceneXml = `<?xml version="1.0" encoding="utf-8" ?>
<component name="BaseScene" extends="Scene">
  <script type="text/brightscript"><![CDATA[
    sub init()
    end sub
  ]]></script>
</component>
`;

export const defaultHomeSceneBrs = `sub init()
    m.top.observeField("selected", "onSelected")
    m.list = m.top.findNode("list")
    m.list.observeFieldScoped(m.fieldName, "onItem")
    m.fetch = function(url)
        xfer = CreateObject("roUrlTransfer")
        xfer.SetUrl(url)
        return xfer.GetToString()
    end function
    loadFeed()
end sub

sub onSelected()
    socket = createobject("rostreamsocket")
end sub
`;

/** A small Roku developer package ZIP; `members` replaces or adds members, null drops one. */
export const rokuPackageFixture = async (
  members: Readonly<Record<string, string | null>> = {},
): Promise<Uint8Array> => {
  const all: Record<string, string | null> = {
    manifest: defaultRokuManifest,
    "source/main.brs": defaultMainBrs,
    "components/HomeScene.xml": defaultHomeSceneXml,
    "components/HomeScene.brs": defaultHomeSceneBrs,
    "components/BaseScene.xml": defaultBaseSceneXml,
    "images/icon_hd.png": "png",
    ...members,
  };
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, text] of Object.entries(all))
    if (text !== null) await addText(writer, name, text);
  return writer.close();
};
