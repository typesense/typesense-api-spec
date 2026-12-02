import { z } from "zod";
import { LATEST_RELEASE } from "./source.js";
import { describeSpecGap, HttpMethodMap, specGapKey } from "./types.js";
import type { SpecGapAllowance } from "./types.js";

export const httpMethodSchema = z.nativeEnum(HttpMethodMap);

export const locationEnum = z.enum(["path", "query", "body"]);

export const routeOverrideParameterSchema = z.object({
  location: z.enum(["path", "query", "body"]),
  name: z.string().min(1),
  canonicalPath: z.string().min(1).optional(),
});

export const routeOverrideSchema = z.object({
  method: httpMethodSchema.optional(),
  path: z.string().min(1),
  skip: z.boolean().optional(),
  removeParams: z.array(z.string().min(1)).optional(),
  addParams: z.array(routeOverrideParameterSchema).optional(),
});

/**
 * `{ route, reason }` allows a route gap and `{ route, location, path, reason }` a param gap. One
 * object rather than a union of two, because zod reports a union's error from the option that
 * only rejected a key, which blames `location` when `path` is what's missing.
 */
const specGapAllowanceSchema = z
  .object({
    route: z.string().min(1),
    location: z.enum(["query", "body"]).optional(),
    path: z.string().min(1).optional(),
    reason: z.string().min(1),
  })
  .strict()
  .transform(({ route, location, path, reason }, context): SpecGapAllowance => {
    if (location !== undefined && path !== undefined) {
      return { route, location, path, reason };
    }
    if (location === undefined && path === undefined) {
      return { route, reason };
    }
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "A param entry needs both location and path, and a route entry neither",
      fatal: true,
    });
    return z.NEVER;
  });

const specGapAllowListSchema = z.array(specGapAllowanceSchema).superRefine((entries, context) => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const key = JSON.stringify(specGapKey(entry));
    if (seen.has(key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index],
        message: `Duplicate entry for ${describeSpecGap(entry)}`,
      });
    }
    seen.add(key);
  });
});

export const extractorConfigSchema = z
  .object({
    root_dir: z.string().default(""),
    route_file: z.string().min(1).default("src/main/typesense_server.cpp"),
    /** A branch, a tag, or `latest-release` for the latest stable release. */
    source_branch: z.string().min(1).default(LATEST_RELEASE),
    output_path: z.string().min(1).default("./output/typesense_api_spec.json"),
    diagnostics_output_path: z.string().min(1).optional().default("./output/typesense_api_diagnostics.json"),
    base_url: z.string().min(1).optional(),
    max_call_depth: z.number().finite().default(8),
    fail_on_diagnostics: z.boolean().default(false),
    fail_on_unresolved: z.boolean().default(false),
    include_helpers: z.array(z.string().min(1)).default([]),
    blacklist: z
      .object({
        paths: z.array(z.string().min(1)).default([]),
        params: z.array(z.string().min(1)).default([]),
      })
      .default({
        paths: [],
        params: [],
      }),
    overrides: z.array(routeOverrideSchema).default([]),
    debug: z
      .object({
        enabled: z.boolean().default(false),
        route_filter: z.string().min(1).optional(),
      })
      .default({
        enabled: false,
      }),
    /** What the extraction has and openapi.yml leaves out on purpose, each with a reason. */
    spec_gaps: z
      .object({
        allow: specGapAllowListSchema.default([]),
      })
      .strict()
      .default({
        allow: [],
      }),
  })
  .strict();

export type RouteOverrideParameter = z.infer<typeof routeOverrideParameterSchema>;
export type RouteOverride = z.infer<typeof routeOverrideSchema>;
export type ParsedExtractorConfig = z.infer<typeof extractorConfigSchema>;
export type ParameterLocation = z.infer<typeof locationEnum>;
