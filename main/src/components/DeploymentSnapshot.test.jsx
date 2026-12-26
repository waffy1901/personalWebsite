import React from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { validateDeploymentSnapshot } from "../../scripts/validate-deployment-snapshot.mjs"
import snapshot from "../data/deploymentSnapshot.json"
import DeploymentSnapshot from "./DeploymentSnapshot.jsx"

const repo = "https://github.com/waffy1901/personalWebsite"
const passed = { routes: "success", headers: "success", artifacts: "success" }
const fixture = {
  snapshotAt: "2027-01-02T12:00:00Z",
  releases: [
    { tag: "deploy-20270101T130000Z-aaaaaaa", sha: "a".repeat(40), runId: 1, buildSeconds: 1, workflowSeconds: 190 },
    { tag: "deploy-20261231T130000Z-bbbbbbb", sha: "b".repeat(40), runId: 2, buildSeconds: 2, workflowSeconds: 210 },
    { tag: "deploy-20261231T120000Z-ccccccc", sha: "c".repeat(40), runId: 3, buildSeconds: null, workflowSeconds: null },
  ],
  health: [
    null,
    { runId: 4, observedAt: "2026-12-27T18:00:00Z", checks: "infrastructure" },
    { runId: 5, observedAt: "2026-12-28T18:00:00Z", checks: "unavailable" },
    { runId: 6, observedAt: "2026-12-29T18:00:00Z", checks: passed },
    { runId: 7, observedAt: "2026-12-30T18:00:00Z", checks: { ...passed, artifacts: "interrupted" } },
    { runId: 8, observedAt: "2026-12-31T18:00:00Z", checks: { ...passed, artifacts: "skipped" } },
    { runId: 9, observedAt: "2027-01-01T18:00:00Z", checks: { ...passed, headers: "failure", artifacts: "skipped" } },
  ],
}

