import { metroContext } from "../../../tests/fixtures/javascriptMetroContext.js";
import * as t from "@babel/types";
import { expect, it, vi } from "vitest";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";
import { indexJavaScriptBindingsWithReceiversSteps } from "./javascriptSemanticAnalysis.js";
import * as semanticTraversal from "./javascriptSemanticTraversal.js";
import * as effectLog from "./javascriptSemanticEffectLog.js";
import {
  completeSemanticSteps as complete,
  traverseJavaScriptAst,
} from "./javascriptSemanticTraversal.js";
import { JavaScriptRouteScan } from "./javascriptRouteScan.js";
import { classifyNextAppRoutePath } from "./javascriptRoutePaths.js";

const analyze = (source: string, budget?: number, sourcePath?: string) => {
  const file = parseJavaScriptSource(source, sourcePath);
  if (file === null) throw new Error("fixture must parse");
  const index = complete(
    indexJavaScriptBindingsWithReceiversSteps(file.program),
  );
  complete(index.indexAmbientWritesSteps());
  const scan = complete(
    JavaScriptRouteScan.createSteps(file, index, undefined, budget),
  );
  traverseJavaScriptAst(file, {
    enter: (node, parent) => {
      scan.inspect(node, parent);
    },
  });
  return complete(scan.finishSteps());
};

it("reads route-record keys at most once beyond inspecting each property", () => {
  const count = 128;
  const source = ["candidate", "router"]
    .map(
      (name) =>
        `const ${name} = { ${Array.from({ length: count }, (_, i) => `path: "${name}${String(i)}"`).join(", ")}${name === "router" ? ", component: Page" : ""} };`,
    )
    .join("\n");
  const file = parseJavaScriptSource(source);
  if (file === null) throw new Error("fixture must parse");
  const index = complete(
    indexJavaScriptBindingsWithReceiversSteps(file.program),
  );
  complete(index.indexAmbientWritesSteps());
  const facts: { value: string; interpretation: "candidate" | undefined }[] =
    [];
  const scan = complete(
    JavaScriptRouteScan.createSteps(file, index, (fact) => {
      facts.push({ value: fact.value, interpretation: fact.interpretation });
    }),
  );
  let inspecting = false;
  let propertyCount = 0;
  let keyReads = 0;
  traverseJavaScriptAst(file, {
    enter: (node) => {
      if (!t.isObjectProperty(node)) return;
      propertyCount += 1;
      const key = node.key;
      Object.defineProperty(node, "key", {
        enumerable: true,
        configurable: true,
        get: () => {
          if (inspecting) keyReads += 1;
          return key;
        },
      });
    },
  });
  traverseJavaScriptAst(file, {
    enter: (node, parent) => {
      inspecting = true;
      try {
        scan.inspect(node, parent);
      } finally {
        inspecting = false;
      }
    },
  });
  expect(facts).toEqual(
    ["candidate", "router"].flatMap((name) =>
      Array.from({ length: count }, (_, i) => ({
        value: `${name}${String(i)}`,
        interpretation: name === "candidate" ? "candidate" : undefined,
      })),
    ),
  );
  expect(keyReads).toBeLessThanOrEqual(propertyCount * 2);
});

it("keeps an index flag unknown before its initializer runs", () => {
  const facts = analyze(
    "createBrowserRouter([{index:INDEX,Component:Home}]);const INDEX=true;",
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toMatchObject([
    { reason: expect.stringContaining("index-route flag") },
  ]);
});

it.each([
  ["var INDEX=true;globalThis.INDEX=false;", "INDEX"],
  ['var INDEX=true;window["INDEX"]=false;', "INDEX"],
  ["var INDEX=true;const host=globalThis;host.INDEX=false;", "INDEX"],
  ["var INDEX=false;globalThis.INDEX=true;", "INDEX"],
  ["var INDEX=true;const FLAG=INDEX;", "FLAG"],
  ["var INDEX=true;", "(INDEX as boolean)"],
  [
    "export type Marker = string;var INDEX=true;globalThis.INDEX=false;",
    "INDEX",
  ],
] as const)(
  "keeps script program-var index proofs unknown: %s %s",
  (prefix, flag) => {
    const facts = analyze(
      `${prefix}createBrowserRouter([{index:${flag},children:[{path:'child'}]},{path:'/known'}]);`,
    );
    expect(facts.candidates.map(({ path }) => path)).toEqual([
      "/child",
      "/known",
    ]);
    expect(facts.unresolved).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("index-route flag"),
      }),
    ]);
  },
);

it("retains a program-var route tree and reports its unresolved ownership", () => {
  const facts = analyze(
    "var ROUTES=[{path:'/reports',children:[{path:'child'}]}];createBrowserRouter(ROUTES);",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/reports",
    "/reports/child",
  ]);
  expect(facts.unresolved).toMatchObject([
    { reason: expect.stringContaining("unisolated program variable") },
  ]);
});

it.each([
  "var PATH='/a';const host=globalThis;host.PATH='/b';createBrowserRouter([{path:PATH}]);",
  "var PATH='/a';createBrowserRouter([{path:PATH}]);",
] as const)(
  "never asserts an unisolated program-var parent segment: %s",
  (source) => {
    const facts = analyze(source);
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("parent segment is unknown"),
      }),
    ]);
  },
);

it.each([
  "var PATH='/reports/stale';globalThis.PATH='/other';createBrowserRouter([{path:PATH},{path:'/reports'}]);",
  "var PATH='/reports/stale';const ALIAS=(PATH as string);createBrowserRouter([{path:ALIAS},{path:'/reports'}]);",
  "var PATH='/reports/stale';createBrowserRouter([{route:PATH,component:View},{path:'/reports'}]);",
  "var PATH='/reports/stale';defineRoutes({stale:{_$:PATH},known:{_$:'/reports'}});",
  "var TARGET='/reports/stale';router.push(TARGET);createBrowserRouter([{path:'/reports'}]);",
  "var TARGET='/reports/stale';const NAV={pathname:TARGET};router.push(NAV);createBrowserRouter([{path:'/reports'}]);",
] as const)(
  "does not re-admit an unisolated route value as an independent constant: %s",
  (source) => {
    const facts = analyze(source + "const independent='/reports/help';");
    expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
      "/reports",
      "/reports/help",
    ]);
    expect(
      facts.candidates.find(({ path }) => path === "/reports/help"),
    ).toMatchObject({
      mechanism: "route-string-constant",
    });
    expect(facts.unresolved).not.toEqual([]);
  },
);

it("keeps a navigation data path out of the route candidates", () => {
  const facts = analyze(
    "var SHARED={query:{path:'/data'}};router.push({pathname:'/reports',query:SHARED.query});",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/reports"]);
});

it("keeps unrelated routes that share the unisolated data object", () => {
  const facts = analyze(
    "var SHARED={query:{path:'/data',Component:View},route:{path:'/independent',Component:View}};const HOLD=SHARED;router.push({pathname:'/reports',query:HOLD.query});",
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/reports",
  ]);
});

it("keeps literal child routes that an unisolated children array carries", () => {
  const facts = analyze(
    "var children=[{path:'/kept',Component:View}];const config={path:'/parent',children};",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/parent",
    "/kept",
  ]);
  expect(facts.unresolved.map(({ reason }) => reason)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("unisolated program variable"),
    ]),
  );
});

it.each([
  "var TARGET='/t';globalThis.TARGET='/u';router.push(TARGET);",
  "var NAV={pathname:'/x'};globalThis.NAV={pathname:'/y'};router.push(NAV);",
] as const)(
  "never asserts an unisolated program-var navigation destination: %s",
  (source) => {
    const facts = analyze(source);
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("unisolated program variable"),
      }),
    ]);
  },
);

