import { loadConfig } from "./config.js";
import { readTextFile, writeTextFile } from "./fs.js";
import { githubBlobLink } from "./source.js";
import { describeSpecGap, HttpMethodMap, specGapKey } from "./types.js";
import type {
  ApiParameterSpec,
  ApiRouteSpec,
  ApiSpec,
  HttpMethod,
  SourceLocation,
  SpecGap,
  SpecGapAllowance,
  SpecGapLocation,
  SpecGapsCliOptions,
  SpecGapsReport,
} from "./types.js";

/** What openapi.yml declares for one operation, as canonical paths in the extractor's notation. */
export interface DeclaredOperation {
  readonly queryParams: ReadonlySet<string>;
  readonly bodyParams: ReadonlySet<string>;
  /** Body paths whose schema takes any key, such as a map, so every path below them is declared. "" is the body. */
  readonly openBodyPaths: ReadonlySet<string>;
}

/** openapi.yml's operations, keyed by method and path shape. */
export type DeclaredOperations = ReadonlyMap<string, DeclaredOperation>;

type YamlObject = Readonly<Record<string, unknown>>;

interface BodyDeclarations {
  readonly paths: Set<string>;
  readonly openPaths: Set<string>;
}

export async function runSpecGaps(options: SpecGapsCliOptions): Promise<SpecGapsReport> {
  const config = await loadConfig(options.configPath);
  const extracted = JSON.parse(await readTextFile(options.extractedPath ?? config.outputPath)) as ApiSpec;
  const operations = parseOpenApi(await readTextFile(options.specPath));
  const report = findSpecGaps(extracted, operations, config.specGaps.allow);

  if (options.jsonOutputPath !== undefined) {
    await writeTextFile(options.jsonOutputPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (options.markdownOutputPath !== undefined) {
    await writeTextFile(options.markdownOutputPath, renderSpecGapsMarkdown(report, extracted));
  }
  return report;
}

export function parseOpenApi(text: string): DeclaredOperations {
  const root = Bun.YAML.parse(text);
  const paths = lookup(root, "paths");
  if (!isObject(paths)) {
    throw new Error("The OpenAPI document has no paths object.");
  }

  const operations = new Map<string, DeclaredOperation>();
  for (const [path, pathItemNode] of Object.entries(paths)) {
    const pathItem = resolve(root, pathItemNode);
    for (const method of Object.values(HttpMethodMap)) {
      const operation = lookup(pathItem, method.toLowerCase());
      if (isObject(operation)) {
        operations.set(operationKey(method, path), declareOperation(root, operation, lookup(pathItem, "parameters")));
      }
    }
  }
  return operations;
}

export function findSpecGaps(
  extracted: ApiSpec,
  operations: DeclaredOperations,
  allow: readonly SpecGapAllowance[],
): SpecGapsReport {
  const gaps = extracted.routes.flatMap((route) =>
    routeGaps(route, operations.get(operationKey(route.method, route.pathTemplate))),
  );
  const gapIds = new Set(gaps.map(gapId));
  const allowedIds = new Set(allow.map(gapId));
  return {
    unexplained: sortGaps(gaps.filter((gap) => !allowedIds.has(gapId(gap)))),
    stale: sortGaps(allow.filter((entry) => !gapIds.has(gapId(entry)))),
    allowed: sortGaps(allow.filter((entry) => gapIds.has(gapId(entry)))),
  };
}

/** One line per gap and stale entry that fails the check, then the counts. */
export function renderSpecGapsSummary(report: SpecGapsReport): string {
  const lines = [
    ...report.unexplained.map((gap) => `Missing from openapi.yml: ${describeSpecGap(gap)}`),
    ...report.stale.map((entry) => `Stale allowlist entry: ${describeSpecGap(entry)}`),
    `Gaps: ${report.allowed.length} allowed, ${report.unexplained.length} unexplained. Stale allowlist entries: ${report.stale.length}.`,
  ];
  return `${lines.join("\n")}\n`;
}

export function renderSpecGapsMarkdown(report: SpecGapsReport, extracted: ApiSpec): string {
  const lines = [
    "# openapi.yml gaps",
    "",
    `**${report.unexplained.length}** missing from openapi.yml · **${report.stale.length}** stale allowlist entries · **${report.allowed.length}** allowed`,
    "",
  ];
  if (report.unexplained.length > 0) {
    lines.push(
      "## Missing from openapi.yml",
      "",
      "Add each to `openapi.yml`, or allowlist it in `config.json` under `spec_gaps.allow` with a reason.",
      "",
      ...renderTable(
        ["Route", "In", "Parameter", "Source"],
        report.unexplained.map((gap) => [...gapCells(gap), gapSource(gap, extracted)]),
      ),
      "",
    );
  }
  if (report.stale.length > 0) {
    lines.push(
      "## Stale allowlist entries",
      "",
      "These entries match no gap, so delete each from `config.json`.",
      "",
      ...renderTable(
        ["Route", "In", "Parameter", "Reason"],
        report.stale.map((entry) => [...gapCells(entry), entry.reason]),
      ),
      "",
    );
  }
  if (report.allowed.length > 0) {
    lines.push(
      "<details>",
      `<summary>Allowed gaps (${report.allowed.length})</summary>`,
      "",
      ...renderTable(
        ["Route", "In", "Parameter", "Reason"],
        report.allowed.map((entry) => [...gapCells(entry), entry.reason]),
      ),
      "",
      "</details>",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function declareOperation(root: unknown, operation: YamlObject, sharedParameters: unknown): DeclaredOperation {
  const parameters = [...asArray(sharedParameters), ...asArray(operation.parameters)];
  const body: BodyDeclarations = { paths: new Set(), openPaths: new Set() };
  const requestBody = resolve(root, operation.requestBody);
  declareBody(root, lookup(requestBody, "content", "application/json", "schema"), "", new Set(), body);
  return {
    queryParams: new Set(parameters.flatMap((parameter) => declaredQueryParams(root, parameter))),
    bodyParams: body.paths,
    openBodyPaths: body.openPaths,
  };
}

/** Form style, the default, spreads an object's properties into the query string; anything else is one param. */
function declaredQueryParams(root: unknown, node: unknown): readonly string[] {
  const parameter = resolve(root, node);
  if (lookup(parameter, "in") !== "query") {
    return [];
  }
  const properties = propertyNames(root, lookup(parameter, "schema"), new Set());
  if (properties.length > 0) {
    return properties;
  }
  const name = lookup(parameter, "name");
  return typeof name === "string" ? [name] : [];
}

function propertyNames(root: unknown, node: unknown, onPath: ReadonlySet<string>): readonly string[] {
  const resolved = deref(root, node, onPath);
  if (resolved === undefined) {
    return [];
  }
  return [
    ...Object.keys(asObject(lookup(resolved.node, "properties"))),
    ...subschemas(resolved.node).flatMap((subschema) => propertyNames(root, subschema, resolved.onPath)),
  ];
}

/**
 * Adds the canonical paths that the schema at `path` declares, named the way the extractor names
 * them: `a.b` for a property, `a[]` for an array's items. `onPath` holds the refs this branch of
 * the walk went through, so a cycle ends.
 */
function declareBody(
  root: unknown,
  node: unknown,
  path: string,
  onPath: ReadonlySet<string>,
  declared: BodyDeclarations,
): void {
  if (path !== "") {
    declared.paths.add(path);
  }
  const resolved = deref(root, node, onPath);
  if (resolved === undefined || !isObject(resolved.node)) {
    return;
  }
  const schema = resolved.node;
  if (takesAnyKey(schema)) {
    declared.openPaths.add(path);
  }
  subschemas(schema).forEach((subschema) => declareBody(root, subschema, path, resolved.onPath, declared));
  if (schema.items !== undefined) {
    declareBody(root, schema.items, `${path}[]`, resolved.onPath, declared);
  }
  Object.entries(asObject(schema.properties)).forEach(([name, property]) =>
    declareBody(root, property, path === "" ? name : `${path}.${name}`, resolved.onPath, declared),
  );
}

/** A map has keys the schema can't list, so it declares every path below it. */
function takesAnyKey(schema: YamlObject): boolean {
  const goType = schema["x-go-type"];
  return (
    (schema.additionalProperties !== undefined && schema.additionalProperties !== false) ||
    (typeof goType === "string" && goType.startsWith("map["))
  );
}

function subschemas(schema: unknown): readonly unknown[] {
  return ["allOf", "oneOf", "anyOf"].flatMap((keyword) => asArray(lookup(schema, keyword)));
}

/** Follows `node`'s $ref chain. Undefined when the chain reaches a ref already in `onPath`. */
function deref(
  root: unknown,
  node: unknown,
  onPath: ReadonlySet<string>,
): { readonly node: unknown; readonly onPath: ReadonlySet<string> } | undefined {
  let current = node;
  let refs = onPath;
  for (let ref = lookup(current, "$ref"); typeof ref === "string"; ref = lookup(current, "$ref")) {
    if (refs.has(ref)) {
      return undefined;
    }
    refs = new Set([...refs, ref]);
    current = followPointer(root, ref);
  }
  return { node: current, onPath: refs };
}

function resolve(root: unknown, node: unknown): unknown {
  return deref(root, node, new Set())?.node;
}

function followPointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) {
    throw new Error(`Only local $refs, such as #/components/schemas/Name, are supported, not ${ref}.`);
  }
  return ref
    .slice(2)
    .split("/")
    .reduce<unknown>((node, token) => {
      const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!isObject(node) || !Object.hasOwn(node, key)) {
        throw new Error(`Cannot resolve $ref ${ref}.`);
      }
      return node[key];
    }, root);
}

function isObject(value: unknown): value is YamlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): YamlObject {
  return isObject(value) ? value : {};
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function lookup(value: unknown, ...keys: readonly string[]): unknown {
  return keys.reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), value);
}

