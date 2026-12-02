import { describe, expect, test } from "bun:test";
import { findSpecGaps, parseOpenApi, renderSpecGapsMarkdown } from "../src/spec-gaps.js";
import type { ApiParameterSpec, ApiSpec, HttpMethod, SpecGapAllowance } from "../src/types.js";

interface RouteInput {
  readonly method?: HttpMethod;
  readonly path: string;
  readonly query?: readonly string[];
  readonly body?: readonly string[];
}

const RAW = "https://raw.githubusercontent.com/typesense/typesense/v31/src";
const BLOB = "https://github.com/typesense/typesense/blob/abc1234";

/** Names a param by its last segment, as the extractor does, so only canonicalPath has the full path. */
const toParams = (location: "query" | "body", canonicalPaths: readonly string[] = []): ApiParameterSpec[] =>
  canonicalPaths.map((canonicalPath) => ({
    name: canonicalPath.split(".").at(-1) ?? canonicalPath,
    canonicalPath,
    location,
    valueType: "string",
    sources: [{ filePath: `${RAW}/${location}.cpp`, line: 7, column: 1 }],
  }));

const extraction = (routes: readonly RouteInput[]): ApiSpec => ({
  rootDir: "",
  routeFile: "src/main/typesense_server.cpp",
  sourceBranch: "v31",
  sourceCommit: "abc1234",
  routes: routes.map((route) => ({
    method: route.method ?? "GET",
    pathTemplate: route.path,
    urlTemplate: undefined,
    handler: "handler",
    pathParams: [],
    queryParams: toParams("query", route.query),
    bodyParams: toParams("body", route.body),
    source: { filePath: `${RAW}/server.cpp`, line: 3, column: 1 },
    diagnostics: [],
  })),
  diagnostics: [],
});

const findGaps = (spec: object, routes: readonly RouteInput[], allow: readonly SpecGapAllowance[] = []) =>
  findSpecGaps(extraction(routes), parseOpenApi(JSON.stringify(spec)), allow);

/** A spec with one operation, `GET /a` unless the operation says otherwise. */
const specWith = (operation: object, components: object = {}, path = "/a", method = "get") => ({
  openapi: "3.0.3",
  paths: { [path]: { [method]: { responses: {}, ...operation } } },
  components,
});

const jsonBody = (schema: object) => ({ requestBody: { content: { "application/json": { schema } } } });

