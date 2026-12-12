import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
const groups = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
const adapter = "tools/minimatch-compat"
const packagePath = /^node_modules\/(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/node_modules\/(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*)*$/

export function auditInputs(manifest, lock) {
  const root = lock?.packages?.[""]
  if (!isRecord(manifest) || manifest.workspaces !== undefined || lock?.lockfileVersion !== 3 ||
      !isRecord(lock.packages) || !isRecord(root) || typeof manifest.name !== "string" ||
      typeof manifest.version !== "string" || root.name !== manifest.name || root.version !== manifest.version) {
    throw new Error("Expected a single app manifest and matching v3 lockfile")
  }

  // npm loads virtual links from disk. Allow only the repository's existing
  // adapter, confined to the empty scratch directory, with metadata in the lock.
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!isRecord(entry) || entry.workspaces !== undefined ||
        (path && path !== adapter && !packagePath.test(path))) {
      throw new Error("Unsupported lockfile package location or workspace")
    }
    if (entry.link) {
      if (path !== "node_modules/minimatch" || entry.resolved !== adapter ||
          !isRecord(lock.packages[adapter]) || manifest.devDependencies?.minimatch !== "file:" + adapter) {
        throw new Error("Unsupported lockfile link")
      }
    } else if (typeof entry.version !== "string" || !entry.version ||
        (entry.resolved !== undefined && !/^https:\/\/registry\.npmjs\.org\//.test(entry.resolved))) {
      throw new Error("Invalid locked version or unsupported dependency source")
    }
  }

  // Keep dependency semantics. Omit scripts, package-manager selection and
  // unrelated package configuration from the manifest supplied to npm.
  const data = { name: manifest.name, version: manifest.version, overrides: manifest.overrides }
  for (const group of groups) {
    const deps = manifest[group]
    if (!isDeepStrictEqual(deps, root[group]) || (deps !== undefined && !isRecord(deps))) {
      throw new Error("Manifest and lockfile dependency declarations disagree")
    }
    for (const [name, spec] of Object.entries(deps ?? {})) {
      const node = lock.packages["node_modules/" + name]
      if (typeof spec !== "string" || !spec || !node ||
          (group === "dependencies" && node.dev === true)) {
        throw new Error("Missing or inconsistent direct dependency in lockfile")
      }
    }
    data[group] = deps
  }
  return { "package.json": data, "package-lock.json": lock }
}

export function readInputs(sha, git = (...args) => execFileSync("git", args, {
  encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
})) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Expected an exact candidate commit")
  const entries = git("ls-tree", "--format=%(objectmode) %(objecttype) %(path)", sha, "--",
    "main/package.json", "main/package-lock.json", "main/npm-shrinkwrap.json")
  if (entries !== "100644 blob main/package-lock.json\n100644 blob main/package.json\n") {
    throw new Error("Expected regular app manifest and lockfile blobs without npm-shrinkwrap")
  }
  const read = name => JSON.parse(git("cat-file", "blob", sha + ":main/" + name))
  return auditInputs(read("package.json"), read("package-lock.json"))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , sha, directory] = process.argv
  for (const [name, data] of Object.entries(readInputs(sha))) {
    writeFileSync(join(directory, name), JSON.stringify(data), { flag: "wx" })
  }
}
