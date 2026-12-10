import type { SyntaxNode } from "tree-sitter";
import {
  childForField,
  classScopeTypes,
  enclosingScopeNames,
  enclosingTemplateParameters,
  extractDeclaratorName,
  isInFunction,
  parameterDeclarations,
  parseCpp,
  aliasNames as aliasNamesOf,
  isInlineNamespace,
  writtenBaseNames,
  writtenTypeName,
} from "./cpp-ast.js";
import { readTextFile } from "./fs.js";
import { normalizeNewlines, removeUnbalancedConditionals } from "./text.js";
import { listSourceFiles, resolveRawGithubUrl, resolveSourcePath } from "./source.js";
import type { ClassBases, FunctionDefinition, FunctionParameter, SourceIndex } from "./types.js";

// When two definitions share a short name, the first one indexed wins, so the
// files that handle requests come first. Qualified lookups are not affected.
const PRIORITY_SOURCE_FILES: readonly string[] = [
  "src/core_api.cpp",
  "src/core_api_utils.cpp",
  "src/auth_manager.cpp",
  "src/collection.cpp",
  "src/collection_manager.cpp",
  "src/curation_index_manager.cpp",
  "src/field.cpp",
  "src/synonym_index_manager.cpp",
  "src/tsconfig.cpp",
];

export async function indexSource(
  rootDir: string,
  includeHelpers: readonly string[],
  sourceBranch: string,
): Promise<SourceIndex> {
  const available = await listSourceFiles(sourceBranch, rootDir, [".cpp"]);
  const sourceDir = resolveSourcePath(rootDir, "src");
  const priority = PRIORITY_SOURCE_FILES.map((filePath) => resolveSourcePath(rootDir, filePath));
  const orderedFiles = [
    ...priority.filter((filePath) => available.includes(filePath)),
    ...available.filter((filePath) => isIndexableSource(filePath, sourceDir) && !priority.includes(filePath)),
    ...includeHelpers.map((filePath) => resolveSourcePath(rootDir, filePath)),
  ];
  const sourceFiles = [...new Set(orderedFiles)].map((filePath) => resolveRawGithubUrl(sourceBranch, filePath));

  const parsedFiles = await Promise.all(
    sourceFiles.map(async (filePath) => {
      const sourceText = removeUnbalancedConditionals(normalizeNewlines(await readTextFile(filePath)));
      const rootNode = parseCpp(sourceText);
      return { definitions: extractFunctionDefinitions(filePath, sourceText, rootNode), rootNode };
    }),
  );
  const allDefinitions = parsedFiles.flatMap((file) => file.definitions);

  const functions = new Map<string, FunctionDefinition>();
  const register = (key: string, definition: FunctionDefinition): void => {
    if (!functions.has(key)) {
      functions.set(key, definition);
    }
  };
  const inlineNamespaces = new Set(
    parsedFiles.flatMap((file) =>
      file.rootNode
        .descendantsOfType("namespace_definition")
        .filter((namespace) => isInlineNamespace(namespace))
        .flatMap((namespace) => childForField(namespace, "name")?.text ?? []),
    ),
  );
  allDefinitions.forEach((definition) => {
    const maxArity = definition.parameters.length;
    const minArity = definition.parameters.filter((parameter) => !parameter.hasDefault).length;
    // `A::B::f` can also be called as `B::f` or `f`, and `a::v1::Foo::f` in an inline namespace v1 as
    // `a::Foo::f`.
    const written = definition.qualifiedName.split("::");
    const withoutInline = written.filter((part, index) => index === written.length - 1 || !inlineNamespaces.has(part));
    [written, withoutInline].forEach((nameParts) => {
      nameParts.forEach((_part, index) => {
        const name = nameParts.slice(index).join("::");
        register(name, definition);
        for (let arity = minArity; arity <= maxArity; arity += 1) {
          register(serializeOverloadKey(name, arity), definition);
        }
      });
    });
  });

  // Every name an alias outside a function declares. A type spelled with one states no particular
  // class. One a function declares counts only in that function.
  const aliasNames = new Set(
    parsedFiles.flatMap((file) =>
      file.rootNode
        .descendantsOfType(["alias_declaration", "type_definition", "namespace_alias_definition"])
        .filter((declaration) => !isInFunction(declaration))
        .flatMap((declaration) => aliasNamesOf(declaration)),
    ),
  );

  // A class defined twice with different bases has unknown bases, since which one a call means isn't known.
  const classBases = new Map<string, ClassBases>();
  parsedFiles.forEach((file) => {
    collectClassBases(file.rootNode, aliasNames).forEach(([className, bases]) => {
      const known = classBases.get(className);
      classBases.set(className, known === undefined || String(known) === String(bases) ? bases : "unknown");
    });
  });

  return { functions, classBases, typeAliasNames: aliasNames };
}

