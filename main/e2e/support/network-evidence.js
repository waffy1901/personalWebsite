// Use page events so a stalled navigation needs no further browser calls at teardown.
function observeNetwork(page, baseURL) {
  const origin = new URL(baseURL).origin
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const requests = new Map()
  const milestones = {}

  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.origin !== origin || requests.size >= 64) return
    requests.set(request, {
      path: url.pathname.slice(0, 200),
      type: request.resourceType(),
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

  return () => ({
    elapsedMs: elapsed(),
    ...milestones,
    requests: [...requests.values()].filter((entry) =>
      entry.type === "document" || entry.state !== "finished" || entry.durationMs >= 1000
    ),
  })
}

module.exports = { observeNetwork }
