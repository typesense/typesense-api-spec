import Parser from "tree-sitter";
import type { SyntaxNode } from "tree-sitter";
import Cpp from "tree-sitter-cpp";

const parser = new Parser();
parser.setLanguage(Cpp as unknown as Parser.Language);

export function parseCpp(sourceText: string): SyntaxNode {
  return parser.parse(sourceText).rootNode;
}

const parsedFunctions = new Map<string, SyntaxNode>();

/** A function is analyzed once per route and alias combination; parse its text once. */
export function parseCppCached(sourceText: string): SyntaxNode {
  let rootNode = parsedFunctions.get(sourceText);
  if (rootNode === undefined) {
    rootNode = parseCpp(sourceText);
    parsedFunctions.set(sourceText, rootNode);
  }
  return rootNode;
}

export function findFirstNamedNode(rootNode: SyntaxNode, type: string): SyntaxNode | undefined {
  if (rootNode.type === type) {
    return rootNode;
  }

  return rootNode.namedChildren.find((child) => child.type === type) ?? undefined;
}

/** Depth-first walk. A visitor can return false to skip the node's children. */
export function walkNamed(node: SyntaxNode, visit: (node: SyntaxNode) => boolean | void): void {
  if (visit(node) === false) {
    return;
  }
  node.namedChildren.forEach((child) => walkNamed(child, visit));
}

export function childForField(node: SyntaxNode, fieldName: string): SyntaxNode | undefined {
  return node.childForFieldName(fieldName) ?? undefined;
}

/** Each branch of an `#if`, `#ifdef`, `#elif` or `#else`. */
export const preprocessorBranches: ReadonlySet<string> = new Set([
  "preproc_if",
  "preproc_ifdef",
  "preproc_elif",
  "preproc_elifdef",
  "preproc_else",
]);

export const classScopeTypes: ReadonlySet<string> = new Set(["class_specifier", "struct_specifier"]);

/** Whether `node` is inside a function or lambda body, rather than at namespace or class scope. */
export function isInFunction(node: SyntaxNode): boolean {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type === "function_definition" || current.type === "lambda_expression") {
      return true;
    }
  }
  return false;
}

/** `ns::Foo<T>` is written ns::Foo. */
export function writtenTypeName(node: SyntaxNode): string {
  let name = node.text.replace(/\s+/g, "").replace(/^::/, "");
  for (let previous = ""; previous !== name;) {
    previous = name;
    name = name.replace(/<[^<>]*>/g, "");
  }
  return name;
}

/** The namespaces and classes around a definition, outermost first. */
export function enclosingScopeNames(node: SyntaxNode): readonly string[] {
  const names: string[] = [];
  for (let current = node.parent; current !== null; current = current.parent) {
    // `a::v1::Foo` in an inline namespace v1 is also a::Foo, as code usually writes it.
    const name =
      (current.type === "namespace_definition" && !isInlineNamespace(current)) || classScopeTypes.has(current.type) ?
        childForField(current, "name")
      : undefined;
    if (name !== undefined) {
      names.unshift(writtenTypeName(name));
    }
  }
  return names;
}

/** The base classes a class definition names, as written: Base and ns::Other in `struct D : public Base, ns::Other<int>`. */
export function writtenBaseNames(specifier: SyntaxNode): readonly string[] {
  return (specifier.namedChildren.find((child) => child.type === "base_class_clause")?.namedChildren ?? [])
    .filter((base) => ["type_identifier", "qualified_identifier", "template_type"].includes(base.type))
    .map((base) => writtenTypeName(base));
}

/** The type parameters of the template lambdas around `node`: T in `[]<typename T>(T& x) { ... }`. */
export function lambdaTemplateParameters(node: SyntaxNode): readonly string[] {
  const names: string[] = [];
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type === "lambda_expression") {
      names.push(...templateParameterNames(childForField(current, "template_parameters")));
    }
  }
  return names;
}

/**
 * The names a `template <...>` parameter list declares: T in `typename T`, `class T`, `C T` for a
 * concept C, `typename T = int`, `typename... T`, `template <typename> class T` and `int T`.
 */
