import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import { afterEach, expect, it, vi } from "vitest"

const require = createRequire(import.meta.url)
const config = require.resolve("../playwright.production.config.js")
const { errors } = require("@playwright/test")
const { createSmokeNavigation } = require("../e2e/support/network-evidence.js")
const baseURL = "https://preview.example"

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

function smokePage({ preview = "0", engine = "chromium" } = {}) {
  vi.stubEnv("PLAYWRIGHT_LOCAL_PREVIEW", preview)
  const frame = {}
  const page = Object.assign(new EventEmitter(), {
    goto: vi.fn(),
    close: vi.fn(),
    url: vi.fn(() => "about:blank"),
    isClosed: () => false,
    mainFrame: () => frame,
  })
  return { page, ...createSmokeNavigation(page, baseURL, engine) }
}

it("reports first-party document timing, failures and stalls without sensitive URL details", () => {
  const { page, snapshot } = smokePage()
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

it("forwards navigation options and the original document response", async () => {
  const { page, gotoInitial } = smokePage()
  const response = { status: () => 404 }
  const options = { waitUntil: "domcontentloaded" }
  page.goto.mockResolvedValue(response)
  expect(await gotoInitial("/missing/", options)).toBe(response)
  expect(page.goto).toHaveBeenCalledWith("/missing/", options)
  expect(page.close).not.toHaveBeenCalled()
})

function stalledPage(options = {}) {
  const { page, gotoInitial, snapshot } = smokePage(options)
  const error = options.error ?? new errors.TimeoutError("navigation timed out")
  const request = {
    url: () => `${baseURL}/?key=secret`,
    resourceType: () => "document",
    frame: page.mainFrame,
  }
  page.goto.mockImplementation(async () => {
    page.emit("request", request)
    throw error
  })
  return { page, request, error, gotoInitial, snapshot }
}

it("preserves redacted pending evidence and the original timeout when closing a blank page", async () => {
  const { page, request, error, gotoInitial, snapshot } = stalledPage()
  page.close.mockImplementation(async () => {
    page.emit("requestfailed", request)
    throw new Error("close failed")
  })
  await expect(gotoInitial("/?key=secret")).rejects.toBe(error)
  expect(page.close).toHaveBeenCalledTimes(1)
  expect(snapshot().requests).toMatchObject([{ path: "/", type: "document", state: "pending" }])
  expect(JSON.stringify(snapshot())).not.toContain("secret")
})

it.each([
  ["local preview", { preview: "1" }],
  ["WebKit", { engine: "webkit" }],
  ["a different error", { error: new Error("connection lost") }],
  ["a closed page", {}, (page) => { page.isClosed = () => true }],
  ["an already navigated page", {}, (page) => { page.url.mockReturnValueOnce(baseURL) }],
  ["a committed page", {}, (page) => { page.url.mockReturnValueOnce("about:blank").mockReturnValue(baseURL) }],
  ["an external request", {}, (_, request) => { request.url = () => "https://external.example/" }],
  ["a script", {}, (_, request) => { request.resourceType = () => "script" }],
  ["a child frame", {}, (_, request) => { request.frame = () => ({}) }],
  ["a failed request", {}, (page) => page.on("request", (req) => page.emit("requestfailed", req))],
  ["a pending response body", {}, (page) => page.on("request", (req) => {
    page.emit("response", { request: () => req, status: () => 200 })
  })],
])("skips early page close for %s", async (_, options, setup) => {
  const { page, request, error, gotoInitial } = stalledPage(options)
  setup?.(page, request)
  await expect(gotoInitial("/?key=secret")).rejects.toBe(error)
  expect(page.close).not.toHaveBeenCalled()
})
