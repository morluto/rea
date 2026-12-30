import { expect, it } from "vitest";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import {
  baml,
  bamlDocument,
  bamlHeader,
  knownProperty,
  knownSerializer,
  knownType,
} from "../../../tests/fixtures/baml.js";
import { ParseFailureError } from "../parseFailure.js";
import {
  BAML_READ_BUDGETS,
  bamlDocumentSchema,
  type BamlDocument,
  type BamlLimits,
} from "./baml.js";
import { decodeBamlSteps } from "./bamlDecoder.js";

const LIMITS = {
  max_records: BAML_READ_BUDGETS.max_records.default_value,
  max_elements: BAML_READ_BUDGETS.max_elements.default_value,
  max_text_bytes: BAML_READ_BUDGETS.max_text_bytes.default_value,
};
const ARTIFACT = { path: "/x/view.baml", sha256: "0".repeat(64), bytes: 0 };
const decode = (bytes: Buffer, limits: Partial<BamlLimits> = {}) =>
  completeSteps(decodeBamlSteps(bytes, ARTIFACT, { ...LIMITS, ...limits }));
const failure = (bytes: Buffer, limits: Partial<BamlLimits> = {}) => {
  try {
    decode(bytes, limits);
  } catch (cause) {
    if (cause instanceof ParseFailureError) return cause.failure;
    throw cause;
  }
  throw new Error("decoded");
};

const windowDocument = () =>
  bamlDocument(
    baml.assemblyInfo(1, "App, Version=1.0.0.0"),
    baml.typeInfo(0, 1, "App.MainWindow"),
    baml.attributeInfo(0, 0, 3, "Name"),
    baml.attributeInfo(1, knownType("System.Windows.Window"), 0, "Title"),
    baml.xmlns(
      "",
      "http://schemas.microsoft.com/winfx/2006/xaml/presentation",
      [1],
    ),
    baml.piMapping("clr-namespace:App", "App", 1),
    baml.elementStart(0),
    baml.connectionId(1),
    baml.property(1, "Main"),
    baml.elementStart(knownType("System.Windows.Controls.Grid")),
    baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
    baml.property(0, "Caption"),
    baml.propertyWithConverter(
      knownProperty("FrameworkElement.Margin"),
      "4",
      knownType("System.Windows.ThicknessConverter"),
    ),
    baml.complexStart(knownProperty("TextBlock.Text")),
    baml.elementStart(knownType("System.Windows.Data.Binding")),
    baml.constructorParametersStart(),
    baml.text("Title"),
    baml.constructorParametersEnd(),
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
    baml.elementEnd(),
    baml.elementEnd(),
  );

it("decodes the element tree, names, connections and bindings", () => {
  const document = decode(windowDocument());
  expect(document.format).toEqual({
    feature: "MSBAML",
    reader_version: "0.96",
    updater_version: "0.96",
    writer_version: "0.96",
  });
  expect(document.class_name).toBe("App.MainWindow");
  expect(document.types).toEqual([
    { id: 0, name: "App.MainWindow", assembly: "App, Version=1.0.0.0" },
  ]);
  expect(document.xml_namespaces).toEqual([
    {
      prefix: "",
      namespace: "http://schemas.microsoft.com/winfx/2006/xaml/presentation",
      assemblies: ["App, Version=1.0.0.0"],
    },
  ]);
  expect(document.clr_mappings).toEqual([
    {
      xml_namespace: "clr-namespace:App",
      clr_namespace: "App",
      assembly: "App, Version=1.0.0.0",
    },
  ]);
  expect(
    document.elements.map(({ index, parent, depth, type, property }) => ({
      index,
      parent,
      depth,
      type,
      property,
    })),
  ).toEqual([
    {
      index: 0,
      parent: null,
      depth: 0,
      type: "App.MainWindow",
      property: null,
    },
    {
      index: 1,
      parent: 0,
      depth: 1,
      type: "System.Windows.Controls.Grid",
      property: null,
    },
    {
      index: 2,
      parent: 1,
      depth: 2,
      type: "System.Windows.Controls.TextBlock",
      property: null,
    },
    {
      index: 3,
      parent: 2,
      depth: 3,
      type: "System.Windows.Data.Binding",
      property: "TextBlock.Text",
    },
  ]);
  expect(document.elements[0]).toMatchObject({
    connection_id: 1,
    properties: [
      {
        property: "Window.Title",
        value_kind: "literal",
        value: "Main",
        converter: null,
      },
    ],
  });
  expect(document.elements[2]).toMatchObject({
    name: "Caption",
    properties: [
      { property: "MainWindow.Name", value: "Caption" },
      {
        property: "FrameworkElement.Margin",
        value_kind: "converted",
        value: "4",
        converter: "System.Windows.ThicknessConverter",
      },
    ],
  });
  expect(document.bindings).toEqual([
    { element: 3, property: "TextBlock.Text", kind: "Binding", path: "Title" },
  ]);
  expect(document.coverage).toEqual({
    status: "complete",
    records: 25,
    elements: 4,
  });
  expect(document.limitations).toEqual([]);
});

it("keys dictionary values and resolves their static resources", () => {
  const brush = knownType("System.Windows.Media.SolidColorBrush");
  const style = knownType("System.Windows.Style");
  const button = knownType("System.Windows.Controls.Button");
  const first = baml.elementStart(brush);
  const firstValue = Buffer.concat([
    first,
    baml.propertyWithConverter(
      2,
      "Red",
      knownType("System.Windows.Media.ColorConverter"),
    ),
    baml.elementEnd(),
  ]);
  const document = decode(
    bamlDocument(
      baml.stringInfo(0, "Accent"),
      baml.attributeInfo(2, brush, 0, "Color"),
      baml.elementStart(knownType("System.Windows.ResourceDictionary")),
      baml.deferable(
        baml.keyString(0, 0),
        baml.keyType(button, firstValue.length),
        baml.optimizedStaticResource(0, 0),
        firstValue,
        baml.elementStart(style),
        baml.propertyWithStaticResourceId(
          knownProperty("Control.Background"),
          0,
        ),
        baml.elementEnd(),
      ),
      baml.elementEnd(),
    ),
  );
  expect(document.elements.map(({ type, key }) => [type, key])).toEqual([
    ["System.Windows.ResourceDictionary", null],
    ["System.Windows.Media.SolidColorBrush", "Accent"],
    ["System.Windows.Style", "{x:Type System.Windows.Controls.Button}"],
  ]);
  expect(document.elements[2]?.properties).toEqual([
    {
      property: "Control.Background",
      value_kind: "static-resource",
      value: "{StaticResource Accent}",
      converter: null,
    },
  ]);
  expect(document.resource_references).toEqual([
    {
      element: 2,
      property: "Control.Background",
      kind: "StaticResource",
      key: "Accent",
    },
  ]);
  expect(document.coverage.status).toBe("complete");
});

it("keys the values of a dictionary that has no deferred key section", () => {
  const style = knownType("System.Windows.Style");
  const button = knownType("System.Windows.Controls.Button");
  const keyElement = Buffer.concat([
    baml.keyElementStart(knownType("System.Windows.Markup.StaticExtension"), 0),
    baml.constructorParametersStart(),
    baml.text("local:Keys.Accent"),
    baml.constructorParametersEnd(),
    baml.keyElementEnd(),
  ]);
  const value = (...keys: Buffer[]) => [
    baml.elementStart(style),
    ...keys,
    baml.elementEnd(),
  ];
  const source = bamlDocument(
    baml.stringInfo(0, "Accent"),
    baml.attributeInfo(0, style, 0, "Resources"),
    baml.elementStart(style),
    baml.complexStart(0),
    baml.elementStart(knownType("System.Windows.ResourceDictionary")),
    ...value(baml.keyString(0, 0)),
    ...value(baml.keyType(button, 0)),
    ...value(keyElement),
    ...value(baml.keyType(button, 0), keyElement),
    ...value(keyElement, baml.keyType(button, 0)),
    ...value(),
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
  );
  const document = decode(source);
  expect(
    document.elements
      .filter(({ parent, role }) => parent === 1 && role !== "key")
      .map(({ key }) => key),
  ).toEqual([
    "Accent",
    "{x:Type System.Windows.Controls.Button}",
    "{x:Static local:Keys.Accent}",
    "{x:Static local:Keys.Accent}",
    "{x:Type System.Windows.Controls.Button}",
    null,
  ]);
  expect(document.elements.slice(0, 2).map(({ key }) => key)).toEqual([
    null,
    null,
  ]);
  expect(document.coverage.status).toBe("complete");
  expect(document.limitations).toEqual([]);
});