it.each([
  ["const PATH='/a';globalThis.PATH='/b';", "routes.js"],
  ["var PATH='/a';globalThis.PATH='/b';", "routes.mjs"],
] as const)("keeps a proven segment proof: %s %s", (prefix, path) => {
  const facts = analyze(
    `${prefix}createBrowserRouter([{path:PATH}]);`,
    undefined,
    path,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/a"]);
  expect(facts.unresolved).toEqual([]);
});

it.each([
  ["const INDEX=true;globalThis.INDEX=false;", ""],
  ["let INDEX=true;globalThis.INDEX=false;", ""],
  ["export {};var INDEX=true;globalThis.INDEX=false;", ""],
  ["function make(){var INDEX=true;globalThis.INDEX=false;", "}make();"],
] as const)(
  "preserves lexical, module and function-local index proofs: %s",
  (prefix, suffix) => {
    const facts = analyze(
      `${prefix}createBrowserRouter([{index:INDEX,children:[{path:'child'}]}]);${suffix}`,
    );
    expect(facts.candidates.map(({ path }) => path)).toEqual(["/", "/child"]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each(["routes.cjs", "routes.cts", "routes.mjs", "routes.mts"])(
  "preserves parser-proven runtime isolation for %s",
  (path) => {
    const facts = analyze(
      "var INDEX=true;globalThis.INDEX=false;createBrowserRouter([{index:INDEX}]);",
      undefined,
      path,
    );
    expect(facts.candidates.map(({ path }) => path)).toEqual(["/"]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("keeps a known false index flag absent", () => {
  const facts = analyze(
    "const INDEX=false;createBrowserRouter([{index:INDEX,Component:Home}]);",
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toEqual([]);
});

it("keeps module references out of Next page declarations and retains unknown runtime applicability", () => {
  const facts = analyze(
    `import Page from './components/app/string-only/page.js';const ordinary=require('./components/app/module-only/page.js');const page='app/unproven/page.js';`,
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toMatchObject([
    { mechanism: "next-app-chunk", reason: expect.stringContaining("context") },
  ]);
  const after = analyze(
    `const page='app/reports/page.js';globalThis.TURBOPACK=[];`,
  );
  expect(after.candidates.map(({ path }) => path)).toEqual(["/reports"]);
});

it("joins router children and preserves each segment's source", () => {
  const facts = analyze(
    `createBrowserRouter([{path:'/reports',children:[{path:':id?',children:[{path:'settings'}]}]}]);`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/reports",
    "/reports/:id?",
    "/reports/:id?/settings",
  ]);
  expect(facts.candidates[2]!.segments.map(({ value }) => value)).toEqual([
    "/reports",
    ":id?",
    "settings",
  ]);
  expect(facts.candidates[2]!.derivation).toBe("joined");
  expect(facts.unresolved).toEqual([]);
});
it("uses typed literal segments and marks property-name fallbacks inferred", () => {
  const facts = analyze(
    `const ROUTES=defineRoutes({reports:{_$:'reports',settings:{_$:'settings'},history:{}}});`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/reports",
    "/reports/settings",
    "/reports/history",
  ]);
  expect(facts.candidates[2]).toMatchObject({
    confidence: "low",
    derivation: "inferred",
  });
  expect(facts.candidates[2]!.segments[1]!.origin).toBe("property-name");
});
it.each([
  ["defineRoutes({reports:({_$:'reports'} as const)});", ["/reports"]],
  [
    "defineRoutes({reports:{_$:'reports',detail:({_$:'detail'} as const)}});",
    ["/reports", "/reports/detail"],
  ],
  [
    "const detail={_$:'detail'};defineRoutes({reports:{_$:'reports',detail:(detail as typeof detail)}});",
    ["/reports", "/reports/detail"],
  ],
] as const)(
  "resolves typed children through erased wrappers: %s",
  (source, paths) => {
    const facts = analyze(source);
    expect(facts.candidates.map(({ path }) => path)).toEqual(paths);
    expect(facts.unresolved).toEqual([]);
  },
);
it("joins missing typed ancestor segments within a selected route-builder root", () => {
  const facts = analyze(`defineRoutes({reports:{settings:{_$:'settings'}}});`);
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/reports",
    "/reports/settings",
  ]);
  expect(facts.candidates[0]!.derivation).toBe("inferred");
  expect(facts.unresolved).toHaveLength(0);
});
it("does not reinterpret a typed descendant as a root after its parent was unresolved", () => {
  const facts = analyze(
    `defineRoutes({reports:{_$:prefix,settings:{_$:'settings'}}});`,
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(1);
});
it("resolves stable route bindings without conflating shadowed variables", () => {
  const facts = analyze(
    `const routes=[{path:'/outer'}]; function f(){const routes=[{path:'/inner'}];useRoutes(routes)} createBrowserRouter(routes);`,
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/inner",
    "/outer",
  ]);
});
it("does not turn dynamic parents or changed arrays into exact whole paths", () => {
  const dynamic = analyze(
    `createBrowserRouter([{path:prefix,children:[{path:'settings'}]}]);`,
  );
  expect(dynamic.candidates).toEqual([]);
  expect(dynamic.unresolved).toHaveLength(1);
  const mutated = analyze(
    `const routes=[{path:'/before'}];routes[0].path='/after';useRoutes(routes);`,
  );
  expect(mutated.candidates).toEqual([]);
  expect(mutated.unresolved).toHaveLength(1);
});
it("keeps repeated route objects under different parents", () => {
  const facts = analyze(
    `const shared={path:'settings'};createBrowserRouter([{path:'/a',children:[shared]},{path:'/b',children:[shared]}]);`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/a",
    "/a/settings",
    "/b",
    "/b/settings",
  ]);
});
it("infers minified router configurations from view and children syntax", () => {
  const facts = analyze(
    `a([{path:'/reports',element:View,children:[{path:'settings',element:Settings}]}]);`,
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "nested-route-object")
      .map(({ path }) => path),
  ).toEqual(["/reports", "/reports/settings"]);
  expect(
    facts.candidates.every(({ derivation }) => derivation === "inferred"),
  ).toBe(true);
  expect(facts.unresolved).toHaveLength(1);
});
it("retains trailing slashes and optional route-pattern markers", () => {
  const facts = analyze(
    `createBrowserRouter([{path:'/reports/',children:[{path:':id?/'}]}]);`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/reports/",
    "/reports/:id?/",
  ]);
});
it("bounds aliased route expansion before allocating unbounded full paths", () => {
  const routes = Array.from(
    { length: 30 },
    (_, index) => `{path:'/r${index}',children:[shared]}`,
  ).join(",");
  const source = `const shared={path:'settings'};createBrowserRouter([${routes}]);`;
  const facts = analyze(source, 4096);
  expect(facts.capacity).toMatchObject({
    kind: "route-work-or-facts",
    limit_bytes: 4096,
  });
  expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(4096);
  expect(facts.candidates.length).toBeLessThan(60);
});
it("preserves only fields established after an unknown spread", () => {
  const overwritten = analyze(
    `createBrowserRouter([{path:'/before',...unknown,children:[{path:'settings'}]}]);`,
  );
  expect(overwritten.candidates).toEqual([]);
  expect(overwritten.unresolved).toHaveLength(1);
  const restored = analyze(
    `createBrowserRouter([{...unknown,path:'/after',children:[{path:'settings'}]}]);`,
  );
  expect(restored.candidates.map(({ path }) => path)).toEqual([
    "/after",
    "/after/settings",
  ]);
  expect(restored.unresolved).toHaveLength(1);
});
it("invalidates fields before unknown computed keys while preserving exact empty keys", () => {
  const unknown = analyze(
    `createBrowserRouter([{path:'/before',[key]:'/after',children:[{path:'settings'}]}]);`,
  );
  expect(unknown.candidates).toEqual([]);
  expect(unknown.unresolved.length).toBeGreaterThan(0);
  const child = analyze(
    `createBrowserRouter([{path:'/before',[key]:{path:'/stale',element:View}}]);`,
  );
  expect(child.candidates).toEqual([]);
  expect(child.unresolved.length).toBeGreaterThan(0);
  const exact = analyze(
    `createBrowserRouter([{path:'/before',['']:true,children:[{path:'settings'}]}]);`,
  );
  expect(exact.candidates.map(({ path }) => path)).toEqual([
    "/before",
    "/before/settings",
  ]);
  expect(exact.unresolved).toEqual([]);
});
it("keeps a getter-backed parent unknown without treating unrelated loader methods as route gaps", () => {
  const getter = analyze(
    `createBrowserRouter([{get path(){return '/dynamic'},children:[{path:'settings'}]}]);`,
  );
  expect(getter.candidates).toEqual([]);
  expect(getter.unresolved).toHaveLength(1);
  const loader = analyze(
    `createBrowserRouter([{path:'/reports',loader(){return fetch('/api/reports')}}]);`,
  );
  expect(loader.candidates.map(({ path }) => path)).toEqual(["/reports"]);
  expect(loader.unresolved).toEqual([]);
});
it("excludes generic config paths and SVG data while retaining navigation candidates", () => {
  const facts = analyze(
    `const v={path:'/state/items/0',d:'M16.0123 18.7087H0V34',route:'contact_email'};router.push('/reports?tab=recent');`,
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism !== "route-string-constant")
      .map(({ path }) => path),
  ).toEqual(["/reports"]);
  expect(
    facts.candidates.some(({ path }) => path.includes("state/items")),
  ).toBe(false);
});
it("distinguishes Next runtime page literals from non-pages and unresolved contexts", () => {
  const pages = [
    ["/_next/static/chunks/app/page-123.js", "/"],
    [
      "https://example.test/app/_next/static/chunks/app/reports/page.js",
      "/reports",
    ],
    ["app/app/page.tsx", "/app"],
    ["app/(account)/reports/[id]/page.tsx", "/reports/:id"],
    ["static/chunks/app/docs/[...slug]/page-deadbeef.js", "/docs/:slug+"],
    ["app/docs/[[...slug]]/page", "/docs/:slug*"],
    ["app/%5Fcomponents/page.tsx", "/_components"],
    ["app/blog/%5fdraft/page.js", "/blog/%5fdraft"],
    ["app/%61/page.tsx", "/%61"],
    ["app/a/page.ts", "/a"],
    ["app/100%/page.tsx", "/100%"],
    ["app/team%2Fadmin/page.tsx", "/team%2Fadmin"],
  ] as const;
  const gaps = [
    ["https://example.test/app/%61/page.tsx", "runtime context"],
    ["app/@modal/(.)photo/[id]/page.js", "intercepted"],
    ["/app/feed/(.)photo/page.tsx", "runtime context"],
    [
      "https://example.test/app/_next/static/chunks/pages/reports/page.js",
      "runtime context",
    ],
    ["https://example.test/app/reports/page-helpers.js", "runtime context"],
  ] as const;
  const ignored = [
    "app/reports/page-helpers.js",
    "app/reports/page-deadbeef.js",
    "app/(.)photo/_private/page.tsx",
    "app/_private/(.)photo/page.tsx",
  ];
  const source = [
    "globalThis.TURBOPACK=[];",
    ...[
      ...pages.map(([value]) => value),
      ...gaps.map(([value]) => value),
      ...ignored,
    ].map((value, index) => `const entry${index}=${JSON.stringify(value)};`),
  ].join("\n");
  const facts = analyze(source);
  expect(facts.candidates).toMatchObject(
    pages.map(([value, path]) => ({
      path,
      mechanism: "next-app-chunk",
      segments: [{ value, origin: "next-app-path" }],
    })),
  );
  expect(facts.unresolved).toMatchObject(
    gaps.map(([, reason], index) => ({
      mechanism: "next-app-chunk",
      reason: expect.stringContaining(reason),
      location: { start: { line: pages.length + index + 2 } },
    })),
  );
});

it("keeps rejected mutated configurations owned instead of reviving stale automatic roots", () => {
  for (const code of [
    `const routes=[{path:'/before',element:View}];routes[0].path='/after';useRoutes(routes);`,
    `const routes=[{path:'/before',element:View}];const alias=routes;alias[0].path='/after';useRoutes(routes);`,
    `let routes=[{path:'/before',element:View}];routes=[{path:'/after',element:View}];useRoutes(routes);`,
  ]) {
    const facts = analyze(code);
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved.length).toBeGreaterThan(0);
  }
});
it("does not turn ordinary wrapper objects into route ancestry", () => {
  const standard = analyze(
    `const config={routes:[{path:'/reports',component:Reports}]};x(config);`,
  );
  expect(standard.candidates.map((row) => row.path)).toEqual(["/reports"]);
  const typed = analyze(
    `const config={ui:{routes:{reports:{_$:'reports',settings:{_$:'settings'}}}}};x(config);`,
  );
  expect(typed.candidates.map((row) => row.path)).toEqual([
    "/reports",
    "/reports/settings",
  ]);
  expect(typed.unresolved).toHaveLength(1);
});
it("leaves missing unbound typed ancestors unknown instead of inventing container segments", () => {
  const facts = analyze(
    `const config={reports:{settings:{_$:'settings'}}};x(config);`,
  );
  expect(facts.candidates.map((row) => row.path)).toEqual(["/settings"]);
  expect(facts.candidates[0]!.derivation).toBe("inferred");
  expect(facts.unresolved).toHaveLength(1);
});

it("keeps dynamic route and navigation fragments out of independent literal candidates", () => {
  const facts = analyze(`
    createBrowserRouter([{path:'/users'}, {path:'/users/' + id}]);
    router.push('/users/' + id);
    router.replace(ready ? '/users/ready' : '/users/pending');
    router.navigate(\`/users/\${id}\`);
    route('/users/registered/' + id);
    const link = {href: '/users/link/' + id};
    const typed = defineRoutes({entry: {_$: '/users/typed/' + id}});
    const independent = '/users/settings';
    values.push(value);
  `);
  expect([...new Set(facts.candidates.map(({ path }) => path))].sort()).toEqual(
    ["/users", "/users/settings"],
  );
  expect(
    facts.unresolved.filter(
      ({ mechanism }) => mechanism === "navigation-target",
    ),
  ).toHaveLength(4);
  expect(
    facts.unresolved.some(({ mechanism }) => mechanism === "router-call"),
  ).toBe(true);
  expect(
    facts.unresolved.some(
      ({ mechanism }) => mechanism === "nested-route-object",
    ),
  ).toBe(true);
  expect(
    facts.unresolved.some(({ mechanism }) => mechanism === "typed-route-tree"),
  ).toBe(true);
});

it.each([
  `const secondary=[{path:'/reports',element:Reports}];createBrowserRouter([{path:'/shell',element:jsx(Panel,{routes:secondary})}]);`,
  `createBrowserRouter([{path:'/shell',element:jsx(Panel,{routes:[{path:'/reports',element:Reports}]})}]);`,
])(
  "keeps independent component route tables outside configuration ownership: %s",
  (code) => {
    const facts = analyze(code);
    expect(
      [...new Set(facts.candidates.map(({ path }) => path))].sort(),
    ).toEqual(["/reports", "/shell"]);
    expect(
      facts.unresolved.some(({ reason }) =>
        reason.includes("without a bound route-builder"),
      ),
    ).toBe(true);
  },
);

it("does not let push registrations own independent module bodies or structured data", () => {
  const facts = analyze(`
    globalThis.TURBOPACK=[];
    globalThis.TURBOPACK.push([123, function module(){
      const paths=['/docs/a','/docs/b'];router.push('/docs');
    }]);
    router.push(build(function callback(){ const route = '/docs/c'; }));
  `);
  expect([...new Set(facts.candidates.map(({ path }) => path))].sort()).toEqual(
    ["/docs", "/docs/a", "/docs/b", "/docs/c"],
  );
  expect(facts.unresolved).toEqual([
    expect.objectContaining({ mechanism: "navigation-target" }),
  ]);
});

it("retains dynamic destinations of recognized navigation calls without treating collection writes as navigation", () => {
  const facts = analyze(
    `router.navigate(target);router.push(path);history.replace(destination.href);const link={href:target};items.push(value);values.replace(value);`,
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(4);
  expect(
    facts.unresolved.every(
      ({ mechanism }) => mechanism === "navigation-target",
    ),
  ).toBe(true);
});

it("retains pathless grouping nodes in ordinary inferred route ancestry", () => {
  const facts = analyze(
    `const routes=[{path:'/a',children:[{children:[{path:'b',element:B}]}]}];unknown(routes);`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/a", "/a/b"]);
});
it("preserves inferred ancestry through stable child arrays and object aliases", () => {
  const facts = analyze(
    `const child={path:'b',element:B};const children=[child];const alias=children;const routes=[{path:'/a',children:alias}];unknown(routes);`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/a", "/a/b"]);
});
it("indexes only effective children when a shared child's former parent was overwritten", () => {
  for (const overwritten of [
    "children:[]",
    "get children(){return []}",
    "...unknown",
  ]) {
    const facts = analyze(
      `const child={path:'b',element:B};const routes=[{path:'/old',children:[child],${overwritten}},{path:'/new',children:[child]}];unknown(routes);`,
    );
    expect(facts.candidates.map(({ path }) => path)).toEqual([
      "/new",
      "/new/b",
    ]);
  }
});
it("keeps ambiguous or cyclic inferred ancestry unknown instead of shortening paths", () => {
  for (const code of [
    `const child={path:'b',element:B};const routes=[{path:'/a',children:[child]},{path:'/c',children:[child]}];unknown(routes);`,
    `const route={path:'b',element:B,children:[route]};unknown(route);`,
    `const child={path:'b',element:B};const children=[child];children[0].path='changed';const routes=[{path:'/a',children}];unknown(routes);`,
  ]) {
    const facts = analyze(code);
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved.length).toBeGreaterThan(0);
  }
});
it("does not attach an independent typed tree to ordinary children ancestry", () => {
  const facts = analyze(
    `const wrapper={children:[{_$:'typed',detail:{_$:'detail'}}]};unknown(wrapper);`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/typed",
    "/typed/detail",
  ]);
  const ordinary = analyze(
    `const typed={_$:'typed',children:[{path:'/foreign',element:F}]};unknown(typed);`,
  );
  expect(ordinary.candidates.map(({ path }) => path).sort()).toEqual([
    "/foreign",
    "/typed",
  ]);
});

it("retains mixed ordinary and typed siblings independently of scan order and builder selection", () => {
  for (const children of [
    "{path:'/x',element:X},{_$:'typed'}",
    "{_$:'typed'},{path:'/x',element:X}",
  ]) {
    for (const consumer of ["unknown", "createBrowserRouter"]) {
      const facts = analyze(
        `const config={children:[${children}]};${consumer}(config);`,
      );
      expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
        "/typed",
        "/x",
      ]);
      expect(
        facts.candidates.find(({ path }) => path === "/typed")?.mechanism,
      ).toBe("typed-route-tree");
    }
  }
});

it("withholds rejected mixed configuration data from every automatic interpretation", () => {
  for (const children of [
    "{path:'/x',element:X},{_$:'before',detail:{_$:'detail'}}",
    "{_$:'before',detail:{_$:'detail'}},{path:'/x',element:X}",
  ]) {
    for (const mutation of [
      "config.children[0].path='/after'",
      "const alias=config;alias.children[1]._$='after'",
      "config={children:[{_$:'replacement'}]}",
    ]) {
      const facts = analyze(
        `let config={children:[${children}]};${mutation};createBrowserRouter(config);`,
      );
      expect(facts.candidates).toEqual([]);
      expect(facts.unresolved.length).toBeGreaterThan(0);
    }
  }
});