/**
 * `struct Derived : public Base, private Other {...}` gives Derived's bases, Base and Other, and a
 * class with none gives none. Derived is named with the namespaces and classes it's defined in:
 * `namespace a { struct Derived ... }` is a::Derived. A class defined in a function is that
 * function's own, so it's left out. A base named through an alias or a template parameter could be
 * any class, so the bases are unknown.
 */
function collectClassBases(
  rootNode: SyntaxNode,
  aliasNames: ReadonlySet<string>,
): readonly (readonly [string, ClassBases])[] {
  return rootNode.descendantsOfType(["class_specifier", "struct_specifier"]).flatMap((specifier) => {
    const name = childForField(specifier, "name");
    if (name === undefined || childForField(specifier, "body") === undefined || isInFunction(specifier)) {
      return [];
    }
    // A base keeps the namespace it's written with: `public b::Base`.
    const bases = knownBases(writtenBaseNames(specifier), enclosingTemplateParameters(specifier), aliasNames);
    return [[[...enclosingScopeNames(specifier), writtenTypeName(name)].join("::"), bases] as const];
  });
}

/**
 * The bases as written, or unknown when one is a template parameter or an alias. A base qualified
 * through an alias, `ts::Base`, is named by its own name, since which namespace that is isn't known.
 */
export function knownBases(
  bases: readonly string[],
  templateParameters: readonly string[],
  aliasNames: ReadonlySet<string>,
  localAliasNames: ReadonlySet<string> = new Set(),
): ClassBases {
  const unknown = bases.some(
    (base) =>
      templateParameters.includes(base.split("::")[0] ?? base) || isAliasName(base, aliasNames, localAliasNames),
  );
  return unknown ? "unknown" : bases.map((base) => withoutAliasQualifier(base, aliasNames, localAliasNames));
}

/**
 * Whether the name a type is spelled with, the last part of `Op`, `ns::Op` or `::Op`, is one an alias
 * declares. Only an unqualified name is looked up where it's written, so only it can be an alias
 * declared in a function.
 */
export function isAliasName(
  written: string,
  aliasNames: ReadonlySet<string>,
  localAliasNames: ReadonlySet<string> = new Set(),
): boolean {
  const parts = written.split("::");
  return isAliasPart(parts, parts.length - 1, aliasNames, localAliasNames);
}

/**
 * `ts::Foo` with `namespace ts = typesense;`, or `O::Inner` with `typedef Outer O;`, is named Foo or
 * Inner: a qualifier that goes through an alias says which namespace or class it is only where it's
 * written. Other names are as written.
 */
export function withoutAliasQualifier(
  written: string,
  aliasNames: ReadonlySet<string>,
  localAliasNames: ReadonlySet<string> = new Set(),
): string {
  const parts = written.split("::");
  const throughAlias = parts
    .slice(0, -1)
    .some((_part, index) => isAliasPart(parts, index, aliasNames, localAliasNames));
  return throughAlias ? (parts.at(-1) ?? written) : written;
}

/** Only the first name of `a::b` is looked up where it's written, so only it can be an alias the function declares. */
function isAliasPart(
  parts: readonly string[],
  index: number,
  aliasNames: ReadonlySet<string>,
  localAliasNames: ReadonlySet<string>,
): boolean {
  const part = parts[index] ?? "";
  return aliasNames.has(part) || (index === 0 && localAliasNames.has(part));
}