it.each(["inline", "deferred"])(
  "keeps the nested type argument of %s dictionary keys",
  (placement) => {
    const keyElement = (typeName: string, valuePosition: number) =>
      Buffer.concat([
        baml.keyElementStart(
          knownType("System.Windows.ComponentResourceKey"),
          valuePosition,
        ),
        baml.constructorParametersStart(),
        baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
        baml.constructorParametersStart(),
        baml.text(typeName),
        baml.constructorParametersEnd(),
        baml.elementEnd(),
        baml.text("Accent"),
        baml.constructorParametersEnd(),
        baml.keyElementEnd(),
      ]);
    const start = baml.elementStart(
      knownType("System.Windows.Media.SolidColorBrush"),
    );
    const end = baml.elementEnd();
    const second = start.length + end.length;
    const values =
      placement === "inline"
        ? ["local:First", "local:Second"].flatMap((name) => [
            start,
            keyElement(name, 0),
            end,
          ])
        : [
            baml.deferable(
              keyElement("local:First", 0),
              keyElement("local:Second", second),
              start,
              end,
              start,
              end,
            ),
          ];
    const document = decode(
      bamlDocument(
        baml.elementStart(knownType("System.Windows.ResourceDictionary")),
        ...values,
        baml.elementEnd(),
      ),
    );
    expect(
      document.elements.flatMap(({ key }) => (key === null ? [] : [key])),
    ).toEqual([
      "{ComponentResourceKey {x:Type local:First}, Accent}",
      "{ComponentResourceKey {x:Type local:Second}, Accent}",
    ]);
    expect(document.coverage.status).toBe("complete");
  },
);

