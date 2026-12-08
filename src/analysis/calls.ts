import type { SyntaxNode } from "tree-sitter";
import type { FunctionDefinition, FunctionParameter } from "../types.js";
import { resolveStringTokenNode } from "./resolution.js";
import { parseCallExpressionNode, unwrapExpressionNode } from "./syntax.js";
import type { ParsedCall } from "./syntax.js";

/** What resolving a call needs to know about the function that makes it. */
export interface CallScope {
  readonly functions: ReadonlyMap<string, FunctionDefinition>;
  /** The qualified name of the function that makes the call. */
  readonly callerName: string;
  /** The declared type of a variable visible at the call, such as `const Foo&`. */
  readonly declaredType: (name: string) => string | undefined;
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
  const receiver =
    callInfo.baseNode === undefined ?
      undefined
    : resolveReceiverClass(callInfo.baseNode, functions, scope.declaredType);
  const receiverClass = receiver?.className;
  const resolved =
    calleeName.includes("::") ?
      lookupFunction(calleeName, arity, functions)
    : ((receiverClass === undefined ? undefined : (
        lookupFunction(`${receiverClass}::${calleeName}`, arity, functions)
      )) ??
      lookupInCurrentClass(calleeName, arity, callInfo, functions, scope.callerName) ??
      lookupFunction(calleeName, arity, functions));

  // A declared class's method can be inline in a header, so it isn't indexed. Don't fall back
  // to another class's method of that name, as when api_key_t's to_json resolved to curation_t's.
  const resolvedClass = resolved?.qualifiedName.split("::").at(-2);
  if (receiver?.declared === true && resolvedClass !== undefined && resolvedClass !== receiverClass) {
    return undefined;
  }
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
 * The class of a method call's receiver: `Foo::get_instance().bar()` is Foo, and so is
 * `bar()` on a variable declared as `Foo& manager`, and `op.get().bar()` on one declared as
 * `Option<Foo> op`. A receiver with no declared class, such as a class member or an `auto`
 * variable, falls back to its name: `doc_analytics.bar()` is DocAnalytics. `declared` is true
 * when the class comes from a declaration or `get_instance()`, not from the name.
 */
function resolveReceiverClass(
  baseNode: SyntaxNode,
  functions: ReadonlyMap<string, FunctionDefinition>,
  declaredType: CallScope["declaredType"],
): { readonly className: string; readonly declared: boolean } | undefined {
  const receiver = unwrapExpressionNode(baseNode);
  if (receiver.type === "call_expression") {
    const call = parseCallExpressionNode(receiver);
    if (call === undefined) {
      return undefined;
    }
    const className =
      call.calleeName.endsWith("::get_instance") ?
        call.calleeName.slice(0, -"::get_instance".length).split("::").at(-1)
      : optionValueClass(call, declaredType);
    return className === undefined ? undefined : { className, declared: true };
  }
  if (receiver.type !== "identifier") {
    return undefined;
  }
  const classNames = classNameIndex(functions);
  const declaredClass = declaredClassName(declaredType(receiver.text));
  const declared = declaredClass === undefined ? undefined : classNames.get(normalizeClassName(declaredClass));
  const named = classNames.get(normalizeClassName(receiver.text));
  return (
    declared !== undefined ? { className: declared, declared: true }
    : named !== undefined ? { className: named, declared: false }
    : undefined
  );
}

/**
 * The class `op.get()` returns when `op` is declared `Option<Foo>`. It is Foo even when Foo has
 * no indexed methods, as with `api_key_t`, whose `to_json` is inline in a header.
 */
function optionValueClass(call: ParsedCall, declaredType: CallScope["declaredType"]): string | undefined {
  if (call.methodName !== "get" || call.arguments.length > 0 || call.baseNode?.type !== "identifier") {
    return undefined;
  }
  const valueType = /^(?:const\s+)?Option<(.+)>[\s&*]*$/s.exec(declaredType(call.baseNode.text)?.trim() ?? "")?.[1];
  return declaredClassName(valueType);
}

/** `const Foo&`, `ns::Foo*` and `std::shared_ptr<Foo>` name Foo; `auto` names nothing. */
function declaredClassName(typeText: string | undefined): string | undefined {
  const bare = typeText
    ?.replace(/\bconst\b|[&*\s]/g, "")
    .replace(/^(?:std::)?(?:shared_ptr|unique_ptr)<(.+)>$/, "$1")
    .replace(/<.*>/s, "");
  return bare === undefined || bare === "" || bare === "auto" ? undefined : bare.split("::").at(-1);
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
function isLibraryType(typeText: string | undefined): boolean {
  return typeText !== undefined && /^(?:const\s+)?(?:std|nlohmann)::(?!shared_ptr|unique_ptr)/.test(typeText.trim());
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