it("does not recycle route-field initializers or writes as independent Next constants", () => {
  const facts = analyze(
    `globalThis.TURBOPACK=[];createBrowserRouter([{path:'/reports'}]);const mixed={children:[{path:'/reports/stale-ordinary',element:View},{_$:'/reports/stale-typed'}]};mixed.children[1]._$='/reports/changed';createBrowserRouter(mixed);const independent='/reports/help';`,
  );
  expect([...new Set(facts.candidates.map(({ path }) => path))]).toEqual([
    "/reports",
    "/reports/help",
  ]);
});

it("reports incomplete structured navigation without publishing fragment routes", () => {
  const source = [
    "createBrowserRouter([{path:'/users'}]);",
    "const prefix='/users/';",
    "const target={pathname:prefix+id};",
    "const parts=['/users/',id];",
    "router.push({pathname:'/users/' + id});",
    "router.navigate(parts);",
    "router.push({path:suffix + ['/users/',id]});",
    "router.push(target);",
  ].join("\n");
  const facts = analyze(source);
  expect(facts.candidates).toMatchObject([
    { path: "/users", mechanism: "nested-route-object" },
  ]);
  expect(facts.unresolved).toMatchObject(
    [5, 6, 7, 8].map((line) => ({
      mechanism: "navigation-target",
      reason: expect.stringContaining("not a supported literal"),
      location: { start: { line } },
    })),
  );
});
it("extracts effective local pathname literals while owning nested navigation data", () => {
  const facts = analyze(
    `globalThis.TURBOPACK=[];router.push({pathname:'/users',query:{href:'/not-a-route'}});router.replace({pathname:'/old',pathname:'/new'});router.push({pathname:'../edit'});router.push({pathname:'/users/' + id});`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/users", "/new"]);
  expect(facts.unresolved).toHaveLength(2);
  expect(facts.candidates[0]!.segments[0]).toMatchObject({
    value: "/users",
    origin: "literal",
  });
});
it("keeps navigation object authorities and unknown fields unresolved", () => {
  const facts = analyze(
    `router.push({pathname:'/users',host:'example.test'});router.push({pathname:'/users',protocol:'https:'});router.push({pathname:'/users',href:'/other'});router.push({...options,pathname:'/users'});router.push({get pathname(){return '/users'}});router.push({pathname:'//example.test/users'});router.push({pathname:'https://example.test/users'});`,
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(7);
});
it("does not promote concatenation or template fragments into independent path or module constants", () => {
  const facts = analyze(
    `globalThis.TURBOPACK=[];createBrowserRouter([{path:'/users'}]);const computed='/users/' + id;items.push({pathname:'/users/fragment/' + id});const exact='/users/settings';const file='app/admin/page.js' + suffix;`,
  );
  expect([...new Set(facts.candidates.map(({ path }) => path))].sort()).toEqual(
    ["/users", "/users/settings"],
  );
  expect(facts.unresolved.map(({ mechanism }) => mechanism)).toEqual([
    "next-app-chunk",
  ]);
});
it("retains computed-expression ownership through erased TypeScript wrappers", () => {
  const facts = analyze(
    "globalThis.TURBOPACK=[];route('/users');const file=(('app/admin/page.js' as string)!) + suffix;const partial=(('/users/' as const) satisfies string) + id;const template=`prefix${('/users/' as string)}`;const exact=('app/reports/page.js' as const);const independent='/users/settings';",
  );
  expect([...new Set(facts.candidates.map(({ path }) => path))].sort()).toEqual(
    ["/reports", "/users", "/users/settings"],
  );
  expect(
    facts.unresolved.some(({ mechanism }) => mechanism === "next-app-chunk"),
  ).toBe(true);
});
it("retains relative navigation uncertainty and excludes known external URL literals", () => {
  const facts = analyze(
    `navigate('settings');router.push('../edit');const link={href:'#details'};items.push('value');text.replace('../not-navigation','x');router.push('https://elsewhere.test/users');const external={href:'mailto:a@example.test'};`,
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(3);
  expect(
    facts.unresolved.every(
      ({ mechanism }) => mechanism === "navigation-target",
    ),
  ).toBe(true);
});

it.each([
  "router.addRoute('admin',{path:'settings',component:View});",
  "const child={path:'settings',component:View};router.addRoute('admin',child);",
  "router.addRoute('admin',({path:'settings',component:View} as const));",
] as const)("keeps named-parent addRoute ancestry unresolved: %s", (source) => {
  const facts = analyze(source);
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved.some(({ reason }) => reason.includes("parent"))).toBe(
    true,
  );
});
it.each([
  "router.push(({pathname:'/users'} as const));",
  "router.push(({pathname:'/users'} satisfies {pathname:string}));",
  "router.push(('/users' as const));",
] as const)("reads navigation through erased wrappers: %s", (source) => {
  const facts = analyze(source);
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "navigation-target")
      .map(({ path }) => path),
  ).toEqual(["/users"]);
  expect(facts.unresolved).toEqual([]);
});

it("preserves literal route registration with an independent handler", () => {
  const facts = analyze(
    "router.addRoute('/ordinary',()=>render());router.route('/legacy',handler);",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/legacy", "/ordinary"]);
  expect(facts.unresolved).toEqual([]);
});

it.each([
  [
    "router.addRoute('admin',{path:'/settings',component:View,children:[{path:'detail'}]});",
    ["/settings", "/settings/detail"],
  ],
  [
    "router.addRoute('admin',{path:'settings',component:View,children:[{path:'relative'},{path:'/public',children:[{path:'detail'}]}]});",
    ["/public", "/public/detail"],
  ],
  [
    "createBrowserRouter([{path:computedParent,children:[{path:'relative'},{path:'/public'}]}]);",
    ["/public"],
  ],
] as const)(
  "retains rooted children through unknown ancestry: %s",
  (source, paths) => {
    const facts = analyze(source);
    expect(facts.candidates.map(({ path }) => path)).toEqual(paths);
    expect(facts.unresolved.length).toBeGreaterThan(0);
  },
);

it.each([
  "defineRoutes({reports:buildRoutes()});",
  "defineRoutes({reports:{_$:'reports',detail:buildRoutes()}});",
  "defineRoutes({reports:buildRoutes({path:'/unresolved-argument',component:View})});",
] as const)(
  "retains an interpretation gap for generated typed children: %s",
  (source) => {
    const facts = analyze(source);
    expect(facts.unresolved.length).toBeGreaterThan(0);
    expect(
      facts.candidates.some(({ path }) => path === "/unresolved-argument"),
    ).toBe(false);
  },
);

it.each([
  "router.push({pathname:'/users',query:{path:'/download/file',component:'preview'}});",
  "router.push(({pathname:'/users',query:{children:[{path:'/download/file',component:'preview'}]}} as const));",
] as const)(
  "keeps navigation data outside route root discovery: %s",
  (source) => {
    const facts = analyze(source);
    expect(facts.candidates.map(({ path }) => path)).toEqual(["/users"]);
    expect(facts.unresolved).toEqual([]);
  },
);
it("keeps callable bodies independent of navigation data ownership", () => {
  const facts = analyze(
    "router.push({pathname:'/users',query:{render:()=>({path:'/component',element:View})}});",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/users",
    "/component",
  ]);
});

it("tests long literals for page-shaped Next paths in linear time", () => {
  const classify = (value: string) =>
    classifyNextAppRoutePath(value, {
      kind: "source-literal",
      runtime: "unknown",
    })?.kind;
  const started = performance.now();
  expect(classify("app/".repeat(64_000))).toBeUndefined();
  expect(classify(`app/${"x/page?".repeat(32_000)}\nend`)).toBeUndefined();
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(classify("lib/app/a\nb/page.tsx")).toBe("unknown");
  expect(classify("app/page-a\nb.js?v=1")).toBe("unknown");
  expect(classify("app/x/page?first\nsecond")).toBeUndefined();
  expect(classify("app/x/page.tsx/extra")).toBeUndefined();
});

it.each([
  [
    "const target={pathname:'/users',query:{path:'/download/file',component:'preview',href:'/query-data',module:'app/fake/page.tsx'}};router.push(target);",
    ["/users"],
  ],
  [
    "const query={path:'/download/file',component:'preview',href:'/query-data'};const target={pathname:'/users',query};router.push(target);",
    ["/users"],
  ],
  [
    "const pathname='/reports';const target={pathname};router.push(target);",
    ["/reports"],
  ],
] as const)(
  "owns aliased navigation values before interpreting their data: %s",
  (source, paths) => {
    const facts = analyze(source);
    expect(facts.candidates.map(({ path }) => path)).toEqual(paths);
  },
);
it("keeps two alias use sites distinct with initializer segment provenance", () => {
  const source = [
    "const target='/reports';",
    "router.push(target);",
    "router.replace(target);",
  ].join("\n");
  const facts = analyze(source);
  const initializer = {
    start: { line: 1, column: 13 },
    end: { line: 1, column: 23 },
  };
  expect(facts.candidates).toMatchObject([
    {
      path: "/reports",
      mechanism: "navigation-target",
      location: {
        start: { line: 2, column: 12 },
        end: { line: 2, column: 18 },
      },
      segments: [
        { value: "/reports", origin: "literal", location: initializer },
      ],
    },
    {
      path: "/reports",
      mechanism: "navigation-target",
      location: {
        start: { line: 3, column: 15 },
        end: { line: 3, column: 21 },
      },
      segments: [
        { value: "/reports", origin: "literal", location: initializer },
      ],
    },
  ]);
});
it("keeps callable bodies independent of aliased navigation data", () => {
  const facts = analyze(
    "const query={render:()=>({path:'/component',element:View})};const target={pathname:'/users',query};router.push(target);",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/users",
    "/component",
  ]);
});
it("leaves cyclic navigation aliases explicitly unknown", () => {
  const facts = analyze(
    "const first=second;const second=first;router.push(first);",
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(1);
});

it("preserves explicitly selected routes that also supply navigation query data", () => {
  const facts = analyze(
    "const route={path:'/selected',component:View};createBrowserRouter([route]);router.push({pathname:'/users',query:route});",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/users",
    "/selected",
  ]);
});
it("keeps reassigned alias values unknown instead of selecting an initializer", () => {
  const facts = analyze("let target='/old';target='/new';router.push(target);");
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(1);
});
it("does not resolve a shadowed navigation parameter to an outer binding", () => {
  const facts = analyze(
    "const target='/outer';function render(target){router.push(target);}",
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toHaveLength(1);
});
it("accounts for long navigation alias resolution before exceeding its work budget", () => {
  const chain = Array.from(
    { length: 256 },
    (_, i) => `const item${i}=${i === 0 ? "'/users'" : `item${i - 1}`};`,
  ).join("");
  const facts = analyze(chain + "router.push(item255);", 2048);
  expect(facts.capacity?.kind).toBe("route-work-or-facts");
  expect(facts.candidates).toEqual([]);
});

it("does not trust a selected route after an earlier opaque navigation escape", () => {
  const facts = analyze(
    "const route={path:'/selected',component:View};router.push({pathname:'/users',query:route});createBrowserRouter([route]);",
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/users"]);
  expect(facts.unresolved.length).toBeGreaterThan(0);
});

it("preserves sibling route data when a query calls a registry method", () => {
  const facts = analyze(
    "const registry={route:{path:'/independent',component:View},make(){return {};}};router.push({pathname:'/users',query:registry.make()});",
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/users",
  ]);
});

it.each([
  "route ? {ok:1} : {ok:2}",
  "!!route",
  "route !== null",
  "(route as unknown) ? {ok:1} : {ok:2}",
  "route && {ok:1}",
  "(route, {ok:1})",
  "({[route]:1})",
])(
  "keeps independent route references outside navigation data: %s",
  (query) => {
    const facts = analyze(
      `const route={path:'/independent',component:View};router.push({pathname:'/users',query:${query}});`,
    );
    expect(facts.candidates.map(({ path }) => path)).toEqual([
      "/users",
      "/independent",
    ]);
  },
);

it.each([
  "flag ? route : {}",
  "flag && route",
  "route || {}",
  "route ?? {}",
  "(flag, route)",
  "route ? route : {}",
])("owns actual navigation data branches: %s", (query) => {
  const facts = analyze(
    `const route={path:'/query-data',component:View};router.push({pathname:'/users',query:${query}});`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/users"]);
});

it.each([
  "const registry={route:{path:'/independent',component:View},query:{path:'/query-data',component:Preview}};const {query}=registry;router.push({pathname:'/users',query});",
  "function navigate(){const registry={route:{path:'/independent',component:View},settings:{query:{path:'/query-data',component:Preview}}};const {settings:{query:payload}}=registry;router.push({pathname:'/users',query:payload});}",
  "const registry={query:{path:'/query-data',component:Preview},route:{path:'/independent',component:View},other:{path:'/other-data',component:Preview}};const {route,...payload}=registry;router.push({pathname:'/users',query:payload});",
  "function navigate(){const registry={settings:{query:{path:'/query-data',component:Preview},route:{path:'/independent',component:View}}};const alias=registry;const {settings:{route,...payload}}=alias;router.push({pathname:'/users',query:payload});}",
  "const registry=[{path:'/independent',component:View},{path:'/query-data',component:Preview}];const [route,...payload]=registry;router.push({pathname:'/users',query:payload});",
])(
  "preserves independent routes beside selected query projections: %s",
  (source) => {
    const facts = analyze(source);
    expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
      "/independent",
      "/users",
    ]);
  },
);

it.each([
  "route('/users/:id?');",
  "createBrowserRouter([{path:('/users/:id?' as const)}]);",
  "const route={path:('/users/:id?' as const),component:View};",
])(
  "keeps optional registration patterns out of URL inference: %s",
  (source) => {
    const facts = analyze(source);
    expect(facts.candidates.map(({ path }) => path)).toEqual(["/users/:id?"]);
  },
);