it("names the property of an element inside a dictionary key", () => {
  const document = decode(
    bamlDocument(
      baml.attributeInfo(
        0,
        knownType("System.Windows.ComponentResourceKey"),
        0,
        "TypeInTargetAssembly",
      ),
      baml.elementStart(knownType("System.Windows.Style")),
      baml.keyElementStart(knownType("System.Windows.ComponentResourceKey"), 0),
      baml.complexStart(0),
      baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.keyElementEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.elements[0]?.key).toBe(
    "{ComponentResourceKey TypeInTargetAssembly={x:Type}}",
  );
});

const inConstructor = (...records: Buffer[]) => [
  baml.constructorParametersStart(),
  ...records,
  baml.constructorParametersEnd(),
];
const COMPONENT_KEY = [
  baml.elementStart(knownType("System.Windows.ComponentResourceKey")),
  ...inConstructor(baml.text("local:Theme"), baml.text("Accent")),
  baml.elementEnd(),
];
const RESOURCE_KEY = 7;
const TARGET_ASSEMBLY = 8;
const DATA_TYPE = 9;
const targetAssemblyInfo = baml.attributeInfo(
  TARGET_ASSEMBLY,
  knownType("System.Windows.ComponentResourceKey"),
  0,
  "TypeInTargetAssembly",
);
const RESOURCE_KEY_FORMS = [
  {
    form: "a nested key",
    records: inConstructor(...COMPONENT_KEY),
    key: "{ComponentResourceKey local:Theme, Accent}",
  },
  {
    form: "a nested key with a property element",
    records: inConstructor(
      baml.elementStart(knownType("System.Windows.ComponentResourceKey")),
      baml.complexStart(TARGET_ASSEMBLY),
      baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      ...inConstructor(baml.text("local:Theme")),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
    key: "{ComponentResourceKey TypeInTargetAssembly={x:Type local:Theme}}",
  },
  {
    form: "a ResourceKey property",
    records: [baml.property(RESOURCE_KEY, "Accent")],
    key: "Accent",
  },
  {
    form: "a ResourceKey property element",
    records: [
      baml.complexStart(RESOURCE_KEY),
      ...COMPONENT_KEY,
      baml.complexEnd(),
    ],
    key: "{ComponentResourceKey local:Theme, Accent}",
  },
];
const templateKey = (typeName: string) => [
  baml.elementStart(knownType("System.Windows.DataTemplateKey")),
  baml.complexStart(DATA_TYPE),
  baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
  ...inConstructor(baml.text(typeName)),
  baml.elementEnd(),
  baml.complexEnd(),
  baml.elementEnd(),
];
const RESOURCE_KINDS = ["StaticResource", "DynamicResource"] as const;

it.each(
  RESOURCE_KINDS.flatMap((kind) =>
    RESOURCE_KEY_FORMS.map((form) => ({ kind, ...form })),
  ),
)("lists a $kind that has $form", ({ kind, records, key }) => {
  const extension = knownType(`System.Windows.${kind}Extension`);
  const document = decode(
    bamlDocument(
      baml.attributeInfo(RESOURCE_KEY, extension, 0, "ResourceKey"),
      targetAssemblyInfo,
      baml.elementStart(knownType("System.Windows.Controls.Button")),
      baml.complexStart(knownProperty("Control.Background")),
      baml.elementStart(extension),
      ...records,
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.resource_references).toEqual([
    { element: 0, property: "Control.Background", kind, key },
  ]);
  expect(document.coverage.status).toBe("complete");
});

it.each(RESOURCE_KEY_FORMS)(
  "resolves a static resource index to $form",
  ({ records, key }) => {
    const extension = knownType("System.Windows.StaticResourceExtension");
    const property = "Control.Background";
    const document = decode(
      bamlDocument(
        baml.stringInfo(0, "First"),
        baml.attributeInfo(RESOURCE_KEY, extension, 0, "ResourceKey"),
        targetAssemblyInfo,
        baml.elementStart(knownType("System.Windows.ResourceDictionary")),
        baml.deferable(
          baml.keyString(0, 0),
          baml.staticResourceStart(extension),
          ...records,
          baml.staticResourceEnd(),
          baml.elementStart(knownType("System.Windows.Controls.Button")),
          baml.complexStart(knownProperty(property)),
          baml.staticResourceId(0),
          baml.complexEnd(),
          baml.propertyWithStaticResourceId(knownProperty(property), 0),
          baml.staticResourceId(0),
          baml.elementEnd(),
        ),
        baml.elementEnd(),
      ),
    );
    const button = document.elements.at(-1)!;
    const value = `{StaticResource ${key}}`;
    const reported = {
      property,
      value_kind: "static-resource",
      value,
      converter: null,
    };
    expect(button.properties).toEqual([reported, reported]);
    expect(button.content).toEqual([value]);
    const reference = {
      element: button.index,
      property,
      kind: "StaticResource",
      key,
    };
    expect(document.resource_references).toEqual([reference, reference]);
    expect(document.coverage.status).toBe("complete");
  },
);

it("resolves a static resource between two values from the key before it", () => {
  const brush = knownType("System.Windows.Media.SolidColorBrush");
  const value = Buffer.concat([baml.elementStart(brush), baml.elementEnd()]);
  const alias = baml.staticResourceId(0);
  const document = decode(
    bamlDocument(
      baml.stringInfo(0, "First"),
      baml.stringInfo(1, "Second"),
      baml.elementStart(knownType("System.Windows.ResourceDictionary")),
      baml.deferable(
        baml.keyString(0, 0),
        baml.optimizedStaticResource(0, 0),
        baml.keyString(1, value.length + alias.length),
        baml.optimizedStaticResource(0, 1),
        value,
        alias,
        value,
        alias,
      ),
      baml.elementEnd(),
    ),
  );
  expect(document.elements[0]?.content).toEqual([
    "{StaticResource First}",
    "{StaticResource Second}",
  ]);
  expect(document.coverage.status).toBe("complete");
});

it("explains a system resource key shown as content", () => {
  const document = decode(
    bamlDocument(
      baml.stringInfo(0, "First"),
      baml.elementStart(knownType("System.Windows.ResourceDictionary")),
      baml.deferable(
        baml.keyString(0, 0),
        baml.optimizedStaticResource(2, -5),
        baml.elementStart(knownType("System.Windows.Controls.Button")),
        baml.staticResourceId(0),
        baml.elementEnd(),
      ),
      baml.elementEnd(),
    ),
  );
  expect(document.elements[1]?.content).toEqual([
    "{StaticResource {x:Static SystemResourceKey#5}}",
  ]);
  expect(document.limitations.join(" ")).toContain("system resource keys");
});

it("reports a static resource index that no key declares", () => {
  const document = decode(
    bamlDocument(
      baml.elementStart(knownType("System.Windows.Controls.Button")),
      baml.complexStart(knownProperty("Control.Background")),
      baml.staticResourceId(3),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.resource_references).toMatchObject([
    { property: "Control.Background", key: "#staticResource3" },
  ]);
  expect(document.coverage.status).toBe("partial");
  expect(document.limitations.join(" ")).toContain("static resource 3");
});

it("counts nested key arguments against max_text_bytes", () => {
  const extension = knownType("System.Windows.Markup.StaticExtension");
  const depth = 200;
  const nested = (...records: Buffer[]) =>
    Array.from({ length: depth }, () => records).flat();
  const document = bamlDocument(
    baml.elementStart(knownType("System.Windows.Style")),
    baml.keyElementStart(extension, 0),
    baml.constructorParametersStart(),
    ...nested(baml.elementStart(extension), baml.constructorParametersStart()),
    ...nested(baml.constructorParametersEnd(), baml.elementEnd()),
    baml.constructorParametersEnd(),
    baml.keyElementEnd(),
    baml.elementEnd(),
  );
  expect(decode(document).elements).toHaveLength(depth + 2);
  expect(failure(document, { max_text_bytes: 65536 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: 65536 },
  });
});

it("keeps the data types of two template keys apart", () => {
  const extension = knownType("System.Windows.StaticResourceExtension");
  const names = ["local:First", "local:Second"];
  const document = decode(
    bamlDocument(
      baml.attributeInfo(RESOURCE_KEY, extension, 0, "ResourceKey"),
      baml.attributeInfo(
        DATA_TYPE,
        knownType("System.Windows.DataTemplateKey"),
        0,
        "DataType",
      ),
      baml.elementStart(knownType("System.Windows.Controls.Button")),
      baml.complexStart(knownProperty("Control.Background")),
      ...names.flatMap((name) => [
        baml.elementStart(extension),
        baml.complexStart(RESOURCE_KEY),
        ...templateKey(name),
        baml.complexEnd(),
        baml.elementEnd(),
      ]),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.resource_references.map(({ key }) => key)).toEqual(
    names.map((name) => `{DataTemplateKey DataType={x:Type ${name}}}`),
  );
});

it("shows a stored static resource that has no readable key", () => {
  const document = decode(
    bamlDocument(
      baml.stringInfo(0, "First"),
      baml.elementStart(knownType("System.Windows.ResourceDictionary")),
      baml.deferable(
        baml.keyString(0, 0),
        baml.staticResourceStart(
          knownType("System.Windows.StaticResourceExtension"),
        ),
        baml.staticResourceEnd(),
        baml.elementStart(knownType("System.Windows.Controls.Button")),
        baml.staticResourceId(0),
        baml.elementEnd(),
      ),
      baml.elementEnd(),
    ),
  );
  expect(document.elements.at(-1)?.content).toEqual([
    "{StaticResource {StaticResource}}",
  ]);
});

it("leaves an element that a key holds as content out of its text", () => {
  const document = decode(
    bamlDocument(
      baml.elementStart(knownType("System.Windows.Style")),
      baml.keyElementStart(knownType("System.Windows.ComponentResourceKey"), 0),
      baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      baml.elementEnd(),
      baml.keyElementEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.elements[0]?.key).toBe("{ComponentResourceKey}");
});

it("does not count key text for elements outside a key", () => {
  const levels = Array.from({ length: 200 });
  const button = baml.elementStart(knownType("System.Windows.Controls.Button"));
  const document = bamlDocument(
    ...levels.flatMap(() => [
      button,
      baml.complexStart(knownProperty("ContentControl.Content")),
    ]),
    ...levels.flatMap(() => [baml.complexEnd(), baml.elementEnd()]),
  );
  expect(decode(document, { max_text_bytes: 65536 }).elements).toHaveLength(
    200,
  );
});

it("counts nested key property elements against max_text_bytes", () => {
  const depth = 200;
  const start = [
    baml.elementStart(knownType("System.Windows.ComponentResourceKey")),
    baml.complexStart(TARGET_ASSEMBLY),
  ];
  const end = [baml.complexEnd(), baml.elementEnd()];
  const repeat = (records: Buffer[]) =>
    Array.from({ length: depth }, () => records).flat();
  const document = bamlDocument(
    targetAssemblyInfo,
    baml.elementStart(knownType("System.Windows.DynamicResourceExtension")),
    ...inConstructor(...repeat(start), ...repeat(end)),
    baml.elementEnd(),
  );
  expect(decode(document).elements).toHaveLength(depth + 1);
  expect(failure(document, { max_text_bytes: 65536 })).toMatchObject({
    kind: "limit",
  });
});

it("counts keys recorded inside dictionary values against max_text_bytes", () => {
  const style = knownType("System.Windows.Style");
  const document = bamlDocument(
    baml.stringInfo(0, "Wide".repeat(64)),
    baml.elementStart(knownType("System.Windows.ResourceDictionary")),
    ...Array.from({ length: 20 }, () => [
      baml.elementStart(style),
      baml.keyString(0, 0),
      baml.elementEnd(),
    ]).flat(),
    baml.elementEnd(),
  );
  expect(decode(document).elements).toHaveLength(21);
  expect(failure(document, { max_text_bytes: 4096 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: 4096 },
  });
});

it("marks a dictionary key outside every element as unbalanced", () => {
  const extension = knownType("System.Windows.Markup.StaticExtension");
  const attribute = decode(
    bamlDocument(baml.stringInfo(0, "Accent"), baml.keyString(0, 0)),
  );
  expect(attribute.elements).toEqual([]);
  expect(attribute.coverage.status).toBe("partial");
  const element = decode(
    bamlDocument(baml.keyElementStart(extension, 0), baml.keyElementEnd()),
  );
  expect(element.elements.map(({ key }) => key)).toEqual([null]);
  expect(element.coverage.status).toBe("partial");
});

it("keeps nested type extensions in dictionary keys with the same ResourceId", () => {
  const key = knownType("System.Windows.ComponentResourceKey");
  const type = knownType("System.Windows.Markup.TypeExtension");
  const value = Buffer.concat([
    baml.elementStart(knownType("System.Windows.Style")),
    baml.elementEnd(),
  ]);
  const keyElement = (typeName: string, position: number) => {
    return Buffer.concat([
      baml.keyElementStart(key, position),
      baml.property(0, "Accent"),
      baml.complexStart(1),
      baml.elementStart(type),
      baml.property(2, typeName),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.keyElementEnd(),
    ]);
  };
  const bytes = bamlDocument(
    baml.attributeInfo(0, key, 0, "ResourceId"),
    baml.attributeInfo(1, key, 0, "TypeInTargetAssembly"),
    baml.attributeInfo(2, type, 0, "TypeName"),
    baml.elementStart(knownType("System.Windows.ResourceDictionary")),
    baml.deferable(
      keyElement("local:First", 0),
      keyElement("local:Second", value.length),
      value,
      value,
    ),
    baml.elementEnd(),
  );
  const keys = [
    "{ComponentResourceKey ResourceId=Accent, TypeInTargetAssembly={x:Type TypeName=local:First}}",
    "{ComponentResourceKey ResourceId=Accent, TypeInTargetAssembly={x:Type TypeName=local:Second}}",
  ];
  const parsedBytes =
    Buffer.byteLength("System.Windows.ResourceDictionary") +
    2 *
      Buffer.byteLength(
        [
          "System.Windows.ComponentResourceKey",
          "ComponentResourceKey.ResourceId",
          "Accent",
          "ComponentResourceKey.TypeInTargetAssembly",
          "System.Windows.Markup.TypeExtension",
          "TypeExtension.TypeName",
        ].join(""),
      ) +
    Buffer.byteLength("local:Firstlocal:Second");
  const nestedBytes = Buffer.byteLength(
    "TypeInTargetAssembly={x:Type TypeName=local:First}" +
      "TypeInTargetAssembly={x:Type TypeName=local:Second}",
  );
  const expandedBytes =
    parsedBytes + nestedBytes + Buffer.byteLength(keys.join(""));
  const exact = expandedBytes + 2 * Buffer.byteLength("System.Windows.Style");
  const document = decode(bytes, { max_text_bytes: exact });
  expect(document.elements.slice(-2).map((element) => element.key)).toEqual(
    keys,
  );
  expect(failure(bytes, { max_text_bytes: exact - 1 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: exact - 1 },
  });
  expect(failure(bytes, { max_text_bytes: expandedBytes - 1 })).toMatchObject({
    kind: "limit",
    field: "extension",
    limit: { name: "max_text_bytes", maximum: expandedBytes - 1 },
  });
});

it("spells markup extensions and their references", () => {
  const document = decode(
    bamlDocument(
      baml.stringInfo(0, "WindowBrush"),
      baml.attributeInfo(3, knownType("System.Windows.Style"), 0, "TargetType"),
      baml.elementStart(knownType("System.Windows.Controls.Border")),
      baml.propertyWithExtension(
        knownProperty("Border.Background"),
        knownSerializer("System.Windows.DynamicResourceExtension"),
        0,
      ),
      baml.propertyWithExtension(
        knownProperty("Border.BorderBrush"),
        knownSerializer("System.Windows.TemplateBindingExtension"),
        knownProperty("Control.Foreground"),
      ),
      baml.propertyTypeReference(
        3,
        knownType("System.Windows.Controls.Button"),
      ),
      baml.propertyWithExtension(
        knownProperty("Control.Padding"),
        knownSerializer("System.Windows.Markup.StaticExtension") | 0x2000,
        -12,
      ),
      baml.elementEnd(),
    ),
  );
  expect(
    document.elements[0]?.properties.map(({ property, value_kind, value }) => [
      property,
      value_kind,
      value,
    ]),
  ).toEqual([
    ["Border.Background", "extension", "{DynamicResource WindowBrush}"],
    ["Border.BorderBrush", "extension", "{TemplateBinding Control.Foreground}"],
    ["Style.TargetType", "type", "{x:Type System.Windows.Controls.Button}"],
    [
      "Control.Padding",
      "extension",
      "{x:Static {x:Static SystemResourceKey#12}}",
    ],
  ]);
  expect(document.resource_references).toEqual([
    {
      element: 0,
      property: "Border.Background",
      kind: "DynamicResource",
      key: "WindowBrush",
    },
  ]);
  expect(document.bindings).toEqual([
    {
      element: 0,
      property: "Border.BorderBrush",
      kind: "TemplateBinding",
      path: "Control.Foreground",
    },
  ]);
  expect(document.limitations).toContain(
    "WPF system resource keys (SystemColors, SystemFonts, SystemParameters) are shown by their BAML ID, not their name.",
  );
});

it("decodes binary-serialized values by their known serializer", () => {
  const color = Buffer.alloc(5);
  color[0] = 1;
  color.writeUInt32LE(0xff112233, 1);
  const document = decode(
    bamlDocument(
      baml.attributeInfo(4, knownType("System.Windows.Setter"), 0, "Property"),
      baml.elementStart(knownType("System.Windows.Setter")),
      baml.propertyCustom(
        4,
        knownSerializer("System.Windows.Markup.DependencyPropertyConverter"),
        Buffer.from(
          Int16Array.of(knownProperty("UIElement.Visibility")).buffer,
        ),
      ),
      baml.propertyCustom(
        knownProperty("UIElement.Focusable"),
        knownSerializer("System.ComponentModel.BooleanConverter"),
        Buffer.of(1),
      ),
      baml.propertyCustom(
        knownProperty("Panel.Background"),
        knownSerializer("System.Windows.Markup.XamlBrushSerializer"),
        color,
      ),
      baml.propertyCustom(
        knownProperty("Path.Data"),
        knownSerializer("System.Windows.Markup.XamlPathDataSerializer"),
        Buffer.of(1, 2, 3),
      ),
      baml.elementEnd(),
    ),
  );
  expect(
    document.elements[0]?.properties.map(({ value, converter }) => [
      value,
      converter,
    ]),
  ).toEqual([
    [
      "UIElement.Visibility",
      "System.Windows.Markup.DependencyPropertyConverter",
    ],
    ["True", "System.ComponentModel.BooleanConverter"],
    ["#FF112233", "System.Windows.Markup.XamlBrushSerializer"],
    [null, "System.Windows.Markup.XamlPathDataSerializer"],
  ]);
  expect(document.coverage.status).toBe("partial");
  expect(document.limitations).toEqual([
    "1 binary-serialized value(s), such as path geometry or point collections, are named by serializer and not decoded.",
  ]);
});

it("reports complete coverage when every binary-serialized value decodes", () => {
  const color = Buffer.alloc(5);
  color[0] = 1;
  color.writeUInt32LE(0xff112233, 1);
  const document = decode(
    bamlDocument(
      baml.attributeInfo(4, knownType("System.Windows.Setter"), 0, "Property"),
      baml.elementStart(knownType("System.Windows.Setter")),
      baml.propertyCustom(
        4,
        knownSerializer("System.Windows.Markup.DependencyPropertyConverter"),
        Buffer.from(
          Int16Array.of(knownProperty("UIElement.Visibility")).buffer,
        ),
      ),
      baml.propertyCustom(
        knownProperty("UIElement.Focusable"),
        knownSerializer("System.ComponentModel.BooleanConverter"),
        Buffer.of(1),
      ),
      baml.propertyCustom(
        knownProperty("Panel.Background"),
        knownSerializer("System.Windows.Markup.XamlBrushSerializer"),
        color,
      ),
      baml.elementEnd(),
    ),
  );
  expect(document.coverage.status).toBe("complete");
  expect(document.limitations).toEqual([]);
});

it("keeps an undeclared ID visible and marks coverage partial", () => {
  const document = decode(
    bamlDocument(baml.elementStart(7), baml.elementEnd()),
  );
  expect(document.elements[0]?.type).toBe("#type7");
  expect(document.coverage.status).toBe("partial");
  expect(document.limitations[0]).toMatch(/type 7/u);
});

it.each([
  { kind: "single byte", tail: Buffer.of(0xaa) },
  { kind: "opaque span", tail: Buffer.alloc(16, 0xaa) },
  { kind: "whitespace", tail: Buffer.from(" \n\t") },
  { kind: "truncated variable record", tail: Buffer.of(5, 0x80) },
])("marks coverage partial for unread $kind after DocumentEnd", ({ tail }) => {
  const cleanBytes = windowDocument();
  const clean = decode(cleanBytes);
  expect(clean.coverage.status).toBe("complete");
  expect(clean.limitations).toEqual([]);
  expect(clean.bindings).toHaveLength(1);

  const withTrailing = decode(Buffer.concat([cleanBytes, tail]));
  expect(withTrailing.elements).toEqual(clean.elements);
  expect(withTrailing.bindings).toEqual(clean.bindings);
  expect(withTrailing.resource_references).toEqual(clean.resource_references);
  expect(withTrailing.coverage).toEqual({
    ...clean.coverage,
    status: "partial",
  });
  expect(withTrailing.limitations).toEqual([
    `${String(tail.length)} byte(s) follow DocumentEnd and were not read.`,
  ]);
});

it("refuses input that is not a complete BAML 0.96 stream", () => {
  expect(failure(Buffer.from("not baml at all, really not"))).toMatchObject({
    kind: "malformed",
    field: "header",
  });
  expect(
    failure(
      Buffer.concat([bamlHeader(95), baml.documentStart(), baml.documentEnd()]),
    ),
  ).toMatchObject({ kind: "unsupported", field: "header.reader_version" });
  expect(
    failure(
      Buffer.concat([bamlHeader(), baml.documentStart(), Buffer.of(0x7f)]),
    ),
  ).toMatchObject({ kind: "malformed", field: "record.type" });
  expect(
    failure(
      Buffer.concat([
        bamlHeader(),
        baml.documentStart(),
        baml.elementStart(-1),
      ]),
    ),
  ).toMatchObject({ kind: "truncated", field: "DocumentEnd" });
  const cut = windowDocument();
  expect(failure(cut.subarray(0, cut.length - 12))).toMatchObject({
    kind: "truncated",
  });
});

it("reports a short MSBAML header as truncated", () => {
  expect(failure(bamlHeader().subarray(0, 20))).toMatchObject({
    kind: "truncated",
    format: "baml",
    field: "header",
    extent: { availableBytes: 20, requiredBytes: 28 },
  });
  expect(failure(bamlHeader().subarray(0, 12))).toMatchObject({
    kind: "truncated",
    format: "baml",
    field: "header",
    extent: { availableBytes: 12, requiredBytes: 16 },
  });
});

it("requires the full suffix of each text record inside its declared size", () => {
  const element = (record: Buffer) =>
    bamlDocument(
      baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
      record,
      baml.elementEnd(),
    );
  for (const [field, record, required] of [
    ["TextWithConverter", baml.textWithConverter, 2],
    ["LiteralContent", baml.literalContent, 8],
  ] as const) {
    for (let width = 0; width < required; width += 1)
      expect(failure(element(record("hi", Buffer.alloc(width))))).toMatchObject(
        {
          kind: "malformed",
          format: "baml",
          field,
        },
      );
    expect(
      decode(element(record("hi", Buffer.alloc(required)))).elements[0]
        ?.content,
    ).toEqual(["hi"]);
  }
  expect(decode(element(baml.text("hi"))).elements[0]?.content).toEqual(["hi"]);
});

it("stops at its record and element budgets", () => {
  expect(failure(windowDocument(), { max_records: 5 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_records", maximum: 5 },
  });
  expect(failure(windowDocument(), { max_elements: 2 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_elements", maximum: 2 },
  });
});

it("names WPF's known IDs as the pinned dotnet/wpf source numbers them", () => {
  const document = decode(
    bamlDocument(
      baml.elementStart(-254),
      baml.propertyWithConverter(-49, "4", -759),
      baml.complexStart(-213),
      baml.elementStart(-638),
      baml.defAttribute("Caption", -1),
      baml.complexStart(-110),
      baml.elementStart(-20),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(
    document.elements.map(({ type, property }) => [type, property]),
  ).toEqual([
    ["System.Windows.Controls.Grid", null],
    ["System.Windows.Controls.TextBlock", "Panel.Children"],
    ["System.Windows.Data.Binding", "TextBlock.Text"],
  ]);
  expect(document.elements[0]?.properties[0]).toMatchObject({
    property: "FrameworkElement.Margin",
    converter: "System.Windows.Documents.ZoomPercentageConverter",
  });
  expect(document.elements[1]).toMatchObject({
    name: "Caption",
    properties: [{ property: "x:Name", value: "Caption" }],
  });
});

it("gives the bindings of nested binding containers the outer target", () => {
  const document = decode(
    bamlDocument(
      baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
      baml.complexStart(knownProperty("TextBlock.Text")),
      baml.elementStart(knownType("System.Windows.Data.PriorityBinding")),
      baml.elementStart(knownType("System.Windows.Data.MultiBinding")),
      baml.elementStart(knownType("System.Windows.Data.Binding")),
      baml.constructorParametersStart(),
      baml.text("First"),
      baml.constructorParametersEnd(),
      baml.elementEnd(),
      baml.elementEnd(),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.bindings).toEqual([
    { element: 3, property: "TextBlock.Text", kind: "Binding", path: "First" },
  ]);
});

it("counts every reported copy of a declared name against max_text_bytes", () => {
  const name = `Contoso.${"Wide".repeat(64)}`;
  const document = bamlDocument(
    baml.typeInfo(0, 1, name),
    baml.attributeInfo(1, knownType("System.Windows.Style"), 0, "TargetType"),
    baml.elementStart(knownType("System.Windows.Style")),
    ...Array.from({ length: 20 }, () => baml.propertyTypeReference(1, 0)),
    baml.elementEnd(),
  );
  expect(decode(document).elements[0]?.properties).toHaveLength(20);
  expect(failure(document, { max_text_bytes: 4096 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: 4096 },
  });
});

it("counts the assembly name each declared type reports", () => {
  const document = bamlDocument(
    baml.assemblyInfo(1, `Contoso.${"Wide".repeat(256)}`),
    ...Array.from({ length: 8 }, (_, index) =>
      baml.typeInfo(index, 1, `Contoso.T${String(index)}`),
    ),
  );
  expect(decode(document).types).toHaveLength(8);
  expect(failure(document, { max_text_bytes: 4096 })).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: 4096 },
  });
});

it("refuses property elements outside an element and deferred content past its section", () => {
  expect(
    failure(
      bamlDocument(
        baml.elementStart(knownType("System.Windows.Controls.Grid")),
        baml.complexStart(knownProperty("Panel.Children")),
        baml.complexStart(knownProperty("Panel.Children")),
        baml.complexEnd(),
        baml.complexEnd(),
        baml.elementEnd(),
      ),
    ),
  ).toMatchObject({ kind: "malformed", field: "PropertyComplexStart" });
  const dictionary = knownType("System.Windows.ResourceDictionary");
  const value = Buffer.concat([
    baml.elementStart(knownType("System.Windows.Media.SolidColorBrush")),
    baml.elementEnd(),
  ]);
  const oversized = bamlDocument(
    baml.elementStart(dictionary),
    baml.deferable(value),
    baml.elementEnd(),
  );
  const start = oversized.indexOf(Buffer.of(37, value.length, 0, 0, 0));
  oversized.writeInt32LE(0x7fff, start + 1);
  expect(failure(oversized)).toMatchObject({
    kind: "malformed",
    field: "DeferableContentStart",
  });
});

it("keeps a dictionary whose keys match no value element", () => {
  const dictionary = knownType("System.Windows.ResourceDictionary");
  const panel = knownType("System.Windows.Controls.StackPanel");
  const panelKey = "{x:Type System.Windows.Controls.StackPanel}";
  const brush = "System.Windows.Media.SolidColorBrush";
  const grid = "System.Windows.Controls.Grid";
  const inspect = (...content: Buffer[]) => {
    const { elements, coverage, limitations } = decode(
      bamlDocument(
        baml.stringInfo(0, "Accent"),
        baml.elementStart(dictionary),
        baml.deferable(...content),
        baml.elementEnd(),
        baml.elementStart(knownType(grid)),
        baml.elementEnd(),
      ),
    );
    return {
      keys: elements.map(({ type, key }) => [type, key]),
      coverage: coverage.status,
      limitations,
    };
  };
  const detached = (...keys: string[]) => ({
    coverage: "partial",
    limitations: [
      `${String(keys.length)} dictionary key(s) match no value element: ${keys.join(", ")}. Other keys in the same dictionary may name the wrong element, and its static resource references are shown as #staticResource with their index.`,
    ],
  });
  const value = [baml.elementStart(knownType(brush)), baml.elementEnd()];

  expect(inspect(baml.keyType(panel, 0))).toEqual({
    keys: [
      ["System.Windows.ResourceDictionary", null],
      [grid, null],
    ],
    ...detached(panelKey),
  });
  for (const position of [-1, 1, 5, 10])
    expect(
      inspect(baml.keyString(0, position), baml.keyType(panel, 0), ...value),
    ).toEqual({
      keys: [
        ["System.Windows.ResourceDictionary", null],
        [brush, panelKey],
        [grid, null],
      ],
      ...detached("Accent"),
    });
  expect(inspect(baml.keyString(0, 0), ...value)).toMatchObject({
    keys: [
      ["System.Windows.ResourceDictionary", null],
      [brush, "Accent"],
      [grid, null],
    ],
    coverage: "complete",
    limitations: [],
  });
});

it("reports a dictionary key that points back into its header as detached", () => {
  const dictionary = knownType("System.Windows.ResourceDictionary");
  const extension = knownType("System.Windows.Markup.StaticExtension");
  const brush = knownType("System.Windows.Media.SolidColorBrush");
  const keyEnd = baml.keyElementEnd();
  const headerSize = baml.keyElementStart(extension, 0).length + keyEnd.length;
  const report = decode(
    bamlDocument(
      baml.elementStart(dictionary),
      baml.deferable(
        baml.keyElementStart(extension, -headerSize),
        keyEnd,
        baml.elementStart(brush),
        baml.elementEnd(),
      ),
      baml.elementEnd(),
    ),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations[0]).toContain(
    "1 dictionary key(s) match no value element: {x:Static}.",
  );
});

it("does not resolve static resources in a dictionary whose keys are misplaced", () => {
  const dictionary = knownType("System.Windows.ResourceDictionary");
  const border = knownType("System.Windows.Controls.Border");
  const background = knownProperty("Control.Background");
  const value = Buffer.concat([
    baml.elementStart(border),
    baml.propertyWithStaticResourceId(background, 0),
    baml.elementEnd(),
  ]);
  const section = (firstPosition: number, ...extraKeys: Buffer[]) =>
    baml.deferable(
      baml.keyString(0, firstPosition),
      baml.optimizedStaticResource(0, 2),
      baml.keyString(1, firstPosition + value.length),
      baml.optimizedStaticResource(0, 3),
      ...extraKeys,
      value,
      value,
    );
  const inspect = (...content: Buffer[]) =>
    decode(
      bamlDocument(
        ...["A", "B", "Red", "Blue"].map((name, id) =>
          baml.stringInfo(id, name),
        ),
        baml.elementStart(dictionary),
        ...content,
        baml.elementEnd(),
      ),
    );
  const keys = (document: BamlDocument) =>
    document.resource_references.map(({ key }) => key);

  expect(keys(inspect(section(0)))).toEqual(["Red", "Blue"]);
  const shifted = inspect(
    section(value.length, baml.keyType(border, 0)),
    baml.elementStart(dictionary),
    section(0),
    baml.elementEnd(),
  );
  expect(keys(shifted)).toEqual([
    "#staticResource0",
    "#staticResource0",
    "Red",
    "Blue",
  ]);
  expect(shifted.elements[1]?.properties[0]?.value).toBe(
    "{StaticResource #staticResource0}",
  );
  expect(shifted.coverage.status).toBe("partial");
  expect(shifted.limitations).toHaveLength(1);
});

it("does not charge the names it leaves unresolved in a misplaced dictionary", () => {
  const border = knownType("System.Windows.Controls.Border");
  const background = knownProperty("Control.Background");
  const name = "R".repeat(2000);
  const value = Buffer.concat([
    baml.elementStart(border),
    ...Array.from({ length: 10 }, () =>
      baml.propertyWithStaticResourceId(background, 0),
    ),
    baml.elementEnd(),
  ]);
  const document = bamlDocument(
    baml.stringInfo(0, "A"),
    baml.stringInfo(1, name),
    baml.elementStart(knownType("System.Windows.ResourceDictionary")),
    baml.deferable(
      baml.keyString(0, 0),
      baml.optimizedStaticResource(0, 1),
      baml.keyType(border, value.length),
      value,
    ),
    baml.elementEnd(),
  );
  const { resource_references: references } = decode(document, {
    max_text_bytes: 8192,
  });
  expect(references).toHaveLength(10);
  expect(new Set(references.map(({ key }) => key))).toEqual(
    new Set(["#staticResource0"]),
  );
});

it("reports a key whose value element follows DocumentEnd", () => {
  const { elements, limitations } = decode(
    bamlDocument(
      baml.stringInfo(0, "Accent"),
      baml.elementStart(knownType("System.Windows.ResourceDictionary")),
      baml.deferable(
        baml.keyString(0, 1),
        Buffer.from([0x02]),
        baml.elementStart(knownType("System.Windows.Controls.Grid")),
      ),
    ),
  );
  expect(elements.map(({ key }) => key)).toEqual([null]);
  expect(limitations).toContainEqual(
    expect.stringContaining(
      "1 dictionary key(s) match no value element: Accent.",
    ),
  );
});

it.each([
  ["Byte 0x0 is not a BAML record type", [0x00]],
  ["Text size is too small", [0x10, 0x00]],
  ["Text record is truncated", [0x10, 0x05, 0x01]],
])("refuses a record with broken framing: %s", (message, record) => {
  const document = Buffer.concat([
    bamlDocument().subarray(0, -1),
    Buffer.from(record),
  ]);
  expect(() => decode(document)).toThrow(message);
});

it("reports the first malformed record after dictionary keys", () => {
  const document = Buffer.concat([
    bamlDocument(
      baml.stringInfo(0, "Accent"),
      baml.elementStart(knownType("System.Windows.ResourceDictionary")),
      baml.deferable(
        baml.keyString(0, 0),
        baml.elementStart(knownType("System.Windows.Controls.Grid")),
        baml.elementEnd(),
      ),
      baml.elementEnd(),
    ).subarray(0, -1),
    Buffer.from([0x10, 0x03, 0x01, 0xff, 0xff]),
  ]);
  expect(() => decode(document)).toThrow("Text is not valid UTF-8");
});

it("reports a key that points into nested deferred content", () => {
  const dictionary = knownType("System.Windows.ResourceDictionary");
  const inner = Buffer.concat([
    baml.elementStart(knownType("System.Windows.Controls.Grid")),
    baml.elementEnd(),
  ]);
  const before = Buffer.concat([
    baml.elementStart(dictionary),
    baml.deferable(baml.keyString(1, 0)),
  ]);
  const { elements, limitations } = decode(
    bamlDocument(
      baml.stringInfo(0, "Outer"),
      baml.stringInfo(1, "Inner"),
      baml.elementStart(dictionary),
      baml.deferable(
        baml.keyString(0, before.length),
        baml.elementStart(dictionary),
        baml.deferable(baml.keyString(1, 0), inner),
        baml.elementEnd(),
      ),
      baml.elementEnd(),
    ),
  );
  expect(elements.map(({ key }) => key)).toEqual([null, null, "Inner"]);
  expect(limitations).toEqual([
    expect.stringContaining(
      "1 dictionary key(s) match no value element: Outer.",
    ),
  ]);
});

const eventAndBindingDocument = () =>
  bamlDocument(
    baml.assemblyInfo(1, "App, Version=1.0.0.0"),
    baml.typeInfo(0, 1, "App.MainWindow"),
    baml.attributeInfo(
      0,
      knownType("System.Windows.Controls.Primitives.ButtonBase"),
      0,
      "Click",
    ),
    baml.attributeInfo(1, 0, 0, "CustomReady"),
    baml.attributeInfo(2, knownType("System.Windows.Data.Binding"), 0, "Path"),
    baml.attributeInfo(
      3,
      knownType("System.Windows.Data.Binding"),
      0,
      "ElementName",
    ),
    baml.attributeInfo(4, knownType("System.Windows.Data.Binding"), 0, "Mode"),
    baml.attributeInfo(
      5,
      knownType("System.Windows.Data.Binding"),
      0,
      "Converter",
    ),
    baml.attributeInfo(
      6,
      knownType("System.Windows.Data.Binding"),
      0,
      "RelativeSource",
    ),
    baml.attributeInfo(
      7,
      knownType("System.Windows.Data.RelativeSource"),
      0,
      "Mode",
    ),
    baml.attributeInfo(
      8,
      knownType("System.Windows.Data.RelativeSource"),
      0,
      "AncestorType",
    ),
    baml.stringInfo(0, "BoolToVis"),
    baml.stringInfo(1, "Class"),
    baml.elementStart(0),
    baml.defAttribute("App.CodeBehindWindow", 1),
    baml.clrEvent(1, "OnCustomReady"),
    baml.connectionId(7),
    baml.elementStart(knownType("System.Windows.Controls.Button")),
    baml.routedEvent(0, "Save_Click"),
    baml.defAttribute("SaveButton", -1),
    baml.connectionId(12),
    baml.complexStart(knownProperty("ContentControl.Content")),
    baml.elementStart(knownType("System.Windows.Data.Binding")),
    baml.property(2, "Text"),
    baml.property(3, "InputBox"),
    baml.property(4, "TwoWay"),
    baml.propertyWithExtension(
      5,
      knownSerializer("System.Windows.StaticResourceExtension"),
      0,
    ),
    baml.complexStart(6),
    baml.elementStart(knownType("System.Windows.Data.RelativeSource")),
    baml.property(7, "FindAncestor"),
    baml.propertyTypeReference(8, 0),
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
    baml.elementEnd(),
  );

it("correlates routed and CLR event handlers with element, connection and class", () => {
  const document = decode(eventAndBindingDocument());
  expect(document.event_handlers).toEqual([
    {
      element: 0,
      element_type: "App.MainWindow",
      element_name: null,
      connection_id: 7,
      event: "MainWindow.CustomReady",
      handler: "OnCustomReady",
      class_name: "App.CodeBehindWindow",
    },
    {
      element: 1,
      element_type: "System.Windows.Controls.Button",
      element_name: "SaveButton",
      connection_id: 12,
      event: "ButtonBase.Click",
      handler: "Save_Click",
      class_name: "App.CodeBehindWindow",
    },
  ]);
});

it("extracts rich Binding clauses from properties and child elements", () => {
  const document = decode(eventAndBindingDocument());
  expect(document.bindings).toEqual([
    {
      element: 2,
      property: "ContentControl.Content",
      kind: "Binding",
      path: "Text",
      element_name: "InputBox",
      mode: "TwoWay",
      converter: "{StaticResource BoolToVis}",
      relative_source:
        "{RelativeSource Mode=FindAncestor, AncestorType={x:Type App.MainWindow}}",
    },
  ]);
});

it("charges correlated event handlers and rich Binding clauses against max_text_bytes", () => {
  const longClass = `App.${"Class".repeat(120)}`;
  const longHandler = `Handle_${"Event".repeat(120)}`;
  const docWithEvents = bamlDocument(
    baml.assemblyInfo(1, "App"),
    baml.typeInfo(0, 1, "App.View"),
    baml.attributeInfo(
      0,
      knownType("System.Windows.Controls.Primitives.ButtonBase"),
      0,
      "Click",
    ),
    baml.stringInfo(0, "Class"),
    baml.elementStart(0),
    baml.defAttribute(longClass, 0),
    ...Array.from({ length: 6 }, () =>
      Buffer.concat([
        baml.elementStart(knownType("System.Windows.Controls.Button")),
        baml.routedEvent(0, longHandler),
        baml.elementEnd(),
      ]),
    ),
    baml.elementEnd(),
  );
  expect(decode(docWithEvents).event_handlers).toHaveLength(6);
  const unchargedEventBudget =
    Buffer.byteLength(longClass, "utf8") * 2 +
    Buffer.byteLength(longHandler, "utf8") * 6 +
    1024;
  expect(
    failure(docWithEvents, { max_text_bytes: unchargedEventBudget }),
  ).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: unchargedEventBudget },
  });

  const longElement = `Box_${"Name".repeat(200)}`;
  const docWithBinding = bamlDocument(
    baml.attributeInfo(
      0,
      knownType("System.Windows.Data.Binding"),
      0,
      "ElementName",
    ),
    baml.attributeInfo(1, knownType("System.Windows.Data.Binding"), 0, "Mode"),
    baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
    baml.complexStart(knownProperty("TextBlock.Text")),
    baml.elementStart(knownType("System.Windows.Data.Binding")),
    baml.property(0, longElement),
    baml.property(1, "OneWayToSource"),
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
  );
  expect(decode(docWithBinding).bindings).toHaveLength(1);
  const singleCopyBytes = Buffer.byteLength(longElement, "utf8");
  expect(
    failure(docWithBinding, { max_text_bytes: singleCopyBytes * 2 - 1 }),
  ).toMatchObject({
    kind: "limit",
    limit: { name: "max_text_bytes", maximum: singleCopyBytes * 2 - 1 },
  });
});

it("falls back to root class name and resolves child-element Binding converters", () => {
  const document = decode(
    bamlDocument(
      baml.assemblyInfo(1, "App, Version=1.0.0.0"),
      baml.typeInfo(0, 1, "App.ShellWindow"),
      baml.typeInfo(1, 1, "App.BoolToVisConverter"),
      baml.attributeInfo(0, 0, 0, "Loaded"),
      baml.attributeInfo(
        1,
        knownType("System.Windows.Data.Binding"),
        0,
        "Converter",
      ),
      baml.elementStart(0),
      baml.routedEvent(0, "OnShellLoaded"),
      baml.complexStart(knownProperty("ContentControl.Content")),
      baml.elementStart(knownType("System.Windows.Data.Binding")),
      baml.constructorParametersStart(),
      baml.text("IsReady"),
      baml.constructorParametersEnd(),
      baml.complexStart(1),
      baml.elementStart(1),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.event_handlers).toEqual([
    {
      element: 0,
      element_type: "App.ShellWindow",
      element_name: null,
      connection_id: null,
      event: "ShellWindow.Loaded",
      handler: "OnShellLoaded",
      class_name: "App.ShellWindow",
    },
  ]);
  expect(document.bindings).toEqual([
    {
      element: 1,
      property: "ContentControl.Content",
      kind: "Binding",
      path: "IsReady",
      converter: "App.BoolToVisConverter",
    },
  ]);
});

it("preserves validation of legacy BAML documents without event_handlers or rich binding clauses", () => {
  const decoded = decode(windowDocument());
  const { event_handlers: _omitted, ...legacy } = decoded;
  expect(bamlDocumentSchema.parse(legacy)).toEqual(legacy);
});

it("preserves StaticExtension converter members and nested TypeExtension ancestor types", () => {
  const document = decode(
    bamlDocument(
      baml.assemblyInfo(1, "App, Version=1.0.0.0"),
      baml.typeInfo(0, 1, "App.MainWindow"),
      baml.attributeInfo(
        0,
        knownType("System.Windows.Data.Binding"),
        0,
        "Converter",
      ),
      baml.attributeInfo(
        1,
        knownType("System.Windows.Data.Binding"),
        0,
        "RelativeSource",
      ),
      baml.attributeInfo(
        2,
        knownType("System.Windows.Markup.StaticExtension"),
        0,
        "Member",
      ),
      baml.attributeInfo(
        3,
        knownType("System.Windows.Data.RelativeSource"),
        0,
        "Mode",
      ),
      baml.attributeInfo(
        4,
        knownType("System.Windows.Data.RelativeSource"),
        0,
        "AncestorType",
      ),
      baml.attributeInfo(
        5,
        knownType("System.Windows.Markup.TypeExtension"),
        0,
        "TypeName",
      ),
      baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
      baml.complexStart(knownProperty("TextBlock.Text")),
      baml.elementStart(knownType("System.Windows.Data.Binding")),
      baml.constructorParametersStart(),
      baml.text("Title"),
      baml.constructorParametersEnd(),
      baml.complexStart(0),
      baml.elementStart(knownType("System.Windows.Markup.StaticExtension")),
      baml.property(2, "local:Converters.BoolToVis"),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.complexStart(1),
      baml.elementStart(knownType("System.Windows.Data.RelativeSource")),
      baml.property(3, "FindAncestor"),
      baml.complexStart(4),
      baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      baml.property(5, "local:MainWindow"),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
    ),
  );
  expect(document.bindings).toEqual([
    {
      element: 1,
      property: "TextBlock.Text",
      kind: "Binding",
      path: "Title",
      converter: "{x:Static Member=local:Converters.BoolToVis}",
      relative_source:
        "{RelativeSource Mode=FindAncestor, AncestorType={x:Type TypeName=local:MainWindow}}",
    },
  ]);
});

it("refuses nested Binding extensions whose expanded text exceeds max_text_bytes", () => {
  const depth = 60;
  const openNest = Buffer.concat(
    Array.from({ length: depth }, () =>
      Buffer.concat([
        baml.complexStart(1),
        baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      ]),
    ),
  );
  const closeNest = Buffer.concat(
    Array.from({ length: depth }, () =>
      Buffer.concat([baml.elementEnd(), baml.complexEnd()]),
    ),
  );
  const nestedInBinding = bamlDocument(
    baml.attributeInfo(
      0,
      knownType("System.Windows.Data.Binding"),
      0,
      "RelativeSource",
    ),
    baml.attributeInfo(
      1,
      knownType("System.Windows.Data.RelativeSource"),
      0,
      "AncestorType",
    ),
    baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
    baml.complexStart(knownProperty("TextBlock.Text")),
    baml.elementStart(knownType("System.Windows.Data.Binding")),
    baml.complexStart(0),
    baml.elementStart(knownType("System.Windows.Data.RelativeSource")),
    openNest,
    closeNest,
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
    baml.complexEnd(),
    baml.elementEnd(),
  );
  const parsedBytes =
    Buffer.byteLength("System.Windows.Controls.TextBlock") +
    Buffer.byteLength("System.Windows.Data.Binding") +
    Buffer.byteLength("TextBlock.Text") +
    Buffer.byteLength("System.Windows.Data.RelativeSource") +
    Buffer.byteLength("Binding.RelativeSource") +
    depth *
      (Buffer.byteLength("System.Windows.Markup.TypeExtension") +
        Buffer.byteLength("RelativeSource.AncestorType"));
  const expanded = `{RelativeSource${" AncestorType={x:Type".repeat(depth)}${"}".repeat(depth + 1)}`;
  const maximum = parsedBytes + Buffer.byteLength(expanded) - 1;
  expect(decode(nestedInBinding).bindings[0]?.relative_source).toBe(expanded);
  expect(failure(nestedInBinding, { max_text_bytes: maximum })).toMatchObject({
    kind: "limit",
    field: "extension",
    limit: { name: "max_text_bytes", maximum },
  });
});

it("does not charge unused nested extensions against max_text_bytes", () => {
  const depth = 250;
  const nested = Buffer.concat([
    baml.elementStart(knownType("System.Windows.Controls.ContentControl")),
    ...Array.from({ length: depth }, () =>
      Buffer.concat([
        baml.complexStart(0),
        baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      ]),
    ),
    ...Array.from({ length: depth }, () =>
      Buffer.concat([baml.elementEnd(), baml.complexEnd()]),
    ),
    baml.elementEnd(),
  ]);
  const document = bamlDocument(
    baml.attributeInfo(
      0,
      knownType("System.Windows.Data.RelativeSource"),
      0,
      "AncestorType",
    ),
    nested,
  );
  const decoded = decode(document);
  expect(decoded.elements).toHaveLength(depth + 1);
  expect(decoded.bindings).toEqual([]);
  const tightBudget =
    Buffer.byteLength("System.Windows.Controls.ContentControl", "utf8") +
    depth *
      (Buffer.byteLength("System.Windows.Markup.TypeExtension", "utf8") +
        Buffer.byteLength("RelativeSource.AncestorType", "utf8")) +
    256;
  expect(
    decode(document, { max_text_bytes: tightBudget }).elements,
  ).toHaveLength(depth + 1);
});

it("retains nested resource-key properties inside static resources and charges them", () => {
  const style = knownType("System.Windows.Style");
  const document = bamlDocument(
    baml.stringInfo(0, "Base"),
    baml.attributeInfo(
      0,
      knownType("System.Windows.StaticResourceExtension"),
      0,
      "ResourceKey",
    ),
    baml.attributeInfo(
      1,
      knownType("System.Windows.ComponentResourceKey"),
      0,
      "TypeInTargetAssembly",
    ),
    baml.attributeInfo(
      2,
      knownType("System.Windows.Markup.TypeExtension"),
      0,
      "TypeName",
    ),
    baml.elementStart(knownType("System.Windows.ResourceDictionary")),
    baml.deferable(
      baml.keyString(0, 0),
      baml.staticResourceStart(
        knownType("System.Windows.StaticResourceExtension"),
      ),
      baml.complexStart(0),
      baml.elementStart(knownType("System.Windows.ComponentResourceKey")),
      baml.complexStart(1),
      baml.elementStart(knownType("System.Windows.Markup.TypeExtension")),
      baml.property(2, "local:Theme"),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.elementEnd(),
      baml.complexEnd(),
      baml.staticResourceEnd(),
      baml.elementStart(style),
      baml.propertyWithStaticResourceId(knownProperty("Control.Background"), 0),
      baml.elementEnd(),
    ),
    baml.elementEnd(),
  );
  const expanded =
    "{ComponentResourceKey TypeInTargetAssembly={x:Type TypeName=local:Theme}}";
  const decoded = decode(document);
  expect(decoded.elements[4]?.properties).toEqual([
    {
      property: "Control.Background",
      value_kind: "static-resource",
      value: `{StaticResource ${expanded}}`,
      converter: null,
    },
  ]);
  expect(decoded.resource_references).toEqual([
    {
      element: 4,
      property: "Control.Background",
      kind: "StaticResource",
      key: expanded,
    },
  ]);
  const parsedBytes =
    Buffer.byteLength("System.Windows.ResourceDictionary") +
    Buffer.byteLength("System.Windows.StaticResourceExtension") +
    Buffer.byteLength("System.Windows.ComponentResourceKey") +
    Buffer.byteLength("StaticResourceExtension.ResourceKey") +
    Buffer.byteLength("System.Windows.Markup.TypeExtension") +
    Buffer.byteLength("ComponentResourceKey.TypeInTargetAssembly") +
    Buffer.byteLength("TypeExtension.TypeName") +
    Buffer.byteLength("local:Theme");
  const maximum =
    parsedBytes +
    Buffer.byteLength("Base") +
    Buffer.byteLength("TypeInTargetAssembly={x:Type TypeName=local:Theme}") +
    Buffer.byteLength(expanded) -
    1;
  expect(failure(document, { max_text_bytes: maximum })).toMatchObject({
    kind: "limit",
    field: "extension",
    limit: { name: "max_text_bytes", maximum },
  });
});

it("counts the next byte needed at the end of a BAML stream or in a size prefix", () => {
  const prefix = Buffer.concat([bamlHeader(), baml.documentStart()]);
  expect(failure(prefix)).toMatchObject({
    kind: "truncated",
    field: "DocumentEnd",
    offset: prefix.length,
    extent: { availableBytes: 0, requiredBytes: 1 },
  });
  for (const size of [
    Buffer.alloc(0),
    Buffer.of(0x80),
    Buffer.of(0x80, 0x80),
  ]) {
    const bytes = Buffer.concat([prefix, Buffer.of(5), size]);
    expect(failure(bytes)).toMatchObject({
      kind: "truncated",
      field: "record.size",
      offset: prefix.length + 1,
      extent: { availableBytes: size.length, requiredBytes: size.length + 1 },
    });
  }
});
