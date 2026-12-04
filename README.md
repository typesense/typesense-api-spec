# Typesense API Specs

This repository contains the API specs for the Typesense HTTP API.

Some of the client libraries use the specs from this repo to generate types.

## Usage

You can use Swagger Editor to view/edit the API spec files.

Clone this repo, and then from the root of this repo, run:

```bash
docker run -p 8080:8080 -v $(pwd):/tmp -e SWAGGER_FILE=/tmp/openapi.yml swaggerapi/swagger-editor
```

Now visit [http://localhost:8080](http://localhost:8080) in your browser to view the spec file in your browser.

Once you've made edits, click on File -> Save as YAML. Then copy that file into this repo and rename the file to use a `.yml` extension.

## API extractor

`src/` extracts the API's routes and parameters from the highest-versioned stable Typesense release (not GitHub's "latest" flag, which a backport can take) into `output/`, so `openapi.yml` only gains what has shipped. RC versions are skipped, set `source_branch` in `config.json` to read a branch or tag instead. A nightly workflow opens a pull request when they change, with a report linking each change to its source. Update `openapi.yml` on that branch, then merge it, even if nothing needed updating: closing it only defers the report to the next run.

The project uses [Bun](https://bun.sh):

```bash
bun install --frozen-lockfile
bun test
bun run check
bun run lint

# Extract. A token is optional, but avoids the anonymous GitHub API rate limit.
GITHUB_TOKEN=$(gh auth token) bun src/cli.ts extract --config ./config.json

# After changing the extractor, regenerate output/ from the release it records. Only the
# bot pull request moves output/ to a newer release, so openapi.yml gets reviewed first.
bun src/cli.ts extract --source-branch "$(jq -r .sourceBranch output/typesense_api_spec.json)"

# Compare two extracted specs.
bun src/cli.ts semantic-diff --previous old.json --next new.json --markdown-output diff.md

# List what output/ has and openapi.yml lacks. See "Spec gaps" below.
bun run spec-gaps
```

To also run the integration tests, which extract from real source without using the network, clone Typesense into the gitignored `tmp/` folder. They skip without it.

```bash
git clone https://github.com/typesense/typesense tmp/typesense
```

### Spec gaps

`bun run spec-gaps` compares the extraction in `output/` with `openapi.yml`. It lists each route, query param and body param that the extraction has and `openapi.yml` lacks. It fails when a gap has no entry in `spec_gaps.allow` in `config.json`. It also fails when an entry matches no gap, so the list holds only what `openapi.yml` still lacks. `test.yml` runs it on every push and pull request, and writes the report to the run's summary.

When it fails on a gap, add the route or param to `openapi.yml`. If it's left out on purpose, add an allowlist entry with the reason instead:

```json
{ "route": "GET /debug", "location": "query", "path": "log_inflight_queries", "reason": "Not in the v30.2 docs." }
```

- `route` is the method and the path as `output/` writes them, with `:name` path params.
- `location` is `query` or `body`. `path` is the param's `canonicalPath` from `output/`, such as `fields[].embed.mapping`.
- An entry without `location` and `path` covers a route that `openapi.yml` doesn't have. The route's params need no entries of their own.

When it fails on a stale entry, `openapi.yml` has that route or param now, or the extraction no longer has it. Delete the entry.

GitHub starts no workflow run for a push or pull request made with a workflow's own token. So after each push to the bot branch, the nightly workflow starts `test.yml` there with a dispatch, and the bot pull request shows whether the new extraction passes. To fix a failure on the bot pull request, push the `openapi.yml` edit or the allowlist entry to its branch.