describe("Deployment snapshot", () => {
  afterEach(() => vi.useRealTimers())

  it("validates the published records and links every release, commit and run", () => {
    validateDeploymentSnapshot(snapshot)
    render(<DeploymentSnapshot />)
    const expected = [`${repo}/releases`, `${repo}/actions`]
    if (snapshot.releases.length) {
      fireEvent.click(screen.getByText("Release history"))
      for (const { tag, sha, runId } of snapshot.releases) {
        expected.push(`${repo}/releases/tag/${tag}`, `${repo}/commit/${sha}`, `${repo}/actions/runs/${runId}`)
        expect(screen.getByRole("link", { name: new RegExp(`Deploy tag ${tag}.*UTC`) })).toBeVisible()
      }
    }
    if (snapshot.health.length) {
      fireEvent.click(screen.getByText("Production check history"))
      for (const sample of snapshot.health) {
        if (sample) expected.push(`${repo}/actions/runs/${sample.runId}`)
      }
    }
    expect(screen.getAllByRole("link").map(link => link.href).sort()).toEqual(expected.sort())
  })

  it("counts only measured durations and distinguishes failed, missed and incomplete checks across years", () => {
    validateDeploymentSnapshot(fixture)
    vi.setSystemTime(new Date(fixture.snapshotAt))
    render(<DeploymentSnapshot data={fixture} />)
    expect(screen.getByText(/Dec 26, 2026.*Jan 1, 2027 UTC/)).toBeVisible()
    expect(screen.getByText("Dec 31, 2026 Releases 2")).toBeInTheDocument()
    expect(screen.getByText("1.5s").parentElement).toHaveTextContent("1.5s (2 of 3 runs)")
    expect(screen.getByText("3m 20s").parentElement).toHaveTextContent("3m 20s (2 of 3 runs)")
    expect(screen.getByText("Production checks passed on 1 of 7 days")).toBeVisible()
    expect(screen.getByText("Last pass").parentElement).toHaveTextContent("Dec 29, 2026, 18:00:00 UTC")
    for (const status of ["Check failed", "Missed", "Workflow error before checks", "Interrupted", "Unavailable", "Partial"]) {
      expect(screen.getByText(`${status} (1)`)).toBeVisible()
    }
    fireEvent.click(screen.getByText("Production check history"))
    expect(screen.getByText(/Check failed\./)).toHaveTextContent("Security headers failure. Public artifacts skipped.")
    expect(screen.getByText(/Interrupted\./)).toHaveTextContent("Public artifacts interrupted.")
    fireEvent.click(screen.getByText("Release history"))
    expect(screen.getByText("Build Unavailable / Workflow Unavailable")).toBeVisible()
  })

  it("marks the last pass and the capture independently at seven days", () => {
    vi.setSystemTime(new Date("2027-01-09T11:59:59Z"))
    const view = render(<DeploymentSnapshot data={fixture} />)
    expect(screen.getByText("Last pass").parentElement).toHaveTextContent("(stale)")
    expect(screen.queryByText(/Stale \(7\+/)).toBeNull()
    view.unmount()
    vi.setSystemTime(new Date("2027-01-09T12:00:00Z"))
    render(<DeploymentSnapshot data={fixture} />)
    expect(screen.getByText("Stale (7+ days old).")).toBeVisible()
    expect(screen.getByText("Release history")).toBeVisible()
  })

  it("reports the latest completed sample when all checks pass", () => {
    const health = fixture.health.map((_, index) => ({
      runId: 10 + index,
      observedAt: new Date(Date.UTC(2026, 11, 26 + index, 18)).toISOString().replace(".000Z", "Z"),
      checks: passed,
    }))
    const data = { ...fixture, health }
    validateDeploymentSnapshot(data)
    render(<DeploymentSnapshot data={data} />)
    expect(screen.getByText("Production checks passed on 7 of 7 days")).toBeVisible()
    expect(screen.getByText("Last pass").parentElement).toHaveTextContent("Jan 1, 2027, 18:00:00 UTC")
  })

  it("reports unavailable evidence without inferring missed samples or zero seconds", () => {
    const empty = { ...fixture, releases: [], health: [] }
    validateDeploymentSnapshot(empty)
    render(<DeploymentSnapshot data={empty} />)
    expect(screen.getByText("No release records available")).toBeVisible()
    expect(screen.getByText("Production checks unavailable")).toBeVisible()
    expect(screen.getByText("Last pass").parentElement).toHaveTextContent("Last pass Unavailable")
    expect(screen.queryByText(/Missed|0s/)).toBeNull()
  })

  it.each([
    ["private root field", data => { data.owner = "private" }],
    ["private release field", data => { data.releases[0].url = "private" }],
    ["private run field", data => { data.health[1].token = "private" }],
    ["private step field", data => { data.health[3].checks.log = "private" }],
    ["invalid timestamp", data => { data.snapshotAt = "2027-02-30T12:00:00Z" }],
    ["release outside the window", data => { data.releases[0].tag = "deploy-20270102T130000Z-aaaaaaa" }],
    ["wrong revision", data => { data.releases[0].sha = "b".repeat(40) }],
    ["unsafe run ID", data => { data.health[1].runId = "../other" }],
    ["duplicate run", data => { data.health[1].runId = 1 }],
    ["invalid duration", data => { data.releases[0].buildSeconds = -1 }],
    ["inverted durations", data => { data.releases[0].workflowSeconds = 0 }],
    ["missing day", data => { data.health.pop() }],
    ["wrong day", data => { data.health[1].observedAt = data.health[2].observedAt }],
    ["invalid step result", data => { data.health[3].checks.headers = "private" }],
    ["all checks skipped", data => {
      data.health[3].checks = { routes: "skipped", headers: "skipped", artifacts: "skipped" }
    }],
    ["success after failure", data => { data.health[6].checks.artifacts = "success" }],
  ])("rejects %s before publication", (_, mutate) => {
    const data = structuredClone(fixture)
    mutate(data)
    expect(() => validateDeploymentSnapshot(data)).toThrow("Invalid public deployment snapshot")
  })
})
