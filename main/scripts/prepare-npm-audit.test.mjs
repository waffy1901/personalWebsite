// @vitest-environment node
import { describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditInputs, readInputs } from "./prepare-npm-audit.mjs"

const manifest = {
  name: "fixture", version: "1.0.0", dependencies: { sample: "1.0.0" },
}
const lock = {
  lockfileVersion: 3, packages: { "": manifest, "node_modules/sample": { version: "1.0.0" } },
}
const sha = "a".repeat(40)
const tree = "100644 blob main/package-lock.json\n100644 blob main/package.json\n"

describe("dependency data boundary", () => {
  it("reads the exact committed app inputs and strips package control fields", () => {
    const calls = []
    const git = (...args) => {
      calls.push(args)
      if (args[0] === "ls-tree") return tree
      return JSON.stringify(args[2].endsWith("package-lock.json") ? lock :
        { ...manifest, scripts: { preinstall: "unused" }, config: {}, packageManager: "unused" })
    }
    const inputs = readInputs(sha, git)
    expect(inputs).toEqual({ "package.json": manifest, "package-lock.json": lock })
    expect(calls.slice(1)).toEqual([
      ["cat-file", "blob", sha + ":main/package.json"],
      ["cat-file", "blob", sha + ":main/package-lock.json"],
    ])
  })

  it("rejects ambiguous revisions, missing files, symlinks, shrinkwrap and malformed JSON", () => {
    expect(() => readInputs("HEAD")).toThrow("exact candidate")
    for (const entries of ["", tree.replace("100644", "120000"), tree + "100644 blob main/npm-shrinkwrap.json\n"]) {
      expect(() => readInputs(sha, () => entries)).toThrow("regular app manifest")
    }
    expect(() => readInputs(sha, cmd => cmd === "ls-tree" ? tree : "{")).toThrow(SyntaxError)
  })

  it.each([
    ["workspace", m => { m.workspaces = ["packages/*"] }],
    ["mismatched declarations", m => { m.dependencies.sample = "2.0.0" }],
    ["missing direct dependency", (_, p) => { delete p["node_modules/sample"] }],
    ["production marked dev-only", (_, p) => { p["node_modules/sample"].dev = true }],
    ["outside package path", (_, p) => { p["../outside"] = { version: "1" } }],
    ["local resolution", (_, p) => { p["node_modules/sample"].resolved = "file:other" }],
    ["unexpected link", (_, p) => { p["node_modules/sample"] = { link: true, resolved: "other" } }],
  ])("rejects %s", (_, change) => {
    const m = structuredClone(manifest)
    const l = structuredClone(lock)
    change(m, l.packages)
    expect(() => auditInputs(m, l)).toThrow()
  })
})

const workflow = readFileSync(new URL("../../.github/workflows/npm-audit.yml", import.meta.url), "utf8")
const shell = workflow.replaceAll("\r\n", "\n").split("        run: |\n")[1].replace(/^          /gm, "")