/** Path params match by position, whether written `:name` or `{name}`. */
function operationKey(method: HttpMethod, path: string): string {
  const shape = path
    .split("/")
    .map((segment) => (/^(:.+|\{.+\})$/.test(segment) ? "{}" : segment))
    .join("/");
  return `${method} ${shape}`;
}

function routeKey(route: ApiRouteSpec): string {
  return `${route.method} ${route.pathTemplate}`;
}

function routeGaps(route: ApiRouteSpec, operation: DeclaredOperation | undefined): readonly SpecGap[] {
  const key = routeKey(route);
  if (operation === undefined) {
    return [{ route: key }];
  }
  const missing = (
    location: SpecGapLocation,
    params: readonly ApiParameterSpec[],
    declares: (path: string) => boolean,
  ): readonly SpecGap[] =>
    params
      .filter((param) => !declares(param.canonicalPath))
      .map((param) => ({ route: key, location, path: param.canonicalPath }));
  return [
    ...missing("query", route.queryParams, (path) => operation.queryParams.has(path)),
    ...missing("body", route.bodyParams, (path) => declaresBodyPath(operation, path)),
  ];
}

function declaresBodyPath(operation: DeclaredOperation, path: string): boolean {
  return (
    operation.bodyParams.has(path) ||
    [...operation.openBodyPaths].some(
      (open) => open === "" || path.startsWith(`${open}.`) || path.startsWith(`${open}[`),
    )
  );
}

