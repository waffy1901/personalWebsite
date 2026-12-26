import { releaseTime, snapshotDays } from "../src/data/deploymentSnapshot.mjs"

function requireValid(condition, field) {
  if (!condition) throw new Error(`Invalid public deployment snapshot: ${field}`)
}

function requireFields(record, fields, name) {
  requireValid(record && typeof record === "object" && !Array.isArray(record) &&
    Object.keys(record).length === fields.length &&
    fields.every(field => Object.hasOwn(record, field)), name)
}

function isUtc(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.replace("Z", ".000Z")
}

function validateChecks(checks) {
  if (["infrastructure", "interrupted", "unavailable"].includes(checks)) return
  const steps = ["routes", "headers", "artifacts"]
  requireFields(checks, steps, "checks")
  requireValid(checks.routes !== "skipped", "pre-probe status required")
  let stopped = false
  for (const step of steps) {
    const result = checks[step]
    requireValid(["success", "failure", "interrupted", "skipped", "unavailable"].includes(result),
      "check result")
    // Each step depends on the preceding checks succeeding.
    requireValid(!stopped || result === "skipped", "check order")
    stopped = result !== "success"
  }
}

export function validateDeploymentSnapshot(snapshot) {
  requireFields(snapshot, ["snapshotAt", "releases", "health"], "snapshot")
  requireValid(isUtc(snapshot.snapshotAt), "capture time")
  const days = snapshotDays(snapshot.snapshotAt)
  const runs = new Set()
  const checkRun = id => {
    requireValid(Number.isSafeInteger(id) && id > 0 && !runs.has(id), "run ID")
    runs.add(id)
  }

  requireValid(Array.isArray(snapshot.releases), "releases")
  let previous = snapshot.snapshotAt
  for (const release of snapshot.releases) {
    requireFields(release, ["tag", "sha", "runId", "buildSeconds", "workflowSeconds"], "release")
    const { tag, sha, runId, buildSeconds, workflowSeconds } = release
    const time = typeof tag === "string" && releaseTime(tag)
    requireValid(isUtc(time) && days.includes(time.slice(0, 10)) && time < previous, "release time")
    previous = time
    requireValid(typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) &&
      tag.endsWith(sha.slice(0, 7)), "release revision")
    checkRun(runId)
    for (const seconds of [buildSeconds, workflowSeconds]) {
      requireValid(seconds === null || (Number.isSafeInteger(seconds) && seconds >= 0), "duration")
    }
    requireValid(buildSeconds === null || workflowSeconds === null ||
      buildSeconds <= workflowSeconds, "duration order")
  }

  requireValid(Array.isArray(snapshot.health) &&
    [0, days.length].includes(snapshot.health.length), "health coverage")
  snapshot.health.forEach((sample, index) => {
    if (sample === null) return
    requireFields(sample, ["runId", "observedAt", "checks"], "health sample")
    checkRun(sample.runId)
    requireValid(isUtc(sample.observedAt) && sample.observedAt.startsWith(days[index]), "sample time")
    validateChecks(sample.checks)
  })
}
