import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { afterEach, expect, it, vi } from "vitest"

const require = createRequire(import.meta.url)
const config = require.resolve("../playwright.production.config.js")
const { observeNetwork } = require("../e2e/support/network-evidence.js")

afterEach(() => {
  vi.unstubAllEnvs()
  delete require.cache[config]
})

it.each([
  ["0", 10_000, "retain-on-first-failure"],
  ["1", 30_000, "on-first-retry"],
])("keeps CI retry and navigation settings scoped to preview=%s", (preview, navigationTimeout, trace) => {
  vi.stubEnv("CI", "true")
  vi.stubEnv("PLAYWRIGHT_LOCAL_PREVIEW", preview)
  expect(require(config)).toMatchObject({ retries: 1, use: { navigationTimeout, trace } })
})

it("reports first-party document timing, failures and stalls without sensitive URL details", () => {
  const page = new EventEmitter()
  const snapshot = observeNetwork(page, "https://preview.example")
  const request = (path, type = "script") => {
    const entry = {
      url: () => new URL(path, "https://user:secret@preview.example").href,
      resourceType: () => type,
    }
    page.emit("request", entry)
    return entry
  }
  const document = request("/projects/?key=secret", "document")
  page.emit("response", { request: () => document, status: () => 200 })
  page.emit("requestfinished", document)
  page.emit("domcontentloaded")
  request("/pending.js#secret")
  page.emit("requestfailed", request("/failed.js"))
  request("https://external.example/secret")

  const evidence = snapshot()
  expect(evidence.domContentLoadedMs).toEqual(expect.any(Number))
  expect(evidence.requests).toMatchObject([
    { path: "/projects/", status: 200, state: "finished", firstByteMs: expect.any(Number) },
    { path: "/pending.js", state: "pending" },
    { path: "/failed.js", state: "failed", durationMs: expect.any(Number) },
  ])
  expect(JSON.stringify(evidence)).not.toContain("secret")
})