function gapId(gap: SpecGap): string {
  return JSON.stringify(specGapKey(gap));
}

function sortGaps<T extends SpecGap>(gaps: readonly T[]): readonly T[] {
  return [...gaps].sort((left, right) => {
    const [leftRoute, leftLocation, leftPath] = specGapKey(left);
    const [rightRoute, rightLocation, rightPath] = specGapKey(right);
    return (
      leftRoute.localeCompare(rightRoute) ||
      leftLocation.localeCompare(rightLocation) ||
      leftPath.localeCompare(rightPath)
    );
  });
}

function gapCells(gap: SpecGap): readonly string[] {
  return "location" in gap ? [`\`${gap.route}\``, gap.location, `\`${gap.path}\``] : [`\`${gap.route}\``, "—", "—"];
}

/** The route's source for a route gap, else the param's first source that is in Typesense. */
function gapSource(gap: SpecGap, extracted: ApiSpec): string {
  const route = extracted.routes.find((candidate) => routeKey(candidate) === gap.route);
  if (!("location" in gap)) {
    return renderSource(route?.source, extracted) ?? "—";
  }
  const params = gap.location === "query" ? route?.queryParams : route?.bodyParams;
  const sources = params?.find((param) => param.canonicalPath === gap.path)?.sources ?? [];
  return sources.map((source) => renderSource(source, extracted)).find((rendered) => rendered !== undefined) ?? "—";
}

function renderSource(source: SourceLocation | undefined, extracted: ApiSpec): string | undefined {
  if (source === undefined) {
    return undefined;
  }
  const link = githubBlobLink(source.filePath, source.line, extracted.sourceBranch, extracted.sourceCommit);
  return link === undefined ? undefined : `[\`${link.filePath}:${String(source.line)}\`](${link.url})`;
}

/** Pipes split a table cell even inside a code span, unless escaped. */
function renderTable(header: readonly string[], rows: readonly (readonly string[])[]): readonly string[] {
  const renderRow = (cells: readonly string[]): string =>
    `| ${cells.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`;
  return [renderRow(header), renderRow(header.map(() => "---")), ...rows.map(renderRow)];
}