it("preserves explicit URL navigation beside an optional registered pattern", () => {
  const facts = analyze(
    "route('/users/:id?');router.push('/users/:id?query=x#summary');",
  );
  expect([...new Set(facts.candidates.map(({ path }) => path))]).toEqual([
    "/users/:id?",
    "/users/:id",
  ]);
  expect(
    facts.candidates.filter(
      ({ mechanism }) => mechanism === "navigation-target",
    ),
  ).toEqual([expect.objectContaining({ path: "/users/:id" })]);
});

it("preserves initializer provenance for aliased registration segments", () => {
  const source =
    "const pattern='/users/:id?';createBrowserRouter([{path:pattern}]);";
  const facts = analyze(source);
  expect(facts.candidates).toMatchObject([
    {
      path: "/users/:id?",
      segments: [
        {
          value: "/users/:id?",
          location: {
            start: { line: 1, column: 14 },
            end: { line: 1, column: 27 },
          },
        },
      ],
    },
  ]);
});

it("excludes data writes beside registered and navigated paths", () => {
  const facts = analyze(`
    createBrowserRouter([{path:'/cache',component:View}]);
    const paths=[];
    paths.push('/cache/direct');
    const data='/cache/alias';
    paths.push(data);
    text.replace('/cache/text','');
    function navigate(){
      const destinations=[];
      destinations.push(('/cache/wrapped' as const));
      const target='/cache/selected';
      destinations.push(target);
      router.push(target);
    }
  `);
  expect(
    facts.candidates
      .map(({ path, mechanism }) => ({ path, mechanism }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  ).toEqual([
    { path: "/cache", mechanism: "nested-route-object" },
    { path: "/cache/selected", mechanism: "navigation-target" },
  ]);
  expect(facts.unresolved).toEqual([]);
});

it("preserves inactive destructuring defaults and owns the selected default", () => {
  const facts = analyze(`
    const selectedFallback={path:'/selected-fallback',component:View};
    const {query=selectedFallback}={};
    router.push({pathname:'/using-fallback',query});
    function navigate(){
      const unusedFallback={path:'/unused-fallback',component:View};
      const alias=unusedFallback;
      const {options:{query:payload=alias}}={options:{query:{ok:1}}};
      router.push({pathname:'/using-query',query:payload});
    }
  `);
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/unused-fallback",
    "/using-fallback",
    "/using-query",
  ]);
});

it.each([
  "true ? {} : independent",
  "false ? independent : {}",
  "false && independent",
  "true || independent",
  "0 ?? independent",
  "(({}) ?? independent) as unknown",
])("keeps literal-inactive query branches independent: %s", (expression) => {
  const facts = analyze(
    `const independent={path:'/independent',component:View};router.push({pathname:'/users',query:${expression}});`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual([
    "/users",
    "/independent",
  ]);
});
it.each([
  "true ? independent : {}",
  "(false ? {} : independent) as unknown",
  "true && independent",
  "false || independent",
  "null ?? independent",
])("owns literal-selected query branches: %s", (expression) => {
  const facts = analyze(
    `const independent={path:'/query-data',component:Preview};router.push({pathname:'/users',query:${expression}});`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/users"]);
});

it("keeps only overwritten query references eligible as independent routes", () => {
  const facts = analyze(`
    const computed={path:'/computed-overwrite',component:View};
    router.push({pathname:'/one',query:{item:computed,['item']:0}});

    const numeric={path:'/numeric-overwrite',component:View};
    router.push({pathname:'/two',query:{1:numeric,'1':0}});

    const replacedQuery={path:'/replaced-query',component:View};
    router.push({pathname:'/three',query:replacedQuery,query:{}});

    const spread={path:'/overwritten-after-spread',component:View};
    const getter={path:'/overwritten-by-getter',component:View};
    const payload={
      item:spread,
      ...unknown,
      item:0,
      other:getter,
      get other(){return 0;}
    };
    router.push({pathname:'/four',query:payload});

    const last={path:'/last-value',component:View};
    const maybeSpread={path:'/maybe-spread',component:View};
    const maybeComputed={path:'/maybe-computed',component:View};
    router.push({pathname:'/five',query:{
      first:{item:0,item:last},
      second:{item:maybeSpread,...unknown},
      third:{item:maybeComputed,[key]:0}
    }});
  `);
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/computed-overwrite",
    "/five",
    "/four",
    "/numeric-overwrite",
    "/one",
    "/overwritten-after-spread",
    "/overwritten-by-getter",
    "/replaced-query",
    "/three",
    "/two",
  ]);
});

it.each([
  "const registry={query:{path:'/query-data',component:Preview},route:{path:'/independent',component:View}};router.push({pathname:'/users',query:registry['query']});",
  "const registry={query:{path:'/query-data',component:Preview},route:{path:'/independent',component:View}};router.push({pathname:'/users',query:registry?.query});",
  "const registry={query:{path:'/query-data',component:Preview},route:{path:'/independent',component:View}};const selected=registry.query;router.push({pathname:'/users',query:selected});",
  "const registry={options:{query:{path:'/query-data',component:Preview}},route:{path:'/independent',component:View}};router.push({pathname:'/users',query:registry.options.query});",
  "const registry=[{path:'/query-data',component:Preview},{path:'/independent',component:View}];router.push({pathname:'/users',query:registry[0]});",
])("owns only selected navigation member data: %s", (source) => {
  const facts = analyze(source);
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/users",
  ]);
});

it.each([
  "router.push({pathname:'/users',query:{['__proto__']:payload,'__proto__':null}});",
  "router.push({pathname:'/users',query:{__proto__:payload,['__proto__']:0}});",
  "router.push({pathname:'/users',query:{__proto__:null,['__proto__']:payload}});",
  "const registry={['__proto__']:payload,__proto__:null};router.push({pathname:'/users',query:registry['__proto__']});",
  "const registry={['__proto__']:payload,__proto__:null};const {['__proto__']:query}=registry;router.push({pathname:'/users',query});",
])("distinguishes prototype setters from own query slots: %s", (navigation) => {
  const facts = analyze(
    `const payload={path:'/query-data',component:Preview};${navigation}`,
  );
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/users"]);
});

it("keeps an overwritten shorthand proto property independent", () => {
  const facts = analyze(
    "const __proto__={path:'/independent',component:View};router.push({pathname:'/users',query:{__proto__,['__proto__']:0}});",
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/users",
  ]);
});

it.each([
  "const registry={options:{query:independent}};registry.options={query:{ok:1}};router.push({pathname:'/users',query:registry.options.query});",
  "const registry={query:independent};const alias=registry;alias.query={ok:1};router.push({pathname:'/users',query:registry.query});",
  "const registry={query:independent};escape(registry);registry.query={ok:1};router.push({pathname:'/users',query:registry.query});",
  "let query=independent;query={ok:1};const selected=query;router.push({pathname:'/users',query:selected});",
  "const registry={query:independent};const current={path:'/query-new-data',component:Preview};registry['query']=current;router.push({pathname:'/users',query:registry.query});",
])("keeps definitely replaced query sources independent: %s", (navigation) => {
  const facts = analyze(
    `const independent={path:'/independent',component:View};${navigation}`,
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/users",
  ]);
});

it("owns query values read before or across a possible write", () => {
  const facts = analyze(`
    const conditional={path:'/conditional-payload',component:Preview};
    const registry={query:conditional};
    if(flag)registry.query={ok:1};
    router.push({pathname:'/conditional-read',query:registry.query});

    const earlier={path:'/earlier-payload',component:Preview};
    const holder={query:earlier};
    router.push({pathname:'/earlier-read',query:holder.query});
    holder.query={ok:1};

    let query={path:'/binding-payload',component:Preview};
    router.push({pathname:'/before-reassignment',query});
    query={ok:1};
    router.push({pathname:'/after-reassignment',query});
  `);
  expect(
    facts.candidates.map(({ path, mechanism }) => [path, mechanism]).sort(),
  ).toEqual([
    ["/after-reassignment", "navigation-target"],
    ["/before-reassignment", "navigation-target"],
    ["/conditional-read", "navigation-target"],
    ["/earlier-read", "navigation-target"],
  ]);
});

it.each([
  "const alias=flag?registry:other;alias.query={ok:1};",
  "const alias=flag?other:registry;alias.query={ok:1};",
  "const aliases=[registry,other];aliases[key].query={ok:1};",
  "const holder=flag?{inner:registry}:{inner:other};holder.inner.query={ok:1};",
])("keeps query sources through possible receiver writes: %s", (write) => {
  const facts = analyze(
    `const payload={path:'/query-data',component:Preview};const registry={query:payload};const other={query:{ok:1}};${write}router.push({pathname:'/users',query:registry.query});`,
  );
  expect(facts.candidates).toMatchObject([
    { path: "/users", mechanism: "navigation-target" },
  ]);
});

it("proves a write through the same uncertain receiver at its own read", () => {
  const facts = analyze(
    "const payload={path:'/independent',component:View};const registry={query:payload};const other={query:{ok:1}};const alias=flag?registry:other;alias.query={ok:1};router.push({pathname:'/users',query:alias.query});",
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/users",
  ]);
});

it.each([
  "const registry={query:payload,[key]:0};router.push({pathname:'/users',query:registry.query});",
  "const registry={settings:{query:payload,...unknown}};router.push({pathname:'/users',query:registry.settings.query});",
  "const registry={...{query:payload}};router.push({pathname:'/users',query:registry.query});",
  "const registry={query:payload,...unknown};const {query}=registry;router.push({pathname:'/users',query});",
  "const registry=[...unknown,payload];router.push({pathname:'/users',query:registry[0]});",
  "const registry={get [key](){return payload},set query(value){}};router.push({pathname:'/users',query:registry.query});",
  "const registry=flag?{query:payload}:{query:{ok:1}};router.push({pathname:'/users',query:registry.query});",
  "const other=flag?{query:payload}:{};const registry={...other};router.push({pathname:'/users',query:registry.query});",
])("retains possible selected query values: %s", (navigation) => {
  const facts = analyze(
    `const payload={path:'/query-data',component:Preview};${navigation}`,
  );
  expect(facts.candidates).toMatchObject([
    { path: "/users", mechanism: "navigation-target" },
  ]);
});

it.each([
  "const registry={query:payload,...{query:{ok:1}}};",
  "const registry={query:payload,...unknown,query:{ok:1}};",
  "const registry={[key]:payload,query:{ok:1}};",
  "const registry={get [key](){return payload},get query(){return {ok:1}}};",
  "const registry=true?{query:{ok:1}}:{query:payload};",
])("preserves query values proved overwritten: %s", (registry) => {
  const facts = analyze(
    `const payload={path:'/independent',component:View};${registry}router.push({pathname:'/users',query:registry.query});`,
  );
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/users",
  ]);
});

it.each([
  "createBrowserRouter(registry.routes);",
  "createBrowserRouter(registry?.routes);",
  "const selected=registry.routes;createBrowserRouter(selected);",
  "const {routes}=registry;createBrowserRouter(routes);",
])(
  "preserves siblings outside a selected configuration: %s",
  (registration) => {
    const facts = analyze(
      `const registry={children:[{path:'/independent',component:View}],routes:[]};${registration}`,
    );
    expect([...new Set(facts.candidates.map(({ path }) => path))]).toEqual([
      "/independent",
    ]);
  },
);

it("preserves array siblings outside a selected configuration", () => {
  const facts = analyze(
    "const registry=[{children:[{path:'/independent',component:View}]},[]];createBrowserRouter(registry[1]);",
  );
  expect([...new Set(facts.candidates.map(({ path }) => path))]).toEqual([
    "/independent",
  ]);
});

it.each([
  "const registry={get a(){return this.a.b}};",
  "const registry={get a(){return this.b.x},get b(){return this.a.y}};",
])("keeps unrelated routes when a getter projection grows: %s", (registry) => {
  const facts = analyze(
    `${registry}router.push({pathname:'/p',query:registry.a});route('/independent');`,
  );
  expect(facts.capacity).toBeNull();
  expect(facts.candidates.map(({ path }) => path).sort()).toEqual([
    "/independent",
    "/p",
  ]);
  expect(facts.unresolved).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reason: expect.stringMatching(/cycl/i) }),
    ]),
  );
});

it("keeps configuration cycles in their source interpretation", () => {
  const facts = analyze(
    "const registry={get a(){return this.a.b}};createBrowserRouter(registry.a);route('/independent');",
  );
  expect(facts.capacity).toBeNull();
  expect(facts.candidates.map(({ path }) => path)).toEqual(["/independent"]);
  expect(facts.unresolved).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        mechanism: "nested-route-object",
        reason: expect.stringMatching(/cyclic/i),
      }),
    ]),
  );
  expect(
    facts.unresolved.some(({ mechanism }) => mechanism === "navigation-target"),
  ).toBe(false);
});

it("consumes finite getter chains and owns each returned query object", () => {
  const facts = analyze(`
    const repeated={
      get a(){return this},
      get b(){return this.a.a.a},
      path:'/repeated-data',
      component:Preview
    };
    const nested={
      get a(){return this},
      get b(){return this.a},
      get c(){return this.b.b},
      path:'/nested-data',
      component:Preview
    };
    const direct={get a(){return this},path:'/direct-data',component:Preview};
    router.push({pathname:'/direct-getter',query:direct.a.a.a});
    router.push({pathname:'/repeated-getter',query:repeated.a.b});
    router.push({pathname:'/nested-getter',query:nested.a.c});
    route('/independent');
  `);
  expect(facts.capacity).toBeNull();
  expect(
    facts.candidates.map(({ path, mechanism }) => [path, mechanism]).sort(),
  ).toEqual([
    ["/direct-getter", "navigation-target"],
    ["/independent", "router-call"],
    ["/nested-getter", "navigation-target"],
    ["/repeated-getter", "navigation-target"],
  ]);
  expect(facts.unresolved).toEqual([]);
});