// Run the workflow shell offline with a synthetic PR ref and registry response.
// Never fetch a real PR, install dependencies or run a candidate package script.
function run(event, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "audit-workflow-"))
  try {
    mkdirSync(join(dir, "main/scripts"), { recursive: true })
    // The legacy base does not contain the new input reader.
    const files = ["check-npm-audit.mjs"]
    if (event !== "pull_request") files.push("prepare-npm-audit.mjs")
    for (const file of files) {
      copyFileSync(join(import.meta.dirname, file), join(dir, "main/scripts", file))
    }
    writeFileSync(join(dir, "main/scripts/npm-audit-exceptions.json"), "[]")
    writeFileSync(join(dir, "main/package.json"), JSON.stringify(manifest))
    writeFileSync(join(dir, "main/package-lock.json"), JSON.stringify(lock))
    const proposed = { ...manifest, dependencies: { sample: "2.0.0" } }
    const proposedLock = {
      lockfileVersion: 3, packages: { "": proposed, "node_modules/sample": { version: "2.0.0" } },
    }
    const isTarget = event === "pull_request_target"
    writeFileSync(join(dir, "expected-manifest"), JSON.stringify(isTarget ? proposed : manifest))
    writeFileSync(join(dir, "expected-lock"), JSON.stringify(isTarget ? proposedLock : lock))
    writeFileSync(join(dir, "proposal"), JSON.stringify({ ...proposed, scripts: { preinstall: "unused" } }))
    writeFileSync(join(dir, "git"), '#!/bin/bash\n' + `
case "$*" in
  "rev-parse HEAD") echo "$CHECKED_OUT" ;;
  "rev-parse HEAD:.github/workflows/npm-audit.yml") echo "$WORKFLOW_BLOB" ;;
  "fetch --no-tags --no-recurse-submodules --depth=1 origin refs/pull/42/head") exit 0 ;;
  "rev-parse FETCH_HEAD") echo "$FETCHED" ;;
  "diff --quiet HEAD $PR_HEAD -- main/package.json main/package-lock.json main/npm-shrinkwrap.json") exit "$DIFF" ;;
  ls-tree*" $EXPECTED -- main/package.json main/package-lock.json main/npm-shrinkwrap.json") printf '%s' '$TREE' ;;
  "cat-file blob $EXPECTED:main/package.json") cat "$MANIFEST" ;;
  "cat-file blob $EXPECTED:main/package-lock.json") cat expected-lock ;;
  *) exit 42 ;;
esac
`.replace("$TREE", tree), { mode: 0o700 })
    writeFileSync(join(dir, "npm"), `#!/bin/bash
set -eu
[[ "$1" == audit && "$npm_config_ignore_scripts" == true && "$npm_config_package_lock_only" == true ]] || exit 1
[[ "$npm_config_registry" == https://registry.npmjs.org/ && "$npm_config_workspaces" == false ]] || exit 1
[[ ! -e .npmrc && ! -e node_modules && -f package.json && -f package-lock.json ]] || exit 1
fixture=$(dirname "$0")
cmp package.json "$fixture/expected-manifest"
cmp package-lock.json "$fixture/expected-lock"
case "$*" in
  "audit --json --audit-level=moderate --omit=dev --include=optional --include=peer") phase=production ;;
  "audit --json --audit-level=moderate --include=dev --include=optional --include=peer") phase=full ;;
  *) exit 42 ;;
esac
if [[ -e "$fixture/fail-$phase" ]]; then exit 2; fi
echo '{"auditReportVersion":2,"vulnerabilities":{}}'
`, { mode: 0o700 })
    if (env.FAIL_NPM) writeFileSync(join(dir, "fail-" + env.FAIL_NPM), "")
    return spawnSync("bash", ["-c", shell], {
      cwd: dir, encoding: "utf8", env: {
        PATH: dir + ":" + process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: event === "pull_request" ? "c".repeat(40) : sha,
        CHECKED_OUT: sha, PR_BASE: sha, PR_NUMBER: "42", PR_HEAD: "b".repeat(40),
        FETCHED: "b".repeat(40), DIFF: "0", WORKFLOW_BLOB: "b89cabe318266acbb84efee29b2c6806f6b0de18",
        EXPECTED: isTarget ? "b".repeat(40) : sha, MANIFEST: isTarget ? "proposal" : "main/package.json", ...env,
      },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe.skipIf(process.platform === "win32")("protected npm audit workflow", () => {
  it.each(["pull_request_target", "pull_request", "schedule", "workflow_dispatch"])(
    "requires both checks on %s", event => {
      const result = run(event)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain("Production dependency audit passed")
      expect(result.stdout).toContain("Full dependency audit passed")
    },
  )

  it.each([
    ["pull_request_target", "production"],
    ["pull_request_target", "full"],
    ["pull_request", "production"],
    ["pull_request", "full"],
  ])("fails %s when the %s audit fails", (event, phase) => {
    const result = run(event, { FAIL_NPM: phase })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("npm audit failed unexpectedly (status 2")
    expect(result.stdout.includes("Production dependency audit passed")).toBe(phase === "full")
    expect(result.stdout).not.toContain("Full dependency audit passed")
  })

  it.each([
    ["pull_request_target", { FETCHED: sha }],
    ["pull_request_target", { PR_HEAD: "" }],
    ["pull_request_target", { GITHUB_SHA: "c".repeat(40) }],
    ["pull_request", { FETCHED: sha }],
    ["pull_request", { CHECKED_OUT: "c".repeat(40) }],
    ["pull_request", { WORKFLOW_BLOB: sha }],
    ["pull_request", { DIFF: "1" }],
    ["workflow_dispatch", { GITHUB_REF: "refs/heads/other" }],
  ])("stops before auditing invalid %s inputs %j", (event, env) => {
    const result = run(event, env)
    expect(result.status).toBe(1)
    expect(result.stdout).not.toContain("audit passed")
  })
})
