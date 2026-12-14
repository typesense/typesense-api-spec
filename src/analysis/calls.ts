import type { SyntaxNode } from "tree-sitter";
import { childForField } from "../cpp-ast.js";
import type { ClassBases, FunctionDefinition, FunctionParameter } from "../types.js";
import { resolveStringTokenNode } from "./resolution.js";
import { parseCallExpressionNode, unwrapExpressionNode } from "./syntax.js";
import type { ParsedCall } from "./syntax.js";

/** What resolving a call needs to know about the function that makes it. */
export interface CallScope {
  readonly functions: ReadonlyMap<string, FunctionDefinition>;
  /** The base classes of each class the indexed source defines, under its name with its namespaces. */
  readonly classBases: ReadonlyMap<string, ClassBases>;
  /**
   * The base classes of a class the calling function defines in its body, which the index leaves
   * out, when a name written at `at` refers to it; `at` is where its own bases are written.
   */
  readonly localClassBases: (
    className: string,
    at: SyntaxNode,
  ) => { readonly bases: ClassBases; readonly at: SyntaxNode } | undefined;
  /**
   * Whether a type name as written, `Op`, `ns::Op` or `::Op`, can be one a `using Op = ...;`,
   * `typedef ... Op;` or `using ns::Op;` declares.
   */
  readonly isTypeAlias: (written: string) => boolean;
  /** `ts::Foo` as Foo when its qualifier goes through an alias, whose namespace isn't known; other names as written. */
  readonly withoutAliasQualifier: (written: string) => string;
  /** The qualified name of the function that makes the call. */
  readonly callerName: string;
  /** Whether `name`, written at `at`, is a template's type parameter there, which names no particular class. */
  readonly isTemplateParameter: (name: string, at: SyntaxNode) => boolean;
  /** The type node a variable visible at the call was declared with, such as `Foo` in `const Foo&`. */
  readonly declaredType: (name: string) => SyntaxNode | undefined;
  /** Whether an expression resolves to a value already being tracked, such as the request body. */
  readonly isTracked: (node: SyntaxNode) => boolean;
}

export function findCallDefinition(callInfo: ParsedCall, scope: CallScope): FunctionDefinition | undefined {
  // A method on a value we already track (json, params map), or on a local
  // declared as a std or nlohmann type, is a library call, even if the codebase
  // has an unrelated function with the same name.
  if (
    callInfo.baseNode !== undefined &&
    (scope.isTracked(callInfo.baseNode) || isLibraryType(scope.declaredType(callInfo.baseNode.text)))
  ) {
    return undefined;
  }

  const { functions } = scope;
  const arity = callInfo.arguments.length;
  const calleeName = (callInfo.methodName ?? callInfo.calleeName)
    .replace(/<.*>/s, "")
    .replace(/\s+/g, "")
    .replace(/^::/, "");
  const stated = callInfo.baseNode === undefined ? undefined : resolveReceiverClass(callInfo.baseNode, scope);
  const method =
    stated?.declared === true && callInfo.baseNode !== undefined ?
      lookupMethod(stated.className, calleeName, arity, scope, callInfo.baseNode)
    : "unknown";
  // A class with a base that could be any class falls back by name, like one the code doesn't state.
  const receiver =
    stated?.declared === true && method === "unknown" && callInfo.baseNode !== undefined ?
      guessedReceiverClass(callInfo.baseNode, scope)
    : stated;
  const resolved =
    calleeName.includes("::") ? lookupFunction(calleeName, arity, functions)
    : receiver?.declared === true && method !== "unknown" ? method
    : ((receiver === undefined ? undefined : (
        lookupFunction(`${receiver.className}::${calleeName}`, arity, functions)
      )) ??
      lookupInCurrentClass(calleeName, arity, callInfo, functions, scope.callerName) ??
      lookupFunction(calleeName, arity, functions));
  return resolved?.qualifiedName === scope.callerName ? undefined : resolved;
}

const classNameIndexes = new WeakMap<ReadonlyMap<string, FunctionDefinition>, ReadonlyMap<string, string>>();

function normalizeClassName(name: string): string {
  return name.replaceAll("_", "").toLowerCase();
}