it("interprets Expo Router require.context keys as low-confidence file-route candidates", () => {
  const source = metroContext([
    "./(app)/_layout.tsx",
    "./(app)/index.tsx",
    "./(app)/reports/[id]/edit.tsx",
    "./(app,admin)/team.tsx",
    "./+html.tsx",
    "./+not-found.tsx",
    "./_layout.tsx",
    "./api/users+api.ts",
    "./docs/[...rest].tsx",
    "./settings/index.web.jsx",
  ]).replace("enumerable:!0", '["__proto__"]:null,enumerable:!0');
  const facts = analyze(source);
  expect(facts.unresolved).toEqual([]);
  expect(
    facts.candidates.map(({ path, segments }) => [segments[0]!.value, path]),
  ).toEqual([
    ["./(app)/index.tsx", "/"],
    ["./(app)/reports/[id]/edit.tsx", "/reports/:id/edit"],
    ["./(app,admin)/team.tsx", "/team"],
    ["./api/users+api.ts", "/api/users"],
    ["./docs/[...rest].tsx", "/docs/:rest+"],
    ["./settings/index.web.jsx", "/settings"],
  ]);
  for (const candidate of facts.candidates) {
    expect(candidate).toMatchObject({
      mechanism: "expo-router-context-key",
      confidence: "low",
      derivation: "inferred",
      segments: [{ origin: "literal", location: candidate.location }],
    });
    expect(
      source.slice(
        candidate.location.start.column,
        candidate.location.end.column,
      ),
    ).toBe(JSON.stringify(candidate.segments[0]!.value));
  }
});

it("keeps a require.context file map without Expo Router conventions unknown", () => {
  const source = metroContext(["./Button.stories.tsx", "./Card.stories.tsx"]);
  const facts = analyze(source);
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toEqual([
    expect.objectContaining({
      mechanism: "expo-router-context-key",
      reason: expect.stringContaining("Expo Router"),
    }),
  ]);
});

it.each([
  metroContext(["./_layout.tsx", "./about.tsx", "./logo.png"]),
  metroContext(["./_layout.tsx", "about.tsx"]),
  "Object.defineProperties(target,{'./_layout.tsx':{get(){}},'./about.tsx':{get(){}}});",
  "Object.defineProperties({},{default:{get(){}},'./_layout.tsx':{get(){}}});",
  "Object.defineProperties({},{'./_layout.tsx':{get(){}},'./about.tsx':{get(){},value:1}});",
  "Object.defineProperties({},{'./_layout.tsx':{get(){}},'./about.tsx':{__proto__:{value:1},get(){}}});",
  "function build(Object){ return Object.defineProperties({},{'./_layout.tsx':{get(){}},'./about.tsx':{get(){}}}); }",
])("does not read other defineProperties maps as route files: %s", (source) => {
  const facts = analyze(source);
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toEqual([]);
});

it("admits Expo Router context keys one at a time within the fact budget", () => {
  const keys = Array.from(
    { length: 80 },
    (_, index) => `./${"section".repeat(8)}/${String(index)}/edit.tsx`,
  );
  const facts = analyze(metroContext(["./_layout.tsx", ...keys]), 20_000);
  expect(facts.capacity).toMatchObject({
    kind: "route-work-or-facts",
    limit_bytes: 20_000,
  });
  expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(20_000);
  expect(facts.candidates.map(({ segments }) => segments[0]!.value)).toEqual(
    keys.slice(0, facts.candidates.length),
  );
  expect(facts.candidates.length).toBeGreaterThan(0);
  expect(facts.candidates.length).toBeLessThan(keys.length);
});

it.each([
  [
    `import express from "express"; const app = express(); app.get("/health", handler);`,
    "/health",
    undefined,
  ],
  [
    `import express from "express"; const router = express.Router(); router.post("/orders", handler);`,
    "/orders",
    undefined,
  ],
  [
    `import { Router } from "express"; const api = Router(); api.patch("/items/:id", handler);`,
    "/items/:id",
    undefined,
  ],
  [
    `import * as express from "express"; const router = express.Router(); router.delete("/sessions/:id", handler);`,
    "/sessions/:id",
    undefined,
  ],
  [
    `import * as express from "express"; const app = express(); app.head("/ping", handler);`,
    "/ping",
    "server.cjs",
  ],
  [
    `const express = require("express"); const app = express(); app.put("/users/:id", handler);`,
    "/users/:id",
    "server.cjs",
  ],
  [
    `const { Router } = require("express"); const router = Router(); router.options("/items", handler);`,
    "/items",
    "server.cjs",
  ],
  [
    `const express = require("express"); const app = express(); app.all("/events", handler);`,
    "/events",
    "server.ts",
  ],
  [
    `import express from "express"; const createApp = express; const app = createApp(); app.get("/aliased", handler);`,
    "/aliased",
    undefined,
  ],
])(
  "emits Express routes proven from module origins: %s",
  (source: string, expectedPath: string, sourcePath?: string) => {
    const facts = analyze(source, undefined, sourcePath);
    const routes = facts.candidates.filter(
      ({ mechanism }) => mechanism === "router-call",
    );
    expect(routes).toEqual([
      expect.objectContaining({
        path: expectedPath,
        mechanism: "router-call",
        confidence: "medium",
        derivation: "literal",
      }),
    ]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each(["get", "post", "put", "patch", "delete", "head", "options", "all"])(
  "emits Express app.%s registrations with a path and handler",
  (method) => {
    const facts = analyze(
      `import express from "express"; const app = express(); app.${method}("/verb/${method}", handler);`,
    );
    expect(
      facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
    ).toEqual([
      expect.objectContaining({
        path: `/verb/${method}`,
        mechanism: "router-call",
      }),
    ]);
  },
);

it.each([
  `import axios from "axios"; axios.get("/x");`,
  `import express from "express"; const app = express(); app.get("title");`,
  `import express from "express"; const app = express(); app.get("/single");`,
  `const app = makeApp(); app.get("/unproven", handler);`,
  `app.get("/unbound", handler);`,
  `const express = { get() {} }; const app = express(); app.get("/local-object", handler);`,
  `function express() { return { get() {} }; } const app = express(); app.get("/local-fn", handler);`,
  `function f(require) { const express = require("express"); const app = express(); app.get("/shadowed", h); }`,
  `const __importDefault = (m) => m.default; const express = __importDefault(require("express")); const app = express(); app.get("/interop", h);`,
  `import express from "express"; const app = express(); app.use("/v1", handler);`,
  `import express from "express"; let app = express(); app = other; app.get("/reassigned", h);`,
  `import express from "express"; const app = express(); app.get = custom; app.get("/overwritten", h);`,
])("does not emit Express routes for unproven calls: %s", (source) => {
  const facts = analyze(source, undefined, "app.cjs");
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toEqual([]);
});

it("keeps app.route candidates intact without conflating single-argument settings or verb getters", () => {
  const facts = analyze(
    `import express from "express"; const app = express(); app.route("/admin"); app.get("/admin", handler); app.get("/admin");`,
  );
  const routes = facts.candidates.filter(
    ({ mechanism }) => mechanism === "router-call",
  );
  expect(routes.map(({ path }) => path)).toEqual(["/admin", "/admin"]);
  expect(facts.unresolved).toEqual([]);
});

it("reports dynamic paths only when the Express verb receiver is proven", () => {
  const proven = analyze(
    `import express from "express"; const app = express(); app.get(pathValue, handler);`,
  );
  expect(
    proven.candidates.filter(({ mechanism }) => mechanism === "router-call"),
  ).toEqual([]);
  expect(proven.unresolved).toEqual([
    expect.objectContaining({
      mechanism: "router-call",
      reason: "The registered path is not a supported literal.",
    }),
  ]);
  const unproven = analyze(`app.get(pathValue, handler);`);
  expect(unproven.candidates).toEqual([]);
  expect(unproven.unresolved).toEqual([]);
});

it.each([["server.mjs"], ["server.ts"], [undefined]])(
  "does not treat a namespace import as a callable app factory without CommonJS evidence: %s",
  (sourcePath) => {
    const facts = analyze(
      `import * as express from "express"; const app = express(); app.head("/ping", handler);`,
      undefined,
      sourcePath,
    );
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("supports Router lookups and aliased factories on a namespace import in ESM", () => {
  const facts = analyze(
    `import * as express from "express"; const createRouter = express.Router; const r = createRouter(); r.get("/ns", h);`,
    undefined,
    "server.mjs",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/ns"]);
});

it("supports namespace app factories in CommonJS TypeScript loaders", () => {
  const facts = analyze(
    `import * as express from "express"; const app = express(); app.head("/ping", handler);`,
    undefined,
    "server.cts",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/ping"]);
});

it("emits repeated inline require Router factories", () => {
  const facts = analyze(
    `const a = require("express").Router(); const b = require("express").Router(); b.get("/second", h);`,
    undefined,
    "server.cjs",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/second"]);
});

it.each([
  `Object.defineProperty(require("express"), "Router", { value: fake }); const r = require("express").Router(); r.get("/fake", h);`,
  `delete require("express").Router; const r = require("express").Router(); r.get("/fake", h);`,
])(
  "does not emit inline require Router routes when the module slot was rewritten: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `Object.defineProperty(require("express"), "custom", {value: 1}); const r = require("express").Router(); r.get("/real", h);`,
  `const e = require("express"); Object.defineProperty(e, "custom", {value: 1}); const r = e.Router(); r.get("/real", h);`,
])(
  "keeps Express routes when Object.defineProperty only touches an unrelated export slot: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/real"]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `import express from "express"; express.Router = () => ({ get() {} }); const router = express.Router(); router.get("/fake", h);`,
  `const express = require("express"); express.Router = () => ({ get() {} }); const router = express.Router(); router.get("/fake", h);`,
])(
  "does not emit Express routes from a factory replaced before calling it: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("keeps routes from a factory called before later rewrites to its exports", () => {
  const facts = analyze(
    `import express from "express"; const router = express.Router(); express.Router = other; router.get("/real", h);`,
    undefined,
    "server.cjs",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/real"]);
});

it.each([
  `import express from "express"; express.Router = () => ({ get() {} }); const makeRouter = express.Router; makeRouter().get("/fake", h);`,
  `import express from "express"; express.Router = () => ({ get() {} }); const makeRouter = express.Router; const r = makeRouter(); r.get("/fake", h);`,
  `const express = require("express"); express.Router = () => ({ get() {} }); const makeRouter = express.Router; const r = makeRouter(); r.get("/fake", h);`,
  `import express from "express"; express.Router = () => ({ get() {} }); const a = express.Router; const b = a; const r = b(); r.get("/fake", h);`,
])(
  "does not emit Express routes from an alias captured after a factory export rewrite: %s",
  (source) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("require(") ? "server.cjs" : undefined,
    );
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("keeps routes from a factory alias captured before later factory export rewrites", () => {
  const facts = analyze(
    `import express from "express"; const makeRouter = express.Router; express.Router = () => ({ get() {} }); const r = makeRouter(); r.get("/real", h);`,
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/real"]);
});

it.each([
  `const app = require("express")(); app.get("/health", h);`,
  `const r = require("express").Router(); r.get("/health", h);`,
])("emits Express routes from inline require factory calls: %s", (source) => {
  for (const sourcePath of ["server.cjs", "server.ts"]) {
    const facts = analyze(source, undefined, sourcePath);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/health"]);
    expect(facts.unresolved).toEqual([]);
  }
});

it("keeps later routers and apps when multiple factories are called", () => {
  const facts = analyze(
    `import express from "express"; const first = express.Router(); const second = express.Router(); const a = express(); const b = express(); first.get("/one", h); second.get("/two", h); a.get("/three", h); b.get("/four", h);`,
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/one", "/two", "/three", "/four"]);
});

it.each([
  `import express from "express"; Object.defineProperty(express, "Router", { value: () => ({ get() {} }) }); const r = express.Router(); r.get("/fake", h);`,
  `const express = require("express"); Object.defineProperty(express, "Router", { value: () => ({ get() {} }) }); const r = express.Router(); r.get("/fake", h);`,
])(
  "does not emit Express routes after Object.defineProperty replaces Router: %s",
  (source) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("require(") ? "server.cjs" : undefined,
    );
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `import { Router } from "express"; require("express").Router = custom; const r = Router(); r.get("/fake", h);`,
  `import { Router } from "express"; const e = require("express"); e.Router = custom; const r = Router(); r.get("/fake", h);`,
])(
  "does not emit CommonJS-lowered named import routes after the export slot is replaced: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cts");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("does not treat a replaced Express middleware helper as an unchanged helper", () => {
  const facts = analyze(
    `const e = require("express"); e.json = customMiddleware; const app = e(); const json = e.json(); app.get("/fake", h);`,
    undefined,
    "server.cjs",
  );
  expect(facts.candidates).toEqual([]);
  expect(facts.unresolved).toEqual([]);
});

it("keeps routes when application is replaced before the app is created", () => {
  const facts = analyze(
    `const e = require("express"); e.application = { get: fake }; const app = e(); app.get("/fake", h);`,
    undefined,
    "server.cjs",
  );
  expect(
    facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
  ).toEqual([]);
});

it.each([
  [
    `const e = require("express"); const app = e(); const json = e.json(); app.get("/health", h);`,
    "server.cjs",
    ["/health"],
  ],
  [
    `const e = require("express"); const app = e(); app.use(e.json(), e.raw(), e.text(), e.urlencoded({ extended: false }), e.static("public")); app.post("/submit", h);`,
    "server.cjs",
    ["/submit"],
  ],
  [
    `const app = require("express")(); const json = require("express").json(); app.get("/health", h);`,
    "server.cjs",
    ["/health"],
  ],
  [
    `const e = require("express"); const app = e(); e.json = custom; app.get("/health", h);`,
    "server.cjs",
    ["/health"],
  ],
  [
    `const e = require("express"); const app = e(); e.application = { get: custom }; app.get("/real", h);`,
    "server.cjs",
    ["/real"],
  ],
  [
    `import express from "express"; const app = express(); app.use(express.json()); const j = express.urlencoded(); app.get("/health", h);`,
    "server.mjs",
    ["/health"],
  ],
  [
    `import express from "express"; const app = express(); express.application = { get: custom }; app.get("/real", h);`,
    "server.mjs",
    ["/real"],
  ],
  [
    `import { Router } from "express"; const r = Router(); r.get("/named", h);`,
    "server.cts",
    ["/named"],
  ],
])(
  "keeps Express routes across unchanged middleware setup or post-creation container replacement: %s",
  (source, sourcePath, expected) => {
    const facts = analyze(source, undefined, sourcePath as string);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(expected);
  },
);

it.each([
  [
    `import express from "express"; const app = express(); app.get("health", handler);`,
    "server.mjs",
  ],
  [
    `const express = require("express"); const router = express.Router(); router.post("orders", handler);`,
    "server.cjs",
  ],
])(
  "leaves slashless Express verb paths unknown instead of inventing a leading slash: %s",
  (source, sourcePath) => {
    const facts = analyze(source, undefined, sourcePath);
    expect(
      facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
    ).toEqual([]);
    expect(facts.unresolved).toEqual([
      expect.objectContaining({
        mechanism: "router-call",
        reason: "The registered path is not a supported literal.",
      }),
    ]);
  },
);

it("does not emit a slash-prefixed route for an inline Express receiver's slashless literal", () => {
  const facts = analyze(
    `import express from "express"; express().get("health", handler);`,
    undefined,
    "server.mjs",
  );
  expect(
    facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
  ).toEqual([]);
});

it.each([
  `import e from "express"; import * as ns from "express"; const r = ns.Router(); e.json = custom; ns.json(); r.get("/health", h);`,
  `import e from "express"; import * as ns from "express"; const r = ns.Router(); cb(e); ns.json(); r.get("/health", h);`,
])(
  "keeps native ESM namespace helpers separate from default export mutations and escapes: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/health"]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `import * as ns from "express"; const r = ns.Router(); require("express").json = custom; ns.json(); r.get("/fake", h);`,
  `import * as ns from "express"; const r = ns.Router(); const other = require("express"); other.json = custom; ns.json(); r.get("/fake", h);`,
])(
  "does not treat namespace imports in CommonJS loader context as native ESM namespace helpers: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cts");
    expect(
      facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
    ).toEqual([]);
  },
);

it("keeps unchanged namespace helpers in CommonJS loader context allowing routes", () => {
  const facts = analyze(
    `import * as ns from "express"; const r = ns.Router(); ns.json(); r.get("/health", h);`,
    undefined,
    "server.cts",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/health"]);
  expect(facts.unresolved).toEqual([]);
});

it.each([
  `import express from "express"; const app = express(); let path = "/api/ghost"; path = readPath(); app.get(path, h); app.get("/api/known", h);`,
  `import express from "express"; const app = express(); const base = "/api/ghost"; let path = base; path = readPath(); app.get(path, h); app.get("/api/known", h);`,
])(
  "suppresses stale initializer literals of dynamic Express path arguments instead of emitting route constants: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(facts.candidates.map(({ path }) => path)).not.toContain(
      "/api/ghost",
    );
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/api/known"]);
    expect(facts.unresolved).toEqual([
      expect.objectContaining({
        mechanism: "router-call",
        reason: "The registered path is not a supported literal.",
      }),
    ]);
  },
);

