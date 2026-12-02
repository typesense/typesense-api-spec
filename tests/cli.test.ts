import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { repoRoot } from "./helpers/local-clone.js";

const dirPromise = mkdtemp(path.join(tmpdir(), "cli-test-"));
afterAll(async () => rm(await dirPromise, { recursive: true, force: true }));

const runCli = async (...args: readonly string[]) => {
  const proc = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
};

const writeJson = async (name: string, value: unknown): Promise<string> => {
  const filePath = path.join(await dirPromise, name);
  await writeFile(filePath, JSON.stringify(value));
  return filePath;
};

/** Runs spec-gaps on `GET /a?q=`, which the spec declares without `q`. */
const runSpecGaps = async (name: string, config: unknown, ...args: readonly string[]) =>
  runCli(
    "spec-gaps",
    "--spec",
    await writeJson(`${name}-openapi.json`, { paths: { "/a": { get: { responses: {} } } } }),
    "--extracted",
    await writeJson(`${name}-extracted.json`, {
      routes: [
        {
          method: "GET",
          pathTemplate: "/a",
          pathParams: [],
          queryParams: [{ name: "q", canonicalPath: "q", location: "query", sources: [] }],
          bodyParams: [],
        },
      ],
    }),
    "--config",
    await writeJson(`${name}-config.json`, config),
    ...args,
  );

describe("cli", () => {
  test("rejects an unknown command", async () => {
    const { stderr, exitCode } = await runCli("bogus");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unknown command: bogus");
  });

  test("defaults to extract when the first argument is a flag", async () => {
    const { stdout, stderr, exitCode } = await runCli("--config", "/does/not/exist.json");
    expect(stderr).not.toContain("Unknown command");
    expect(stdout).toContain("loading config");
    expect(exitCode).toBe(1);
  });

  test("rejects positional arguments to extract", async () => {
    const { stderr, exitCode } = await runCli("extract", "stray");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unknown arguments: stray");
  });

  test("rejects a non-numeric --max-call-depth", async () => {
    const { stderr, exitCode } = await runCli("extract", "--max-call-depth", "deep");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Invalid value for --max-call-depth: deep");
  });

  test("semantic-diff requires both specs", async () => {
    const { stderr, exitCode } = await runCli("semantic-diff", "--previous", "a.json");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Both --previous and --next are required.");
  });

  test("semantic-diff prints a JSON summary", async () => {
    const dir = await dirPromise;
    const previous = path.join(dir, "previous.json");
    const next = path.join(dir, "next.json");
    await writeFile(previous, JSON.stringify({ routes: [] }));
    await writeFile(
      next,
      JSON.stringify({
        routes: [{ method: "GET", pathTemplate: "/a", pathParams: [], queryParams: [], bodyParams: [] }],
      }),
    );
    const { stdout, exitCode } = await runCli("semantic-diff", "--previous", previous, "--next", next);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ changed: true, addedRoutes: ["GET /a"] });
  });

  test("spec-gaps names a gap and exits 1", async () => {
    const reportPath = path.join(await dirPromise, "unexplained-report.json");
    const { stdout, exitCode } = await runSpecGaps("unexplained", {}, "--json-output", reportPath);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Missing from openapi.yml: GET /a query q");
    expect(JSON.parse(await readFile(reportPath, "utf8"))).toEqual({
      unexplained: [{ route: "GET /a", location: "query", path: "q" }],
      stale: [],
      allowed: [],
    });
  });

  test("spec-gaps exits 0 when the allowlist explains every gap", async () => {
    const { stdout, exitCode } = await runSpecGaps("allowed", {
      spec_gaps: { allow: [{ route: "GET /a", location: "query", path: "q", reason: "internal" }] },
    });
    expect(stdout).not.toContain("Missing from openapi.yml");
    expect(exitCode).toBe(0);
  });

  test("spec-gaps names a stale allowlist entry and exits 1", async () => {
    const { stdout, exitCode } = await runSpecGaps("stale", {
      spec_gaps: {
        allow: [
          { route: "GET /a", location: "query", path: "q", reason: "internal" },
          { route: "GET /b", reason: "removed" },
        ],
      },
    });
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Stale allowlist entry: GET /b");
  });

  test("rejects positional arguments to spec-gaps", async () => {
    const { stderr, exitCode } = await runCli("spec-gaps", "stray");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unknown arguments: stray");
  });

  test("spec-gaps reads openapi.yml and the config's output_path by default", async () => {
    await writeJson("health-extracted.json", {
      routes: [{ method: "GET", pathTemplate: "/health", pathParams: [], queryParams: [], bodyParams: [] }],
    });
    const config = await writeJson("health-config.json", { output_path: "health-extracted.json" });
    const { stdout, stderr, exitCode } = await runCli("spec-gaps", "--config", config);
    expect(stderr).toBe("");
    expect(stdout).toContain("0 unexplained");
    expect(exitCode).toBe(0);
  });
});