function classNameIndex(functions: ReadonlyMap<string, FunctionDefinition>): ReadonlyMap<string, string> {
  let index = classNameIndexes.get(functions);
  if (index === undefined) {
    const classNames = new Map<string, string>();
    for (const definition of functions.values()) {
      const scopeEnd = definition.qualifiedName.lastIndexOf("::");
      const className = scopeEnd < 0 ? "" : definition.qualifiedName.slice(0, scopeEnd).split("::").at(-1);
      if (className !== undefined && className.length > 0) {
        classNames.set(normalizeClassName(className), className);
      }
    }
    index = classNames;
    classNameIndexes.set(functions, index);
  }
  return index;
}

/**
 * The class of a method call's receiver. The code states it for `Foo::get_instance().bar()`, for
 * `bar()` on a variable declared as `Foo& manager`, and for `op.get().bar()` on one declared as
 * `Option<Foo> op`: then `declared` is true, even when Foo has no indexed methods, as with
 * `api_key_t`, whose `to_json` is inline in a header. A receiver with no declared class, such as a
 * class member or an `auto` variable, falls back to its name: `doc_analytics.bar()` is DocAnalytics.
 */
function resolveReceiverClass(
  baseNode: SyntaxNode,
  scope: CallScope,
): { readonly className: string; readonly declared: boolean } | undefined {
  // A stated class is the one spelled out; only a name guess is matched loosely.
  const declared = (className: string | undefined) =>
    className === undefined ? undefined : { className, declared: true };
  const receiver = unwrapExpressionNode(baseNode);
  if (receiver.type === "call_expression") {
    const call = parseCallExpressionNode(receiver);
    if (call === undefined) {
      return undefined;
    }
    if (!call.calleeName.endsWith("::get_instance")) {
      return declared(typeClassName(optionValueType(call, scope), scope));
    }
    const className = withoutTemplateArguments(call.calleeName.slice(0, -"::get_instance".length)).replace(/^::/, "");
    // `T::get_instance()` for a template's T states no particular class.
    return scope.isTemplateParameter(className.split("::")[0] ?? className, receiver) ? undefined : (
        declared(scope.withoutAliasQualifier(className))
      );
  }
  if (receiver.type !== "identifier") {
    return undefined;
  }
  return declared(typeClassName(scope.declaredType(receiver.text), scope)) ?? guessedReceiverClass(receiver, scope);
}

/** A receiver's class guessed from its name: `doc_analytics.bar()` is DocAnalytics. */
function guessedReceiverClass(
  baseNode: SyntaxNode,
  scope: CallScope,
): { readonly className: string; readonly declared: boolean } | undefined {
  const receiver = unwrapExpressionNode(baseNode);
  const named =
    receiver.type === "identifier" ? classNameIndex(scope.functions).get(normalizeClassName(receiver.text)) : undefined;
  return named === undefined ? undefined : { className: named, declared: false };
}

/** The T in `Option<T>` when `op.get()` is called on a variable declared with that type. */
function optionValueType(call: ParsedCall, scope: CallScope): SyntaxNode | undefined {
  const variable = call.baseNode === undefined ? undefined : unwrapExpressionNode(call.baseNode);
  if (call.methodName !== "get" || call.arguments.length > 0 || variable?.type !== "identifier") {
    return undefined;
  }
  const type = unqualified(scope.declaredType(variable.text));
  return type?.type === "template_type" && childForField(type, "name")?.text === "Option" ?
      templateArgumentType(type)
    : undefined;
}

/**
 * The class a declared type names, with the namespace it's written with: `Foo` in `const Foo&` or
 * `Foo const&`, `ns::Foo` in `ns::Foo*`, and `Foo` in `struct Foo` and `std::shared_ptr<Foo>`.
 * `auto` and `int` name none.
 */