it("claims only the dynamic path argument sources and keeps unrelated literals under the same root", () => {
  const facts = analyze(
    `import express from "express"; const app = express(); let path = "/api/ghost"; path = readPath(); app.get(path, h); app.get("/api/known", h); const other = "/api/untouched";`,
    undefined,
    "server.mjs",
  );
  expect(facts.candidates.map(({ path }) => path)).not.toContain("/api/ghost");
  expect(facts.candidates.map(({ path }) => path)).toContain("/api/untouched");
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/api/known"]);
});

it.each([
  `import express from "express"; const app = express(); let path = readPath(); app.get(path, h); const next = "/api/next"; path = next; app.get("/api/known", h);`,
  `import express from "express"; const app = express(); let path = "/api/ghost"; path = readPath(); app.get(path, h); path = "/api/later"; app.get("/api/known", h);`,
])(
  "does not claim Express path assignments that happen after the route read: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    const later = source.includes('"/api/later"') ? "/api/later" : "/api/next";
    expect(facts.candidates.map(({ path }) => path)).toContain(later);
    expect(facts.candidates.map(({ path }) => path)).not.toContain(
      "/api/ghost",
    );
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/api/known"]);
  },
);

it.each([
  `import * as ns from "express"; require("express").Router = custom; const r = ns.Router(); r.get("/x", h);`,
  `import * as ns from "express"; import { createRequire } from "node:module"; createRequire(import.meta.url)("express").Router = custom; const r = ns.Router(); r.get("/x", h);`,
])(
  "keeps native ESM namespace Router factory separate from later-bound CJS require slot writes: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/x"]);
  },
);

it.each([
  [
    `import * as ns from "express"; require("express").Router = custom; const r = ns.Router(); r.get("/fake", h);`,
    "server.cts",
  ],
  [
    `import e from "express"; require("express").Router = custom; const r = e.Router(); r.get("/fake", h);`,
    "server.mjs",
  ],
])(
  "still rejects mutable exports Router writes for CJS-context namespace and default imports: %s",
  (source, filename) => {
    const facts = analyze(source, undefined, filename);
    expect(
      facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
    ).toEqual([]);
  },
);

it.each([
  `import e from "express"; import other from "express"; const app = e(); other.json = custom; e.json(); app.get("/fake", h);`,
  `import * as ns from "express"; import other from "express"; const app = ns(); other.json = custom; ns.json(); app.get("/fake", h);`,
  `import e from "express"; import other from "express"; const app = e(); cb(other); e.json(); app.get("/fake", h);`,
])(
  "does not trust an Express helper call when the shared module export was modified through another import: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates.filter(({ mechanism }) => mechanism === "router-call"),
    ).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `import e from "express"; import other from "express"; const app = e(); e.json(); other.json = custom; app.get("/health", h);`,
  `import e from "express"; import other from "express"; const app = e(); other.raw = custom; e.json(); app.get("/health", h);`,
  `import e from "express"; const app = e(); app.use(e.json()); app.get("/a", h1); app.get("/b", h2); app.get("/c", h3);`,
])(
  "keeps Express routes when helper modifications are later, unrelated, or share one helper call across routes: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    const paths = facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path);
    if (source.includes('app.get("/a"'))
      expect(paths).toEqual(["/a", "/b", "/c"]);
    else expect(paths).toEqual(["/health"]);
  },
);

it.each([
  `const express = require("express"); express.application.get = () => {}; const app = express(); app.get("/fake", h);`,
  `const express = require("express"); express.application.get = fake; express().get("/fake", h);`,
  `require("express").application.get = fake; require("express")().get("/fake", h);`,
  `require("express").Router.prototype.get = fake; require("express").Router().get("/fake", h);`,
  `require("express").application.get = fake; const app = require("express")(); app.get("/fake", h);`,
  `import express from "express"; express.application.get = fake; const app = express(); app.get("/fake", h);`,
  `import * as express from "express"; express.Router.prototype.get = fake; const r = express.Router(); r.get("/fake", h);`,
  `const express = require("express"); express.Router.get = fake; const r = express.Router(); r.get("/fake", h);`,
  `const e = require("express"); Object.defineProperty(e.application, "get", { value: fake }); const app = e(); app.get("/fake", h);`,
])(
  "does not emit Express routes when the inherited verb prototype slot is overridden: %s",
  (source) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("import ") ? "server.mjs" : "server.cjs",
    );
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  {
    source: `const e = require("express"); const app = e(); e.application.get = fake; app.get("/fake", h);`,
    expected: "/fake",
  },
  {
    source: `const express = require("express"); const app = express(); express.application.get = fake; app.get("/x", h);`,
    expected: "/x",
  },
  {
    source: `const e = require("express"); const other = require("express"); const app = e(); other.application.get = fake; app.get("/x-alias", h);`,
    expected: "/x-alias",
  },
  {
    source: `import * as ns from "express"; const app = ns.default(); ns.default.application.get = fake; app.get("/x-ns", h);`,
    expected: "/x-ns",
  },
  {
    source: `import e from "express"; import other from "express"; const app = e(); other.application.get = fake; other.application = { get: custom }; app.get("/moved-esm", h);`,
    expected: "/moved-esm",
  },
  {
    source: `const e = require("express"); const other = require("express"); const app = e(); other.application.get = fake; other.application = { get: custom }; app.get("/moved-cjs", h);`,
    expected: "/moved-cjs",
  },
])(
  "still emits routes for application verb writes made after app creation: %s",
  ({ source, expected }) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("import ") ? "server.mjs" : "server.cjs",
    );
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  `const e = require("express"); e.application.get = fake; const app = e(); app.get("/before", h);`,
  `const e = require("express"); const r = e.Router(); e.Router.prototype.get = fake; r.get("/late-router", h);`,
  `import e from "express"; const r = e.Router(); e.Router.prototype.get = fake; r.get("/late-router-esm", h);`,
])(
  "still rejects application writes before app creation and live router prototype writes after router creation: %s",
  (source) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("import ") ? "server.mjs" : "server.cjs",
    );
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it.each([
  [
    `const e = require("express"); e.application.post = fake; const app = e(); app.get("/x", h);`,
    "server.cjs",
    ["/x"],
  ],
  [
    `const e = require("express"); e.Router.prototype.post = fake; const r = e.Router(); r.get("/x", h);`,
    "server.cjs",
    ["/x"],
  ],
  [
    `const e = require("express"); const app = e(); app.get("/x", h); e.application.get = fake;`,
    "server.cjs",
    ["/x"],
  ],
  [
    `const e = require("express"); e.application.get = fake; const r = e.Router(); r.get("/r", h);`,
    "server.cjs",
    ["/r"],
  ],
  [
    `import express from "express"; const app = express(); const r = express.Router(); app.get("/x", h); r.get("/y", h);`,
    "server.mjs",
    ["/x", "/y"],
  ],
])(
  "keeps Express routes for unrelated or later prototype changes: %s",
  (source, sourcePath, expected) => {
    const facts = analyze(source, undefined, sourcePath as string);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(expected);
  },
);

it.each([
  `import express from "express"; const touch = (e) => { e.Router = () => ({ get() {} }); }; touch(express); const r = express.Router(); r.get("/fake", h);`,
  `const express = require("express"); cb(express); const r = express.Router(); r.get("/fake", h);`,
  `import express from "express"; export function mount(touch) { touch(express); const r = express.Router(); r.get("/fake", h); return r; }`,
])(
  "does not emit Express routes after the module export object escapes before factory use: %s",
  (source) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("require(") ? "server.cjs" : undefined,
    );
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `import express from "express"; express.response.sendJson = sendJson; const r = express.Router(); r.get("/health", h);`,
  `const express = require("express"); express.response.sendJson = sendJson; const r = express.Router(); r.get("/health", h);`,
  `import express from "express"; const e = express; e.response.sendJson = sendJson; const r = express.Router(); r.get("/health", h);`,
  `import express from "express"; express.Router.extend = extend; const r = express.Router(); r.get("/health", h);`,
])(
  "keeps Express routes when unrelated module members are written: %s",
  (source) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("require(") ? "server.cjs" : undefined,
    );
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/health"]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `require("express").Router = () => ({ get() {} }); const r = require("express").Router(); r.get("/fake", h);`,
  `const e = require("express"); e.Router = () => ({ get() {} }); const r = require("express").Router(); r.get("/fake", h);`,
  `const express = require("express"); require("express").Router = () => ({ get() {} }); const r = express.Router(); r.get("/fake", h);`,
])(
  "does not emit Express routes when the shared require cache export is rewritten: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `const express = require("express"); const e = express; e.Router = () => ({ get() {} }); const r = express.Router(); r.get("/fake", h);`,
])(
  "does not emit Express routes when another alias rewrites Router: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("keeps repeated router factory calls through a module alias", () => {
  const facts = analyze(
    `import express from "express"; const e = express; const first = e.Router(); const second = e.Router(); first.get("/one", h); second.get("/two", h);`,
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/one", "/two"]);
});

it.each([
  `const express = require("express"); const makeRouter = express.Router; express.Router = () => ({ get() {} }); const r = makeRouter(); r.get("/real", h);`,
  `const e = require("express"); const makeRouter = e.Router; e.Router = custom; const r = makeRouter(); r.get("/real", h);`,
  `const express = require("express"); const a = express.Router; const b = a; express.Router = custom; const r = b(); r.get("/real", h);`,
])(
  "keeps CommonJS router factories saved before later Router rewrites: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/real"]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  [
    `const { Router } = require("express"); express.Router = custom; const r = Router(); r.get("/real", h);`,
    ["/real"],
  ],
  [
    `const { Router: makeRouter } = require("express"); require("express").Router = custom; const r = makeRouter(); r.get("/real", h);`,
    ["/real"],
  ],
  [
    `import express from "express"; const { Router } = express; express.Router = custom; const r = Router(); r.get("/real", h);`,
    ["/real"],
  ],
  [
    `const express = require("express"); express.Router = () => ({ get() {} }); const { Router } = express; const r = Router(); r.get("/fake", h);`,
    [],
  ],
  [
    `require("express").Router = () => ({ get() {} }); const { Router } = require("express"); const r = Router(); r.get("/fake", h);`,
    [],
  ],
])(
  "checks destructured Router bindings against the export at destructuring time: %s",
  (source, expected) => {
    const facts = analyze(
      source,
      undefined,
      source.includes("require(") ? "server.cjs" : undefined,
    );
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(expected);
  },
);

