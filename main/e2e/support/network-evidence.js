const { errors } = require("@playwright/test")

// Use page events so a stalled navigation needs no further browser calls at teardown.
function createSmokeNavigation(page, baseURL, browserEngine) {
  if (process.env.PLAYWRIGHT_LOCAL_PREVIEW === "1" || browserEngine !== "chromium") {
    return { gotoInitial: page.goto.bind(page) }
  }

  const origin = new URL(baseURL).origin
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const requests = new Map()
  const milestones = {}
  let firstDocument
  let timeoutEvidence

  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.origin !== origin || requests.size >= 64) return
    const type = request.resourceType()
    if (type === "document") firstDocument ??= request
    requests.set(request, {
      path: url.pathname.slice(0, 200),
      type,
      startMs: elapsed(),
      state: "pending",
    })
  })
  page.on("response", (response) => {
    const entry = requests.get(response.request())
    if (entry) {
      entry.status = response.status()
      entry.firstByteMs = elapsed() - entry.startMs
    }
  })
  page.on("requestfinished", (request) => {
    const entry = requests.get(request)
    if (entry) {
      entry.state = entry.status >= 400 ? "http-error" : "finished"
      entry.durationMs = elapsed() - entry.startMs
    }
  })
  page.on("requestfailed", (request) => {
    const entry = requests.get(request)
    if (entry) {
      entry.state = "failed"
      entry.durationMs = elapsed() - entry.startMs
    }
  })
  page.on("domcontentloaded", () => { milestones.domContentLoadedMs = elapsed() })
  page.on("load", () => { milestones.loadMs = elapsed() })

  const snapshot = () => timeoutEvidence ?? {
    elapsedMs: elapsed(),
    ...milestones,
    requests: [...requests.values()].filter((entry) =>
      entry.type === "document" || entry.state !== "finished" || entry.durationMs >= 1000
    ),
  }

  async function gotoInitial(url, options) {
    const initial = !firstDocument && page.url() === "about:blank"
    try {
      return await page.goto(url, options)
    } catch (error) {
      if (!initial || !(error instanceof errors.TimeoutError)) throw error
      const entry = requests.get(firstDocument)
      try {
        if (
          !page.isClosed() && page.url() === "about:blank" &&
          entry?.state === "pending" && entry.status === undefined &&
          firstDocument.frame() === page.mainFrame()
        ) {
          // Close before Playwright attempts failure captures on a blank page.
          // The close itself can mark the pending request failed.
          timeoutEvidence = structuredClone(snapshot())
          await page.close()
        }
      } catch {
        // An unavailable frame or failed close must not replace the navigation error.
      }
      throw error
    }
  }

  return { gotoInitial, snapshot }
}

module.exports = { createSmokeNavigation }