function typeClassName(
  declaredType: SyntaxNode | undefined,
  scope: CallScope,
  isQualified = false,
): string | undefined {
  const type = declaredType;
  // A template's type parameter states no particular class, like `auto`, and neither does a type that
  // depends on one, like `T::value_type`, or a type alias, which stands for what it's declared as where
  // it's written.
  if (!isQualified && type !== undefined && (isTemplateParameterType(type, scope) || isAliasType(type, scope))) {
    return undefined;
  }
  if (type?.type === "qualified_identifier") {
    const name = childForField(type, "name");
    const named = typeClassName(name, scope, true);
    const namespace = childForField(type, "scope")?.text;
    return isSmartPointer(name) || named === undefined || namespace === undefined ?
        named
      : scope.withoutAliasQualifier(`${withoutTemplateArguments(namespace)}::${named}`);
  }
  if (type?.type === "struct_specifier" || type?.type === "class_specifier") {
    return typeClassName(childForField(type, "name"), scope, true);
  }
  if (type?.type === "template_type") {
    const template = childForField(type, "name")?.text;
    if (isSmartPointer(type)) {
      return typeClassName(templateArgumentType(type), scope);
    }
    return template;
  }
  return type?.type === "type_identifier" ? type.text : undefined;
}

/** Whether a type is a template's type parameter, `T`, or depends on one, `T::value_type`. */
function isTemplateParameterType(type: SyntaxNode, scope: CallScope): boolean {
  if (!["type_identifier", "qualified_identifier", "template_type"].includes(type.type)) {
    return false;
  }
  const leading = writtenName(type).split("::")[0];
  return leading !== undefined && scope.isTemplateParameter(leading, type);
}

/** Whether a type is spelled with a name some type alias declares: `Op`, `ns::Op` or `Vec<int>`. */
function isAliasType(type: SyntaxNode, scope: CallScope): boolean {
  if (!["type_identifier", "qualified_identifier", "template_type"].includes(type.type)) {
    return false;
  }
  return scope.isTypeAlias(withoutTemplateArguments(type.text.replace(/\s+/g, "")));
}

/** `::ns::Foo<int>` is written ns::Foo. */
function writtenName(type: SyntaxNode): string {
  return withoutTemplateArguments(type.text.replace(/\s+/g, "")).replace(/^::/, "");
}

/** `Foo<Bar<int>>` is Foo. */
function withoutTemplateArguments(name: string): string {
  let stripped = name;
  for (let previous = ""; previous !== stripped;) {
    previous = stripped;
    stripped = stripped.replace(/<[^<>]*>/g, "");
  }
  return stripped;
}

function isSmartPointer(type: SyntaxNode | undefined): boolean {
  const template = type?.type === "template_type" ? childForField(type, "name")?.text : undefined;
  return template === "shared_ptr" || template === "unique_ptr";
}

/** `ns::Foo` is Foo, and `std::shared_ptr<Foo>` is `shared_ptr<Foo>`. */
function unqualified(type: SyntaxNode | undefined): SyntaxNode | undefined {
  return type?.type === "qualified_identifier" ? unqualified(childForField(type, "name")) : type;
}

/** The type node of a template's first argument: Foo in `Option<Foo*>`. */
function templateArgumentType(template: SyntaxNode): SyntaxNode | undefined {
  const argument = childForField(template, "arguments")?.namedChildren[0];
  return argument?.type === "type_descriptor" ? childForField(argument, "type") : undefined;
}

/**
 * Prefers an exact arity. A call may also pass fewer arguments than the definition
 * has parameters, because default values are often only in the header.
 */
function lookupFunction(
  name: string,
  arity: number,
  functions: ReadonlyMap<string, FunctionDefinition>,
): FunctionDefinition | undefined {
  const exact = functions.get(`${name}#${arity}`);
  if (exact !== undefined) {
    return exact;
  }
  const candidate = functions.get(name);
  return candidate !== undefined && arity < candidate.parameters.length ? candidate : undefined;
}

/**
 * A class's own method, or one it inherits from a base class the indexed source names. A declared
 * class's method can be inline in a header, so it isn't indexed: this never falls back to another
 * class's method of that name, as when api_key_t's to_json resolved to curation_t's, or to a free
 * function.
 */
/**
 * `className`'s own method, or one it inherits from a base class defined in the indexed source.
 * "unknown" when a base on the way is named through a type alias or a template parameter, and so
 * could be any class.
 */