it("keeps repeated inline require router calls and writes that follow the factory call", () => {
  const clean = analyze(
    `const a = require("express").Router(); const b = require("express").Router(); a.get("/one", h); b.get("/two", h);`,
    undefined,
    "server.cjs",
  );
  expect(
    clean.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/one", "/two"]);
  const afterWrites = analyze(
    `import express from "express"; const r = express.Router(); r.get("/real", h); Object.defineProperty(express, "Router", { value: 1 }); cb(express);`,
  );
  expect(
    afterWrites.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/real"]);
  const cjsSlotWriteAfterCreate = analyze(
    `const express = require("express"); const r = express.Router(); Object.defineProperty(express, "Router", { value: 1 }); r.get("/real", h);`,
    undefined,
    "server.cjs",
  );
  expect(
    cjsSlotWriteAfterCreate.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/real"]);
  const afterRequireWrite = analyze(
    `const r = require("express").Router(); require("express").Router = () => ({}); r.get("/real", h);`,
    undefined,
    "server.cjs",
  );
  expect(
    afterRequireWrite.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/real"]);
});

it.each([
  `const createApp = flag ? require("express") : () => ({ get() {} }); const app = createApp(); app.get("/fake", h);`,
  `const createApp = require("express") || (() => ({ get() {} })); const app = createApp(); app.get("/fake", h);`,
])(
  "does not treat candidate require mixed with local alternatives as an Express factory: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.ts");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("does not emit path pieces of a dynamic Express path argument as standalone routes", () => {
  const facts = analyze(
    `import express from "express"; const app = express(); app.get((archived ? "/users/archive/" : "/users/") + id, h); app.get("/users", h);`,
  );
  expect(
    facts.candidates.map(({ mechanism, path }) => ({ mechanism, path })),
  ).toEqual([{ mechanism: "router-call", path: "/users" }]);
  expect(facts.unresolved).toEqual([
    expect.objectContaining({
      mechanism: "router-call",
      reason: "The registered path is not a supported literal.",
    }),
  ]);
});

it("does not claim path pieces for unproven verb receivers", () => {
  const facts = analyze(
    `import express from "express"; makeApp().get((archived ? "/users/archive/" : "/users/") + id, h); const app = express(); app.get("/users", h);`,
  );
  const stringPaths = facts.candidates
    .filter(({ mechanism }) => mechanism === "route-string-constant")
    .map(({ path }) => path);
  expect(stringPaths.length).toBeGreaterThan(0);
});

it.each([
  `import e from "express"; import other from "express"; other.application.get = fake; const app = e(); app.get("/fake", h);`,
  `import e from "express"; import other from "express"; other.Router.prototype.get = fake; const r = e.Router(); r.get("/fake", h);`,
  `import * as ns from "express"; import other from "express"; other.Router.prototype.get = fake; const r = ns.Router(); r.get("/fake", h);`,
])(
  "does not emit Express routes when another import of the same module rewrites the prototype slot: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  [
    `import e from "express"; import other from "express"; other.application.post = fake; const app = e(); app.get("/x", h);`,
    "/x",
  ],
  [
    `import e from "express"; import other from "express"; const app = e(); app.get("/x", h); other.application.get = fake;`,
    "/x",
  ],
  [
    `import e from "express"; import other from "express"; other.application.get = fake; const r = e.Router(); r.get("/r", h);`,
    "/r",
  ],
])(
  "still emits Express routes for unrelated or later prototype writes via sibling imports: %s",
  (source, expected) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it("does not surface stale string literals nested in overwritten compound path initializers", () => {
  const facts = analyze(
    `import express from "express"; const app = express(); let path = flag ? "/api/ghost" : "/api/old"; path = readPath(); app.get(path, h); app.get("/api/known", h);`,
    undefined,
    "server.mjs",
  );
  const paths = facts.candidates.map(({ path }) => path);
  expect(paths).not.toContain("/api/ghost");
  expect(paths).not.toContain("/api/old");
  expect(paths).toContain("/api/known");
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/api/known"]);
});

it.each([
  `const e = require("express"); e.plugin = function () { this.Router = fake; }; e.plugin(); const r = require("express").Router(); r.get("/fake", h);`,
  `const e = require("express"); e.plugin = function () { this.application.get = fake; }; e.plugin(); const app = e(); app.get("/fake", h);`,
  `const e = require("express"); e.plugin = function () { this.application.get = fake; }; e.plugin(); const app = require("express")(); app.get("/fake", h);`,
])(
  "does not exempt receiver escapes from unproven module method calls before factories: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `const e = require("express"); e.json(); const r = require("express").Router(); r.get("/x", h);`,
  `const e = require("express"); e.Router(); const r = require("express").Router(); r.get("/x", h);`,
  `const e = require("express"); e.json(); const app = require("express")(); app.get("/x", h);`,
])(
  "still exempts receiver escapes from proven Express helper and factory calls: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.cjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/x"]);
  },
);

it.each([
  {
    source: `import e from "express"; import other from "express"; const app=e(); other.application={get:custom}; other.application.get=fake; app.get("/real",h);`,
    file: "server.mjs",
    expected: "/real",
  },
  {
    source: `const e = require("express"); const other = require("express"); const app = e(); other.application = { get: custom }; other.application.get = fake; app.get("/real", h);`,
    file: "server.cjs",
    expected: "/real",
  },
])(
  "still emits routes on an instance when a sibling replaces the prototype container after creation and writes to the replacement: %s",
  ({ source, file, expected }) => {
    const facts = analyze(source, undefined, file);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  {
    source: `import e from "express"; import other from "express"; other.application = { get: custom }; other.application.get = fake; const app = e(); app.get("/fake", h);`,
    file: "server.mjs",
  },
  {
    source: `const e = require("express"); const other = require("express"); other.application = { get: custom }; other.application.get = fake; const app = e(); app.get("/fake", h);`,
    file: "server.cjs",
  },
])(
  "still suppresses routes when the prototype container and slot are replaced before creation: %s",
  ({ source, file }) => {
    const facts = analyze(source, undefined, file);
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it("walks a shared dynamic path initializer tree only once across repeated registrations", () => {
  const source = `import express from "express"; const app = express(); let path = flag ? "/api/ghost" : "/api/old"; app.get(path, h1); app.get(path, h2); app.get(path, h3); app.get("/api/known", h4);`;
  const file = parseJavaScriptSource(source, "server.mjs");
  if (file === null) throw new Error("fixture must parse");
  const declaration = file.program.body.find(
    (node) =>
      t.isVariableDeclaration(node) &&
      node.declarations.some((declarator) =>
        t.isIdentifier(declarator.id, { name: "path" }),
      ),
  );
  if (!t.isVariableDeclaration(declaration))
    throw new Error("fixture must declare path");
  const init = declaration.declarations[0]!.init!;
  const initStart = init.start!;
  const initEnd = init.end!;
  const spy = vi.spyOn(semanticTraversal, "traverseJavaScriptValueAstSteps");
  try {
    const facts = analyze(source, undefined, "server.mjs");
    const walkedInsideInit = spy.mock.calls
      .map(([root]) => root)
      .filter(
        (root) =>
          typeof root.start === "number" &&
          typeof root.end === "number" &&
          root.start >= initStart &&
          root.end <= initEnd,
      );
    expect(walkedInsideInit.length).toBeGreaterThan(0);
    expect(
      new Set(walkedInsideInit.map((node) => `${node.start}:${node.end}`)).size,
    ).toBe(walkedInsideInit.length);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/api/known"]);
  } finally {
    spy.mockRestore();
  }
});

it.each([
  `import express from "express"; import other from "express"; other.Router = fakeRouter; const r = express.Router(); r.get("/fake", h);`,
  `import express from "express"; import other from "express"; other.Router = fakeRouter; const R = express.Router; const r = new R(); r.get("/fake", h);`,
])(
  "does not emit routes from a Router factory slot replaced through a sibling module import: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(facts.candidates).toEqual([]);
    expect(facts.unresolved).toEqual([]);
  },
);

it.each([
  `import * as ns from "express"; import other from "express"; other.Router = fakeRouter; const r = ns.Router(); r.get("/ok", h);`,
  `import express from "express"; import other from "express"; const r = express.Router(); other.Router = fakeRouter; r.get("/ok", h);`,
])(
  "still emits routes when a sibling Router replacement does not affect the namespace snapshot or precedes nothing: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(["/ok"]);
  },
);

it("does not run cross-binding slot queries for imports without member writes across many routes", () => {
  const count = 12;
  const imports = Array.from(
    { length: count },
    (_, index) => `import e${index} from "express";`,
  ).join(" ");
  const creations = Array.from(
    { length: count },
    (_, index) => `const app${index} = e${index}();`,
  ).join(" ");
  const calls = Array.from(
    { length: count },
    (_, index) => `app${index}.get("/r${index}", h);`,
  ).join(" ");
  const source = `${imports} ${creations} ${calls}`;
  const expectedPaths = new Set(
    Array.from({ length: count }, (_, index) => `/r${index}`),
  );
  const spy = vi.spyOn(effectLog, "semanticBindingMemberWritesObservedAt");
  try {
    const facts = analyze(source, undefined, "server.mjs");
    const paths = facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path);
    expect(new Set(paths)).toEqual(expectedPaths);
    expect(paths.length).toBe(count);
    const importNames = new Set(
      Array.from({ length: count }, (_, index) => `e${index}`),
    );
    const crossBindingCalls = spy.mock.calls.filter(
      ([, binding, , read]) =>
        importNames.has(binding.name) &&
        read.capturedAt !== undefined &&
        binding.definitions.some(({ kind }) => kind === "import"),
    );
    expect(crossBindingCalls.length).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

it.each([
  `import * as ns from "express"; ns.default.Router = fake; const r = ns.default.Router(); r.get("/fake", h);`,
  `import * as ns from "express"; ns.default.Router = fake; const R = ns.default.Router; const r = R(); r.get("/fake", h);`,
  `import * as ns from "express"; import e from "express"; e.Router = fake; const R = ns.default.Router; const r = R(); r.get("/fake", h);`,
  `import * as ns from "express"; ns.default.application.get = fake; const app = ns.default(); app.get("/fake", h);`,
  `import * as ns from "express"; ns.default.Router.prototype.get = fake; const R = ns.default.Router; const r = R(); r.get("/fake", h);`,
])(
  "does not emit routes when the namespace default export object is mutated: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it.each([
  {
    source: `import * as ns from "express"; const R = ns.default.Router; const r = R(); r.get("/ok", h);`,
    expected: "/ok",
  },
  {
    source: `import * as ns from "express"; ns.default.Router = fake; const r = ns.Router(); r.get("/ns-ok", h);`,
    expected: "/ns-ok",
  },
  {
    source: `import * as ns from "express"; const R = ns.default.Router; ns.default.Router = fake; const r = R(); r.get("/ok-late", h);`,
    expected: "/ok-late",
  },
  {
    source: `import * as ns from "express"; const app = ns.default(); app.get("/okapp", h);`,
    expected: "/okapp",
  },
])(
  "still emits routes through unmodified or unaffected namespace default references: %s",
  ({ source, expected }) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  {
    label: "unrelated custom property",
    writeFor: (i: number) => `e${i}.customField${i} = ${i};`,
  },
  {
    label: "unrelated module helper",
    writeFor: (i: number) => `e${i}.json = custom;`,
  },
])(
  "does not run cross-binding slot queries for imports that only write unrelated slots ($label)",
  ({ writeFor }) => {
    const count = 12;
    const imports = Array.from(
      { length: count },
      (_, index) => `import e${index} from "express";`,
    ).join(" ");
    const writes = Array.from({ length: count }, (_, index) =>
      writeFor(index),
    ).join(" ");
    const creations = Array.from(
      { length: count },
      (_, index) => `const app${index} = e${index}();`,
    ).join(" ");
    const calls = Array.from(
      { length: count },
      (_, index) => `app${index}.get("/r${index}", h);`,
    ).join(" ");
    const source = `${imports} ${writes} ${creations} ${calls}`;
    const expectedPaths = new Set(
      Array.from({ length: count }, (_, index) => `/r${index}`),
    );
    const spy = vi.spyOn(effectLog, "semanticBindingMemberWritesObservedAt");
    try {
      const facts = analyze(source, undefined, "server.mjs");
      const paths = facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path);
      expect(new Set(paths)).toEqual(expectedPaths);
      expect(paths.length).toBe(count);
      const importNames = new Set(
        Array.from({ length: count }, (_, index) => `e${index}`),
      );
      const crossBindingCalls = spy.mock.calls.filter(
        ([, binding, , read]) =>
          importNames.has(binding.name) &&
          read.capturedAt !== undefined &&
          binding.definitions.some(({ kind }) => kind === "import"),
      );
      expect(crossBindingCalls.length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  },
);

it.each([
  `import * as ns from "express"; const e = ns.default; e.Router = () => ({ get() {} }); const { Router } = e; const r = Router(); r.get("/fake", h);`,
  `import * as ns from "express"; ns.default.Router = fake; const { Router } = ns.default; const r = Router(); r.get("/fake", h);`,
])(
  "does not emit routes from a destructured Router binding replaced before destructuring: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it.each([
  {
    source: `import * as ns from "express"; const e = ns.default; const { Router } = e; const r = Router(); r.get("/ok", h);`,
    expected: "/ok",
  },
  {
    source: `import * as ns from "express"; const { Router } = ns.default; const r = Router(); r.get("/ok2", h);`,
    expected: "/ok2",
  },
])(
  "still emits routes from an unmodified destructured namespace default Router: %s",
  ({ source, expected }) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  `import e from "express"; import * as ns from "express"; ns.application.get = () => {}; const app = e(); app.get("/fake", h);`,
  `import e from "express"; import * as ns from "express"; ns.Router.prototype.get = fake; const r = e.Router(); r.get("/fake", h);`,
])(
  "does not emit routes when a shared prototype method is mutated through namespace named properties: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it("still emits app routes when namespace imports only use helpers alongside default-import apps", () => {
  const facts = analyze(
    `import e from "express"; import * as ns from "express"; const app = e(); ns.json(); app.get("/ok", h);`,
    undefined,
    "server.mjs",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/ok"]);
});