function isIndexableSource(filePath: string, sourceDir: string): boolean {
  return filePath.startsWith(`${sourceDir}/`) && !filePath.startsWith(`${sourceDir}/main/`);
}

function serializeOverloadKey(name: string, arity: number): string {
  return `${name}#${arity}`;
}

function extractFunctionDefinitions(
  filePath: string,
  sourceText: string,
  rootNode: SyntaxNode,
): readonly FunctionDefinition[] {
  return collectFunctionNodes(rootNode).flatMap((functionNode) => {
    const definition = materializeFunctionDefinition(filePath, sourceText, functionNode);
    return definition !== undefined ? [definition] : [];
  });
}

function collectFunctionNodes(node: SyntaxNode): readonly SyntaxNode[] {
  // C++ functions don't nest, but after a parse error tree-sitter can stretch a
  // function to the end of the file, making the ones after it look nested.
  if (node.type === "function_definition" && !node.hasError) {
    return [node];
  }
  const nested = node.namedChildren.flatMap(collectFunctionNodes);
  return node.type === "function_definition" ? [node, ...nested] : nested;
}

function materializeFunctionDefinition(
  filePath: string,
  sourceText: string,
  functionNode: SyntaxNode,
): FunctionDefinition | undefined {
  const declaratorNode = childForField(functionNode, "declarator");
  const bodyNode = childForField(functionNode, "body");
  if (declaratorNode === undefined || bodyNode === undefined || bodyNode.type !== "compound_statement") {
    return undefined;
  }

  const nameNode = childForField(declaratorNode, "declarator");
  const terminalNameNode = nameNode?.type === "qualified_identifier" ? childForField(nameNode, "name") : nameNode;
  if (terminalNameNode?.type === "destructor_name" || terminalNameNode?.type === "operator_name") {
    return undefined;
  }
  const functionName = extractDeclaratorName(nameNode);
  if (functionName === undefined) {
    return undefined;
  }

  return {
    name: functionName,
    qualifiedName: qualifiedFunctionName(nameNode, functionName),
    filePath,
    declaration: sourceText.slice(functionNode.startIndex, bodyNode.startIndex).trim(),
    body: sourceText.slice(bodyNode.startIndex + 1, bodyNode.endIndex - 1),
    fullText: sourceText.slice(functionNode.startIndex, functionNode.endIndex),
    source: {
      filePath,
      line: functionNode.startPosition.row + 1,
      column: functionNode.startPosition.column + 1,
    },
    parameters: parseParametersFromDeclarator(declaratorNode),
    templateParameters: enclosingTemplateParameters(functionNode),
  };
}

function qualifiedFunctionName(nameNode: SyntaxNode | undefined, functionName: string): string {
  if (nameNode?.type !== "qualified_identifier") {
    // A method defined inside its class body is still `Class::method`.
    const classNames: string[] = [];
    for (let node = nameNode?.parent; node; node = node.parent) {
      const className = classScopeTypes.has(node.type) ? childForField(node, "name") : undefined;
      if (className !== undefined) {
        // `template <> struct Foo<int> { void bar(); }` defines Foo::bar.
        classNames.unshift(writtenTypeName(className));
      }
    }
    return [...classNames, functionName].join("::");
  }
  // Drop template arguments and whitespace: `Foo<std::vector<T>> :: bar` is `Foo::bar`.
  return writtenTypeName(nameNode);
}

function parseParametersFromDeclarator(declaratorNode: SyntaxNode): readonly FunctionParameter[] {
  // Keep unnamed and defaulted parameters so parameters[i] lines up with the
  // i-th call argument.
  return parameterDeclarations(declaratorNode).map((parameterNode) => {
    const nestedDeclarator = childForField(parameterNode, "declarator");
    const defaultValue = childForField(parameterNode, "default_value");
    const typeEnd = nestedDeclarator?.startIndex ?? defaultValue?.startIndex ?? parameterNode.endIndex;
    const typeText = parameterNode.text
      .slice(0, typeEnd - parameterNode.startIndex)
      .replace(/=\s*$/, "")
      .trim();
    return {
      name: extractDeclaratorName(nestedDeclarator) ?? "",
      typeText,
      hasDefault: defaultValue !== undefined,
    };
  });
}