export function templateParameterNames(parameters: SyntaxNode | undefined): readonly string[] {
  return (parameters?.namedChildren ?? []).flatMap((parameter) => {
    const named =
      parameter.type === "template_template_parameter_declaration" ?
        parameter.namedChildren.find((child) => child.type !== "template_parameter_list")
      : parameter;
    const name =
      childForField(parameter, "declarator") !== undefined ?
        extractDeclaratorName(childForField(parameter, "declarator"))
      : (childForField(parameter, "name") ?? named?.descendantsOfType("type_identifier")[0])?.text;
    return name === undefined ? [] : [name];
  });
}

/**
 * The names `using Op = First;`, `typedef First Op, *OpPtr;` and `namespace ns = typesense;` declare
 * for something else. What such a name stands for depends on where it's written, so a type spelled
 * with one, as the type or a qualifier, states no particular class. `using ns::Op;` declares no new
 * name for anything: Op is still ns::Op.
 */
export function aliasNames(declaration: SyntaxNode): readonly string[] {
  if (declaration.type === "alias_declaration" || declaration.type === "namespace_alias_definition") {
    const name = childForField(declaration, "name")?.text;
    return name === undefined ? [] : [name];
  }
  if (declaration.type !== "type_definition") {
    return [];
  }
  return declaration.childrenForFieldName("declarator").flatMap((declarator) => {
    const name = declaredTypeName(declarator);
    return name === undefined ? [] : [name];
  });
}

/** The name a typedef's declarator declares: Handler in `(Collection::*Handler)(json&)`, not Collection. */
function declaredTypeName(declarator: SyntaxNode): string | undefined {
  if (declarator.type === "type_identifier") {
    return declarator.text;
  }
  const inner = childForField(declarator, "declarator");
  if (inner !== undefined) {
    return declaredTypeName(inner);
  }
  // A parenthesized declarator has no field, and tree-sitter puts a member pointer's class in an error.
  for (const child of declarator.namedChildren) {
    const name = child.type === "ERROR" ? undefined : declaredTypeName(child);
    if (name !== undefined) {
      return name;
    }
  }
  return undefined;
}

/** Whether `inline namespace v1 { ... }` is inline: its names are also the enclosing namespace's. */
export function isInlineNamespace(node: SyntaxNode): boolean {
  return node.type === "namespace_definition" && node.children.some((child) => child.type === "inline");
}

/** The type parameters of every `template <...>` around `node`, as for a method of a class template. */
export function enclosingTemplateParameters(node: SyntaxNode): readonly string[] {
  const names: string[] = [];
  for (let current: SyntaxNode | null = node; current !== null; current = current.parent) {
    if (current.type === "template_declaration") {
      names.push(...templateParameterNames(childForField(current, "parameters")));
    }
  }
  return names;
}

const parameterDeclarationTypes: ReadonlySet<string> = new Set([
  "parameter_declaration",
  "optional_parameter_declaration",
  "variadic_parameter_declaration",
]);

/**
 * The parameters of a function or lambda declarator, or of a catch clause, in order, unnamed
 * ones included.
 */
export function parameterDeclarations(owner: SyntaxNode | undefined): readonly SyntaxNode[] {
  const parameterList = owner === undefined ? undefined : childForField(owner, "parameters");
  return parameterList?.namedChildren.filter((child) => parameterDeclarationTypes.has(child.type)) ?? [];
}

export function extractStringLiteral(value: string): string | undefined {
  const trimmedValue = value.trim();
  if (trimmedValue.startsWith('"') && trimmedValue.endsWith('"')) {
    return trimmedValue.slice(1, trimmedValue.length - 1);
  }
  return undefined;
}

export function extractDeclaratorName(node: SyntaxNode | undefined): string | undefined {
  if (node === undefined) {
    return undefined;
  }

  if (node.type === "identifier" || node.type === "field_identifier") {
    return node.text;
  }

  const nestedDeclarator = childForField(node, "declarator");
  if (nestedDeclarator !== undefined) {
    return extractDeclaratorName(nestedDeclarator);
  }

  for (const child of node.namedChildren) {
    const name = extractDeclaratorName(child);
    if (name !== undefined) {
      return name;
    }
  }

  return undefined;
}