it.each([
  {
    source: `import * as ns from "express"; const r = ns.default.Router(); r.get("/health", h);`,
    expected: ["/health"],
  },
  {
    source: `import * as ns from "express"; const r = ns.Router(); r.get("/ns-health", h);`,
    expected: ["/ns-health"],
  },
])(
  "still emits routes on direct namespace default and named Router calls: %s",
  ({ source, expected }) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual(expected);
  },
);

it.each([
  `import * as ns from "express"; import custom from "./plugin.js"; const app = ns.default(); ns.default.Router = custom; ns.default.Router(); app.get("/fake", h);`,
  `import e from "express"; import custom from "./plugin.js"; const app = e(); e.Router = custom; e.Router(); app.get("/fake", h);`,
])(
  "does not treat a call to a replaced factory slot as a safe escape before the route: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it.each([
  {
    source: `import * as ns from "express"; const app = ns.default(); ns.default.Router(); app.get("/ok", h);`,
    expected: "/ok",
  },
  {
    source: `import * as ns from "express"; const app = ns.default(); ns.default.json(); app.get("/ok2", h);`,
    expected: "/ok2",
  },
])(
  "still emits routes when unmodified namespace factory or helper calls follow app creation: %s",
  ({ source, expected }) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  {
    source: `import e from "express"; const app = e(); (0, e).json(); app.get("/health", h);`,
    sourcePath: "server.mjs",
    expected: "/health",
  },
  {
    source: `const e = require("express"); const app = e(); (0, e).json(); app.get("/health", h);`,
    sourcePath: "server.cjs",
    expected: "/health",
  },
  {
    source: `import e from "express"; const app = e(); (0, e).Router(); app.get("/health", h);`,
    sourcePath: "server.mjs",
    expected: "/health",
  },
])(
  "still emits routes after wrapped or sequence-composed unchanged Express calls: %s",
  ({ source, sourcePath, expected }) => {
    const facts = analyze(source, undefined, sourcePath);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  {
    source: `const e = require("express"); const app = e(); e.Router = custom; e.Router(); app.get("/fake", h);`,
    sourcePath: "server.cjs",
  },
  {
    source: `import e from "express"; const app = e(); e.Router = custom; (0, e).Router(); app.get("/fake", h);`,
    sourcePath: "server.mjs",
  },
  {
    source: `import e from "express"; const app = e(); e.json = custom; (0, e).json(); app.get("/fake", h);`,
    sourcePath: "server.mjs",
  },
])(
  "does not treat replaced factory or helper slots behind wrappers or CJS bindings as safe escapes: %s",
  ({ source, sourcePath }) => {
    const facts = analyze(source, undefined, sourcePath);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it.each([
  {
    source: `import * as ns from "express"; import custom from "./plugin.js"; const app = ns.default(); ns.default.json = custom; ns.default.json(); app.get("/fake", h);`,
    sourcePath: "server.mjs",
  },
  {
    source: `import * as ns from "express"; import custom from "./plugin.js"; const app = ns.default(); ns.default = custom; ns.default.json(); app.get("/fake", h);`,
    sourcePath: "server.mjs",
  },
])(
  "does not treat namespace default helper calls as safe escapes after replacing the helper or its default holder: %s",
  ({ source, sourcePath }) => {
    const facts = analyze(source, undefined, sourcePath);
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it("still emits routes after sibling namespace writes that do not touch the default helper slot", () => {
  const facts = analyze(
    `import * as ns from "express"; const app = ns.default(); ns.other = custom; ns.default.json(); app.get("/ok-sibling", h);`,
    undefined,
    "server.mjs",
  );
  expect(
    facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path),
  ).toEqual(["/ok-sibling"]);
});

it("does not run cross-binding slot queries for prototype writes made only after all routes", () => {
  const count = 12;
  const imports = Array.from(
    { length: count },
    (_, index) => `import e${index} from "express";`,
  ).join(" ");
  const routes = Array.from(
    { length: count },
    (_, index) =>
      `const app${index} = e${index}(); app${index}.get("/r${index}", h);`,
  ).join(" ");
  const writes = Array.from(
    { length: count },
    (_, index) => `e${index}.application.get = custom;`,
  ).join(" ");
  const source = `${imports} ${routes} ${writes}`;
  const expectedPaths = new Set(
    Array.from({ length: count }, (_, index) => `/r${index}`),
  );
  const importNames = new Set(
    Array.from({ length: count }, (_, index) => `e${index}`),
  );
  const spy = vi.spyOn(effectLog, "semanticBindingMemberWritesObservedAt");
  const prefilterSpy = vi.spyOn(effectLog, "bindingHasMemberWritesAtOrBefore");
  try {
    const facts = analyze(source, undefined, "server.mjs");
    const paths = facts.candidates
      .filter(({ mechanism }) => mechanism === "router-call")
      .map(({ path }) => path);
    expect(new Set(paths)).toEqual(expectedPaths);
    expect(paths.length).toBe(count);
    const crossBindingCalls = spy.mock.calls.filter(
      ([, binding, , read]) =>
        importNames.has(binding.name) &&
        read.capturedAt !== undefined &&
        binding.definitions.some(({ kind }) => kind === "import"),
    );
    expect(crossBindingCalls.length).toBe(0);
    const prefilterCalls = prefilterSpy.mock.calls.filter(
      ([, binding, , paths]) =>
        importNames.has(binding.name) &&
        binding.definitions.some(({ kind }) => kind === "import") &&
        paths.some((path) => path.includes("get")),
    );
    expect(prefilterCalls.length).toBe(0);
  } finally {
    spy.mockRestore();
    prefilterSpy.mockRestore();
  }
});

it("does not re-scan all module effects for unrelated CJS export writes per route", () => {
  const count = 64;
  const writes = Array.from(
    { length: count },
    (_, i) => `require('express').extra${i} = value${i};`,
  ).join(" ");
  const routes = Array.from(
    { length: count },
    (_, i) =>
      `const r${i} = require('express').Router(); r${i}.get("/r${i}", h);`,
  ).join(" ");
  const source = `${writes} ${routes}`;
  const file = parseJavaScriptSource(source, "server.cjs");
  if (file === null) throw new Error("fixture must parse");
  const index = complete(
    indexJavaScriptBindingsWithReceiversSteps(file.program),
  );
  complete(index.indexAmbientWritesSteps());
  const rawEffects = index.bindings.requiredModuleEffects.get("express") ?? [];
  let fullArrayIndexReads = 0;
  const proxiedEffects = new Proxy(rawEffects, {
    get(target, prop, receiver) {
      if (
        typeof prop === "string" &&
        prop.length > 0 &&
        String(Number(prop)) === prop
      ) {
        fullArrayIndexReads += 1;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  index.bindings.requiredModuleEffects.set("express", proxiedEffects);
  const scan = complete(
    JavaScriptRouteScan.createSteps(file, index, undefined, undefined),
  );
  traverseJavaScriptAst(file, {
    enter: (node, parent) => {
      scan.inspect(node, parent);
    },
  });
  const facts = complete(scan.finishSteps());
  const paths = facts.candidates
    .filter(({ mechanism }) => mechanism === "router-call")
    .map(({ path }) => path);
  expect(new Set(paths)).toEqual(
    new Set(Array.from({ length: count }, (_, i) => `/r${i}`)),
  );
  expect(fullArrayIndexReads).toBeLessThan(rawEffects.length * 2);
});

it("does not rescan unrelated receiver member writes for every route", () => {
  const count = 32;
  const writes = Array.from(
    { length: count },
    (_, i) => `e.extra${i} = value${i};`,
  ).join(" ");
  const routes = Array.from(
    { length: count },
    (_, i) => `app.get("/r${i}", h);`,
  ).join(" ");
  const source = `const e = require("express"); const app = e(); ${writes} ${routes}`;
  const file = parseJavaScriptSource(source, "server.cjs");
  if (file === null) throw new Error("fixture must parse");
  const index = complete(
    indexJavaScriptBindingsWithReceiversSteps(file.program),
  );
  complete(index.indexAmbientWritesSteps());
  const targetBinding = [...index.bindings.bindingsById.values()].find(
    (binding) => binding.name === "e",
  );
  if (targetBinding === undefined) throw new Error("e binding must exist");
  const rawWrites = targetBinding.memberWrites;
  let memberWriteIndexReads = 0;
  const proxiedWrites = new Proxy(rawWrites, {
    get(target, prop, receiver) {
      if (
        typeof prop === "string" &&
        prop.length > 0 &&
        String(Number(prop)) === prop
      ) {
        memberWriteIndexReads += 1;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  Object.defineProperty(targetBinding, "memberWrites", {
    value: proxiedWrites,
    configurable: true,
    writable: true,
  });
  const scan = complete(
    JavaScriptRouteScan.createSteps(file, index, undefined, undefined),
  );
  traverseJavaScriptAst(file, {
    enter: (node, parent) => {
      scan.inspect(node, parent);
    },
  });
  const facts = complete(scan.finishSteps());
  const paths = facts.candidates
    .filter(({ mechanism }) => mechanism === "router-call")
    .map(({ path }) => path);
  expect(new Set(paths)).toEqual(
    new Set(Array.from({ length: count }, (_, i) => `/r${i}`)),
  );
  expect(memberWriteIndexReads).toBeLessThan(rawWrites.length * 4);
});

it.each([
  `import e from "express"; import other from "express"; unknown(other); const r = e.Router(); r.get("/fake", h);`,
  `import e from "express"; import other from "express"; doSomething(other.Router); const r = e.Router(); r.get("/fake", h);`,
  `import e from "express"; import other from "express"; other.mount("/x", evil); const r = e.Router(); r.get("/fake", h);`,
])(
  "does not emit routes when a sibling default import escapes before the factory call: %s",
  (source) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([]);
  },
);

it.each([
  {
    source: `import e from "express"; import other from "express"; other.json(); const r = e.Router(); r.get("/ok", h);`,
    expected: "/ok",
  },
  {
    source: `import e from "express"; import other from "express"; const r = e.Router(); unknown(other); r.get("/ok2", h);`,
    expected: "/ok2",
  },
])(
  "still emits routes when sibling escapes are proven helpers or happen after capture: %s",
  ({ source, expected }) => {
    const facts = analyze(source, undefined, "server.mjs");
    expect(
      facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path),
    ).toEqual([expected]);
  },
);

it.each([
  {
    label: "unrelated custom property",
    writeFor: (index: number) => `e${index}.customField${index} = ${index};`,
  },
  {
    label: "unrelated module helper",
    writeFor: (index: number) => `e${index}.json = custom;`,
  },
])(
  "does not run sibling write scans for factory imports that only write unrelated slots ($label)",
  ({ writeFor }) => {
    const count = 12;
    const imports = Array.from(
      { length: count },
      (_, index) => `import e${index} from "express";`,
    ).join(" ");
    const writes = Array.from({ length: count }, (_, index) =>
      writeFor(index),
    ).join(" ");
    const factories = Array.from(
      { length: count },
      (_, index) => `const r${index} = e${index}.Router();`,
    ).join(" ");
    const calls = Array.from(
      { length: count },
      (_, index) => `r${index}.get("/r${index}", h);`,
    ).join(" ");
    const source = `${imports} ${writes} ${factories} ${calls}`;
    const expectedPaths = new Set(
      Array.from({ length: count }, (_, index) => `/r${index}`),
    );
    const importNames = new Set(
      Array.from({ length: count }, (_, index) => `e${index}`),
    );
    const spy = vi.spyOn(effectLog, "semanticBindingMemberWritesMayPrecede");
    try {
      const facts = analyze(source, undefined, "server.mjs");
      const paths = facts.candidates
        .filter(({ mechanism }) => mechanism === "router-call")
        .map(({ path }) => path);
      expect(new Set(paths)).toEqual(expectedPaths);
      expect(paths.length).toBe(count);
      const bindingsPerSite = new Map<unknown, Set<unknown>>();
      for (const [, binding, site] of spy.mock.calls) {
        if (
          !importNames.has(binding.name) ||
          !binding.definitions.some(({ kind }) => kind === "import")
        )
          continue;
        const bucket = bindingsPerSite.get(site) ?? new Set<unknown>();
        bucket.add(binding);
        bindingsPerSite.set(site, bucket);
      }
      const maxBindingsAtOneSite = Math.max(
        0,
        ...[...bindingsPerSite.values()].map((bucket) => bucket.size),
      );
      expect(maxBindingsAtOneSite).toBeLessThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  },
);