describe("findSpecGaps", () => {
  test("a route missing from the spec is one gap, and its params are not reported on their own", () => {
    const report = findGaps(specWith({}), [{ method: "POST", path: "/b", query: ["q"], body: ["x.y"] }]);
    expect(report.unexplained).toEqual([{ route: "POST /b" }]);
  });

  test("matches :name and {name} path params by position, and the method too", () => {
    const spec = specWith({}, {}, "/collections/{collectionName}/documents/{documentId}");
    const report = findGaps(spec, [
      { path: "/collections/:collection/documents/:id" },
      { method: "DELETE", path: "/collections/:collection/documents/:id" },
      { path: "/collections/:collection/documents" },
    ]);
    expect(report.unexplained).toEqual([
      { route: "DELETE /collections/:collection/documents/:id" },
      { route: "GET /collections/:collection/documents" },
    ]);
  });

  test("declares query params directly, through $ref, and as the properties of an object param", () => {
    const spec = {
      paths: {
        "/a": {
          parameters: [{ name: "shared", in: "query", schema: { type: "string" } }],
          get: {
            parameters: [
              { name: "direct", in: "query", schema: { type: "integer" } },
              { $ref: "#/components/parameters/Referenced" },
              { name: "inline", in: "query", schema: { type: "object", properties: { limit: { type: "integer" } } } },
              { name: "composed", in: "query", schema: { $ref: "#/components/schemas/Composed" } },
              { name: "header", in: "header", schema: { type: "string" } },
            ],
          },
        },
      },
      components: {
        parameters: { Referenced: { name: "referenced", in: "query", schema: { type: "string" } } },
        schemas: {
          Composed: { allOf: [{ $ref: "#/components/schemas/Base" }, { properties: { offset: { type: "integer" } } }] },
          Base: { type: "object", properties: { page: { type: "integer" } } },
        },
      },
    };
    const report = findGaps(spec, [
      {
        path: "/a",
        query: ["shared", "direct", "referenced", "limit", "offset", "page", "inline", "composed", "header", "other"],
      },
    ]);
    expect(report.unexplained).toEqual([
      { route: "GET /a", location: "query", path: "composed" },
      { route: "GET /a", location: "query", path: "header" },
      { route: "GET /a", location: "query", path: "inline" },
      { route: "GET /a", location: "query", path: "other" },
    ]);
  });

  test("declares nested, composed and array body params", () => {
    const spec = specWith(jsonBody({ $ref: "#/components/schemas/Body" }), {
      schemas: {
        Body: {
          allOf: [
            { $ref: "#/components/schemas/Base" },
            {
              type: "object",
              properties: {
                nested: { type: "object", properties: { inner: { type: "string" } } },
                fields: { type: "array", items: { $ref: "#/components/schemas/Field" } },
                synonyms: { type: "array", items: { type: "string" } },
              },
            },
          ],
        },
        Base: { type: "object", properties: { name: { type: "string" } } },
        Field: {
          oneOf: [{ properties: { type: { type: "string" } } }, { properties: { facet: { type: "boolean" } } }],
        },
      },
    });
    const declared = ["name", "nested", "nested.inner", "fields", "fields[].type", "fields[].facet"];
    const report = findGaps(spec, [
      { path: "/a", body: [...declared, "synonyms", "synonyms[]", "nested.other", "fields[].other", "inner"] },
    ]);
    expect(report.unexplained).toEqual([
      { route: "GET /a", location: "body", path: "fields[].other" },
      { route: "GET /a", location: "body", path: "inner" },
      { route: "GET /a", location: "body", path: "nested.other" },
    ]);
  });

  test("declares the properties of a top-level array's elements under []", () => {
    const spec = specWith(jsonBody({ type: "array", items: { properties: { name: { type: "string" } } } }));
    const report = findGaps(spec, [{ path: "/a", body: ["[].name", "[].other", "name"] }]);
    expect(report.unexplained).toEqual([
      { route: "GET /a", location: "body", path: "[].other" },
      { route: "GET /a", location: "body", path: "name" },
    ]);
  });

  test("additionalProperties and a map x-go-type declare every key below them", () => {
    const spec = specWith(
      jsonBody({
        properties: {
          metadata: { type: "object", additionalProperties: true },
          labels: { type: "object", "x-go-type": "map[string]string" },
          strict: { type: "object", additionalProperties: false, properties: { known: { type: "string" } } },
        },
      }),
    );
    const report = findGaps(spec, [
      { path: "/a", body: ["metadata.any.depth", "labels.key", "strict.known", "strict.unknown", "other"] },
    ]);
    expect(report.unexplained).toEqual([
      { route: "GET /a", location: "body", path: "other" },
      { route: "GET /a", location: "body", path: "strict.unknown" },
    ]);
  });

  test("a body schema with additionalProperties at its root declares every key", () => {
    const spec = specWith(jsonBody({ type: "object", additionalProperties: { type: "string" } }));
    expect(findGaps(spec, [{ path: "/a", body: ["anything", "deep.key"] }]).unexplained).toEqual([]);
  });

  test("an operation without a JSON body declares no body params", () => {
    const spec = specWith({
      requestBody: { content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
    });
    expect(findGaps(spec, [{ path: "/a", body: ["action"] }]).unexplained).toEqual([
      { route: "GET /a", location: "body", path: "action" },
    ]);
  });

  test("a $ref cycle ends the walk", () => {
    const spec = specWith(jsonBody({ $ref: "#/components/schemas/Node" }), {
      schemas: {
        Node: { properties: { name: { type: "string" }, child: { $ref: "#/components/schemas/Node" } } },
      },
    });
    expect(findGaps(spec, [{ path: "/a", body: ["name", "child", "other"] }]).unexplained).toEqual([
      { route: "GET /a", location: "body", path: "other" },
    ]);
  });

  test("rejects a $ref outside the document", () => {
    const spec = specWith(jsonBody({ $ref: "schemas.yml#/Body" }));
    expect(() => findGaps(spec, [])).toThrow("schemas.yml#/Body");
  });

  test("an allowlist entry matches a param by its canonicalPath, and a route entry matches a route gap", () => {
    const byPath: SpecGapAllowance = {
      route: "GET /a",
      location: "body",
      path: "fields[].embed.mapping",
      reason: "internal",
    };
    const byName: SpecGapAllowance = { route: "GET /a", location: "body", path: "mapping", reason: "internal" };
    const byRoute: SpecGapAllowance = { route: "GET /b", reason: "undocumented" };
    const report = findGaps(
      specWith({}),
      [
        { path: "/a", body: ["fields[].embed.mapping"] },
        { path: "/b", query: ["q"] },
      ],
      [byPath, byName, byRoute],
    );
    expect(report).toEqual({ unexplained: [], stale: [byName], allowed: [byPath, byRoute] });
  });

  test("reports an entry for a route the spec has, or for a param of a route it lacks, as stale", () => {
    const routeInSpec: SpecGapAllowance = { route: "GET /a", reason: "was missing" };
    const declaredParam: SpecGapAllowance = {
      route: "GET /a",
      location: "query",
      path: "limit",
      reason: "was missing",
    };
    const paramOfMissingRoute: SpecGapAllowance = { route: "GET /b", location: "query", path: "q", reason: "hidden" };
    const report = findGaps(
      specWith({ parameters: [{ name: "limit", in: "query" }] }),
      [
        { path: "/a", query: ["limit"] },
        { path: "/b", query: ["q"] },
      ],
      [routeInSpec, declaredParam, paramOfMissingRoute],
    );
    expect(report).toEqual({
      unexplained: [{ route: "GET /b" }],
      stale: [routeInSpec, declaredParam, paramOfMissingRoute],
      allowed: [],
    });
  });

  test("sorts every list by route, then location, then path, whatever the input order", () => {
    const routes: readonly RouteInput[] = [
      { path: "/a", query: ["z", "b"], body: ["y", "a"] },
      { method: "POST", path: "/c" },
      { method: "DELETE", path: "/d" },
    ];
    const allow: readonly SpecGapAllowance[] = [
      { route: "POST /c", reason: "r" },
      { route: "GET /a", location: "query", path: "z", reason: "r" },
      { route: "DELETE /d", reason: "r" },
      { route: "GET /x", reason: "r" },
      { route: "GET /a", location: "query", path: "gone", reason: "r" },
    ];
    const report = findGaps(specWith({}), routes, allow);
    expect(report).toEqual({
      unexplained: [
        { route: "GET /a", location: "body", path: "a" },
        { route: "GET /a", location: "body", path: "y" },
        { route: "GET /a", location: "query", path: "b" },
      ],
      stale: [
        { route: "GET /a", location: "query", path: "gone", reason: "r" },
        { route: "GET /x", reason: "r" },
      ],
      allowed: [
        { route: "DELETE /d", reason: "r" },
        { route: "GET /a", location: "query", path: "z", reason: "r" },
        { route: "POST /c", reason: "r" },
      ],
    });

    const shuffled = [...routes].reverse().map((route) => ({
      ...route,
      query: [...(route.query ?? [])].reverse(),
      body: [...(route.body ?? [])].reverse(),
    }));
    expect(findGaps(specWith({}), shuffled, [...allow].reverse())).toEqual(report);
  });
});

describe("renderSpecGapsMarkdown", () => {
  test("names each unexplained gap with its source, and each stale entry with its reason", () => {
    const extracted = extraction([
      { path: "/a", body: ["x.y"] },
      { method: "POST", path: "/b" },
    ]);
    const report = findSpecGaps(extracted, parseOpenApi(JSON.stringify(specWith({}))), [
      { route: "GET /gone", reason: "a | b" },
    ]);
    const markdown = renderSpecGapsMarkdown(report, extracted);

    expect(markdown).toContain(`| \`GET /a\` | body | \`x.y\` | [\`src/body.cpp:7\`](${BLOB}/src/body.cpp#L7) |`);
    expect(markdown).toContain(`| \`POST /b\` | — | — | [\`src/server.cpp:3\`](${BLOB}/src/server.cpp#L3) |`);
    expect(markdown).toContain("## Stale allowlist entries");
    expect(markdown).toContain("| `GET /gone` | — | — | a \\| b |");
    expect(markdown).not.toContain("Allowed gaps");
  });
});