function lookupMethod(
  className: string,
  methodName: string,
  arity: number,
  scope: CallScope,
  writtenAt: SyntaxNode | undefined,
  visited: Set<string> = new Set(),
): FunctionDefinition | "unknown" | undefined {
  if (visited.has(className)) {
    return undefined;
  }
  visited.add(className);
  // `typesense::Foo` can be defined as plain `Foo::bar`, but `a::Foo::bar` isn't b::Foo's.
  const shortName = className.split("::").at(-1) ?? className;
  const short = lookupFunction(`${shortName}::${methodName}`, arity, scope.functions);
  const sameClass =
    short !== undefined && isSameClass(short.qualifiedName.split("::").slice(0, -1), className.split("::"));
  const own = lookupFunction(`${className}::${methodName}`, arity, scope.functions) ?? (sameClass ? short : undefined);
  const local = writtenAt === undefined ? undefined : scope.localClassBases(className, writtenAt);
  const bases = local?.bases ?? basesOf(className, scope);
  if (own !== undefined || bases === "unknown") {
    return own ?? "unknown";
  }
  // A local class's bases are written in the function; an indexed class's name indexed classes.
  const inherited = bases.map((base) => lookupMethod(base, methodName, arity, scope, local?.at, visited));
  return (
    inherited.find((method) => method !== undefined && method !== "unknown") ??
    (inherited.includes("unknown") ? "unknown" : undefined)
  );
}

/**
 * The bases of the indexed class named `className`, or else of the one indexed class that can be the
 * same class, by the rule methods follow.
 */
function basesOf(className: string, scope: CallScope): ClassBases {
  const known = scope.classBases.get(className);
  if (known !== undefined) {
    return known;
  }
  const parts = className.split("::");
  const matches = [...scope.classBases].filter(([name]) => isSameClass(name.split("::"), parts));
  return matches.length === 1 ? (matches[0]?.[1] ?? []) : [];
}

/** `Foo` and `ns::Foo` can be the same class; `a::Foo` and `b::Foo` can't. */
function isSameClass(left: readonly string[], right: readonly string[]): boolean {
  const length = Math.min(left.length, right.length);
  return left.slice(-length).join("::") === right.slice(-length).join("::");
}

/** An unqualified call inside `Foo::bar` means `Foo::baz` when that exists. */
function lookupInCurrentClass(
  calleeName: string,
  arity: number,
  callInfo: ParsedCall,
  functions: ReadonlyMap<string, FunctionDefinition>,
  callerName: string,
): FunctionDefinition | undefined {
  if (callInfo.methodName !== undefined) {
    return undefined;
  }
  const scopeEnd = callerName.lastIndexOf("::");
  return scopeEnd < 0 ? undefined : lookupFunction(`${callerName.slice(0, scopeEnd)}::${calleeName}`, arity, functions);
}

/** `std::set<std::string>`, `nlohmann::json`; not a smart pointer to a codebase class. */
function isLibraryType(type: SyntaxNode | undefined): boolean {
  if (type?.type !== "qualified_identifier") {
    return false;
  }
  const namespace = childForField(type, "scope")?.text;
  const name = childForField(type, "name");
  const template = name?.type === "template_type" ? childForField(name, "name")?.text : undefined;
  return (namespace === "std" || namespace === "nlohmann") && template !== "shared_ptr" && template !== "unique_ptr";
}

export interface BoundArguments {
  /** Each named parameter that receives an argument, with that argument, in parameter order. */
  readonly pairs: readonly { readonly parameter: FunctionParameter; readonly argument: SyntaxNode }[];
  /** The value of each string parameter whose argument is a known string. */
  readonly boundStrings: ReadonlyMap<string, string>;
}

export function bindArguments(
  call: ParsedCall,
  definition: FunctionDefinition,
  constants: ReadonlyMap<string, string>,
): BoundArguments {
  const pairs = definition.parameters.flatMap((parameter, index) => {
    const argument = call.arguments[index];
    return argument === undefined || parameter.name.length === 0 ? [] : [{ parameter, argument }];
  });
  const boundStrings = new Map<string, string>();
  pairs.forEach(({ parameter, argument }) => {
    const value = isStringType(parameter.typeText) ? resolveStringTokenNode(argument, constants) : undefined;
    if (value !== undefined) {
      boundStrings.set(parameter.name, value);
    }
  });
  return { pairs, boundStrings };
}

function isStringType(typeText: string): boolean {
  return typeText.includes("string") || typeText.includes("char");
}
