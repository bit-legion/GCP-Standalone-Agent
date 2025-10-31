# LangChain Tools Review

This document summarizes the current contents of the `Tools in md files` toolbox, highlights issues and risks, and suggests concrete next steps to integrate and harden these tools in this repository.

## Overview

- Folder: `Tools in md files` contains TypeScript tool implementations for LangChain.
- Current repo lacks build config and several runtime dependencies required by these tools.
- Tools are not yet wired into `agent.ts` and aren’t exported via an index.

## Tools

### ast-analysis.ts
- Purpose: Per‑file AST metrics (functions, imports/exports, cyclomatic complexity) and recommendations.
- Positives: Clear thresholds; helpful summary and issues list; logs for traceability.
- Notes/Issues:
  - JS/JSX parsing: `ts.createSourceFile` does not set `ScriptKind` by extension; consider selecting `JS`/`JSX`/`TS`/`TSX` based on filename to improve non‑TS parsing.
  - Requires `typescript` at runtime; not listed in `package.json`.

### eslint-runner.ts
- Purpose: Run ESLint across selected files and normalize findings.
- Positives: Filters lintable files, concise output (fixableCount, totalIssues).
- Notes/Issues:
  - Uses `npx next lint` (Next.js‑specific). Outside a Next.js app this will fail; prefer `npx eslint` or the ESLint Node API, with detection/fallback if Next is present.
  - Imports `../types` for `ESLintResult` and `LintIssue` but such module isn’t in this repo.

### git-analysis.ts
- Purpose: Fetch PR metadata and changed files via GitHub API; generate diff summary.
- Positives: Auth supports user‑scoped tokens via DB or fallback `GITHUB_TOKEN`.
- Notes/Issues:
  - `commitSha` exists in schema but single‑commit analysis is “not implemented yet”.
  - Imports `@/server/db` which doesn’t exist in this repo and requires a tsconfig path alias and a real module (or a stub).

### mermaid-diagram-generator.ts
- Purpose: Build a Mermaid sequence diagram based on changed file footprints.
- Positives: Sensible component detection and message flow; returns both Mermaid code and component list.
- Notes: Consider basic sanitization/length guards for very large file lists.

### security-scanner.ts
- Purpose: Download `package.json`/`package-lock.json` from a PR head, run `npm audit`, and summarize vulnerabilities.
- Positives: Temporary workspace with cleanup; severity breakdown; timeouts and error handling considered.
- Notes/Issues:
  - Returns JSON strings instead of objects, unlike other tools; standardize on returning plain objects.
  - Uses GitHub API and executes `npm audit` (network + external process). Requires tokens and may be blocked in restricted environments.
  - Requires `octokit`; not declared in `package.json`.

### summary-generator.ts
- Purpose: Generate a CodeRabbit‑style summary from PR info and analysis.
- Positives: Separates features/enhancements/fixes via keyword heuristics and file‑type analysis.
- Notes/Issues:
  - Encoded control character appears before headings/bullets (e.g., where headings are pushed). Replace with standard Markdown (e.g., `-` for bullets).

### walkthrough-generator.ts
- Purpose: Narrative technical walkthrough: Purpose, Technical Approach, Integration Points, Testing.
- Positives: Clear structure; pragmatic categorization of changed files; can incorporate analysis context.
- Notes: Long file lists in text (e.g., dependencies) might be noisy—prefer counts or truncation with overflow counts.

## Cross‑Cutting Issues

- Missing dependencies:
  - Add to `package.json`: `typescript`, `octokit`, `eslint` (if keeping the lint tool), optionally `ts-node` or `tsx` for execution.
- Build/runtime setup:
  - No `tsconfig.json` or scripts. Add tsconfig and scripts to run/build tools.
  - Folder name contains spaces: `Tools in md files`. This complicates imports. Consider renaming to a conventional `tools` folder.
- Tool return shapes:
  - Unify on returning plain objects (not JSON strings). Let callers serialize as needed.
- Integration:
  - `agent.ts` only binds demo tools; create an index to export these tools and bind selectively.
- Environment constraints:
  - `git-analysis` and `security-scanner` need network and GitHub auth (`GITHUB_TOKEN` or user token via DB). `security-scanner` runs `npm audit` and requires Node/npm in PATH and may be slow.

## Quick Fixes

- Parsing and robustness
  - In `ast-analysis.ts`, set `ScriptKind` based on file extension to better handle JS/JSX/TSX.
- ESLint portability
  - In `eslint-runner.ts`, replace `npx next lint` with ESLint CLI or Node API; detect Next.js and fall back to ESLint when absent.
  - Provide or inline the `../types` declarations referenced by the tool.
- Output formatting
  - In `summary-generator.ts`, remove the stray control character before headings/bullets and use standard Markdown.
- Consistent return types
  - In `security-scanner.ts`, return objects instead of JSON strings to match other tools.
- Unimplemented and imports
  - In `git-analysis.ts`, either implement the `commitSha` path or remove it from the schema.
  - Replace `@/server/db` with a local module or dependency‑inject the token getter; add a path alias in `tsconfig.json` if you keep the alias.

## Suggested Next Steps

1. Add missing dependencies and configuration:
   - `npm i -D typescript ts-node` (or `tsx`), `npm i octokit eslint` as needed.
   - Create `tsconfig.json` with `moduleResolution`, `jsx`, `baseUrl`, and optional `paths` for aliases.
2. Normalize tool outputs (objects) and add a lightweight `tools/index.ts` that exports all tools.
3. Update `agent.ts` to import/bind specific tools (behind feature flags if network access isn’t always available).
4. For networked tools, define required env vars and timeouts (`GITHUB_TOKEN`, `HTTP` timeouts, `npm audit` timeout already present).
5. Optionally rename `Tools in md files` to `tools` and update imports accordingly.

If you’d like, I can implement the above fixes (add tsconfig/package deps, standardize returns, improve ESLint runner, and wire tools into the agent).

