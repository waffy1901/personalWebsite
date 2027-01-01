const { setTimeout: delay } = require("node:timers/promises")
const {
  expect,
  telemetryGuardMarker,
  test,
} = require("./support/telemetry-safe-test")
const useLocalPreview = process.env.PLAYWRIGHT_LOCAL_PREVIEW === "1"

// This is an automated discovery and containment check. Unaided human reading
// within 60 seconds and conversion improvement remain separate evidence gaps.
async function expectContentContained(container, checkClippingAncestors = false) {
  const failures = await container.evaluate((element, checkClip) => {
    const bounds = element.getBoundingClientRect()
    const failures = []
    const contained = (rect) =>
      rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
      rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1

    // Closed details can still report layout rectangles in browser engines.
    // Only their first direct summary and its descendants remain visible;
    // inspect every ancestor so a nested disclosure cannot bypass its parent.
    const hiddenByClosedDetails = (node) => {
      for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor.tagName !== "DETAILS" || ancestor.open) continue
        const summary = Array.from(ancestor.children).find((child) => child.tagName === "SUMMARY")
        if (!summary?.contains(node)) return true
      }
      return false
    }

    for (const child of element.querySelectorAll("h1, h2, h3, h4, p, li, a, button, summary, img")) {
      if (hiddenByClosedDetails(child) || !child.getClientRects().length || child.closest('[aria-hidden="true"], .sr-only, [role="group"]')) continue
      if (!contained(child.getBoundingClientRect())) failures.push(child.textContent || child.tagName)
    }
    // Element boxes alone can miss text painting outside a clipped container.
    const walker = globalThis.document.createTreeWalker(element, globalThis.NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (!node.textContent.trim() || hiddenByClosedDetails(node.parentElement) || node.parentElement.closest('[aria-hidden="true"], .sr-only, [role="group"]')) continue
      const range = globalThis.document.createRange()
      range.selectNodeContents(node)
      let left = 0
      let right = globalThis.innerWidth
      if (checkClip) {
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          if (!["clip", "hidden", "auto", "scroll"].includes(globalThis.getComputedStyle(parent).overflowX)) continue
          const rect = parent.getBoundingClientRect()
          const clipLeft = rect.left + parent.clientLeft
          left = Math.max(left, clipLeft)
          right = Math.min(right, clipLeft + parent.clientWidth)
        }
      }
      for (const rect of range.getClientRects()) {
        if (!contained(rect) || (checkClip && (rect.left < left - 1 || rect.right > right + 1))) {
          failures.push(node.textContent.trim())
        }
      }
    }
    return failures
  }, checkClippingAncestors)
  expect(failures, "visible text and controls must fit their active container").toEqual([])
}

async function enlargeText(root) {
  await root.evaluate((element) => {
    // Enlarge text independently of spacing and images, like text-only zoom.
    const sizes = Array.from(element.querySelectorAll("*"), (child) =>
      [child, parseFloat(globalThis.getComputedStyle(child).fontSize)]
    )
    for (const [element, size] of sizes) element.style.fontSize = `${size * 2}px`
  })
}

const systemDiagrams = [
  ["/", "Autoscaling rollout", [
    "Traffic baseline", "Autoscaling policy", "Grafana", "Throughput", "CPU pressure", "Recovery",
  ]],
  ["/projects/", "CDC reconciliation", [
    "State datasets", "Python compare", "FastAPI stats", "React review", "Stakeholders", "Saved time",
  ]],
  ["/case-studies/legacy-deployment-recovery/", "Deployment Automation", [
    "Ownership gap", "Pipeline recovery", "Rotation readiness", "8", "0", "Java 1.8",
  ]],
  ["/case-studies/cdc-data-reconciliation/", "Full-Stack Data Systems", [
    "Data comparison", "API and storage", "Operational review", "5000+", "50", "25+",
  ]],
]

async function expectDiagramTextReadable(diagram) {
  const failures = await diagram.evaluate((figure) => {
    const failures = []
    for (const label of figure.querySelectorAll("p, figcaption")) {
      const text = label.textContent.trim()
      const card = label.closest(".mc-system-hub, .mc-system-node") ?? figure
      const range = globalThis.document.createRange()
      range.selectNodeContents(label)

      const bounds = card.getBoundingClientRect()
      const figureBounds = figure.getBoundingClientRect()
      const rects = Array.from(range.getClientRects()).filter((rect) => rect.width && rect.height)
      const scrollY = globalThis.scrollY
      if (!rects.length) failures.push(`${text}: missing text rectangles`)

      for (const rect of rects) {
        const left = Math.max(0, bounds.left, figureBounds.left)
        const right = Math.min(globalThis.innerWidth, bounds.right, figureBounds.right)
        if (rect.left < left - 1 || rect.right > right + 1 ||
            rect.top < Math.max(bounds.top, figureBounds.top) - 1 ||
            rect.bottom > Math.min(bounds.bottom, figureBounds.bottom) + 1) {
          failures.push(`${text}: outside its card or diagram`)
          break
        }

        // Bring each line below the sticky site header by moving only the
        // window, leaving any overflowing diagram ancestors in place.
        const documentY = scrollY + rect.top + rect.height / 2
        globalThis.scrollTo({ top: documentY - globalThis.innerHeight * 2 / 3, behavior: "instant" })
        const y = documentY - globalThis.scrollY
        const blockedPoints = [0.15, 0.5, 0.85].flatMap((fraction) => {
          const hit = globalThis.document.elementFromPoint(rect.left + rect.width * fraction, y)
          return label.contains(hit) ? [] : [hit?.tagName ?? "outside the viewport"]
        })
        if (blockedPoints.length) {
          failures.push(`${text}: text covered or clipped (${blockedPoints.join(", ")})`)
          break
        }
      }
    }
    return failures
  })
  expect(failures, "Every diagram label, detail and caption must paint inside its card without occlusion").toEqual([])
}

for (const width of [320, 390, 640, 768, 1024, 1440]) {
  for (const enlargement of ["none", "text-only", "root-font"]) {
    test(`system diagram text is readable at ${width}px with ${enlargement} enlargement`, { tag: "@layout" }, async ({ page, baseURL }, testInfo) => {
      test.skip(!useLocalPreview, "System diagram layout checks run only against the isolated loopback build")
      test.skip(testInfo.project.metadata.viewportClass !== "desktop", "Explicit width profiles run once per browser engine")
      expect(new URL(baseURL).hostname).toBe("127.0.0.1")
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (new URL(request.url()).origin === baseURL && ["GET", "HEAD"].includes(request.method())) await route.fallback()
        else await route.abort("blockedbyclient")
      })
      await page.setViewportSize({ width, height: 1000 })
      await page.emulateMedia({ reducedMotion: "reduce" })

      for (const [route, hubLabel, nodeLabels] of systemDiagrams) {
        await test.step(route, async () => {
          await page.goto(route, { waitUntil: "domcontentloaded" })
          const diagram = page.locator("figure.mc-system-diagram")
          const hub = diagram.locator(".mc-system-hub > p:last-child")
          await expect(diagram).toBeVisible()
          await expect(hub).toHaveText(hubLabel)
          await expect(diagram.locator(".mc-system-node > p:first-of-type")).toHaveText(nodeLabels)
          await page.evaluate(() => globalThis.document.fonts.ready)

          if (enlargement === "text-only") await enlargeText(diagram)
          if (enlargement === "root-font") {
            await page.evaluate(() => { globalThis.document.documentElement.style.fontSize = "200%" })
            await expect(page.locator("html")).toHaveCSS("font-size", "32px")
          }

          await expectDiagramTextReadable(diagram)
          if (route === "/projects/" && width === 1024 && enlargement === "root-font") {
            const lines = await hub.evaluate((label) => {
              const range = globalThis.document.createRange()
              range.selectNodeContents(label)
              return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size
            })
            expect(lines, "At 1024px the featured card must leave enough room for both words of the hub title").toBeLessThanOrEqual(2)
          }
        })
      }
    })
  }
}

async function expectProofTextWithinClippingPanel(proof, panelSelector) {
  const geometry = await proof.evaluate((element, expectedPanelSelector) => {
    let panel = element.parentElement
    while (panel) {
      const style = globalThis.getComputedStyle(panel)
      if ([style.overflowX, style.overflowY].some((overflow) => ["hidden", "clip"].includes(overflow))) break
      panel = panel.parentElement
    }
    if (!panel) return null
    const bounds = panel.getBoundingClientRect()
    const range = globalThis.document.createRange()
    range.selectNodeContents(element)
    const rects = Array.from(range.getClientRects())
    return {
      matchesExpectedPanel: panel.matches(expectedPanelSelector),
      paintedRects: rects.length,
      overflow: Math.max(0, ...rects.flatMap((rect) => [
        bounds.left - rect.left, rect.right - bounds.right,
        bounds.top - rect.top, rect.bottom - bounds.bottom,
      ])),
    }
  }, panelSelector)
  expect(geometry, "Proof text should have a clipping ancestor").not.toBeNull()
  expect(geometry.matchesExpectedPanel, "Check the actual clipping panel, including Home's PresentationPanel").toBe(true)
  expect(geometry.paintedRects, "Proof text should paint readable lines before interaction").toBeGreaterThan(0)
  expect(geometry.overflow, `Proof text must remain inside its clipping panel: ${await proof.textContent()}`).toBeLessThanOrEqual(1)
}

for (const width of [320, 390]) {
  test(`new proof text stays within clipping panels at ${width}px / 200% root font`, { tag: "@layout" }, async ({ page }, testInfo) => {
    test.skip(!useLocalPreview, "Root-font proof checks run only against the isolated loopback build")
    test.skip(testInfo.project.metadata.viewportClass !== "desktop", "Explicit width profiles run once per browser engine")
    await page.setViewportSize({ width, height: 1000 })
    await page.emulateMedia({ reducedMotion: "reduce" })

    // Root-font enlargement also grows rem padding. Keep this focused on the
    // added proof text; existing badge/control/detail clipping is issue 242.
    for (const route of ["/", "/experience/", "/projects/"]) {
      await page.goto(route, { waitUntil: "domcontentloaded" })
      const highlights = page.getByRole("list", { name: "Recent engineering outcomes" })
      const buttons = page.locator('button[aria-label^="View details for "]')
      if (route === "/projects/") await expect(buttons).toHaveCount(4)
      else await expect(highlights).toBeVisible()
      await page.evaluate(() => globalThis.document.fonts.ready)
      await page.evaluate(() => globalThis.document.documentElement.style.setProperty("font-size", "200%", "important"))
      await expect(page.locator("html")).toHaveCSS("font-size", "32px")

      if (route !== "/projects/") {
        const proof = highlights.locator("li > span:last-child")
        await expect(proof).toHaveCount(3)
        for (let index = 0; index < 3; index += 1) {
          await expectProofTextWithinClippingPanel(proof.nth(index), ".mc-presentation-panel")
        }
        if (route === "/experience/") await expect(page.locator("details").first()).not.toHaveAttribute("open")
      } else {
        for (let index = 0; index < await buttons.count(); index += 1) {
          const button = buttons.nth(index)
          await expect(button).toHaveAttribute("aria-expanded", "false")
          const face = button.locator("xpath=ancestor::article").locator('[aria-hidden="false"]').first()
          const proof = face.locator(":scope > p")
          await expect(proof).toHaveCount(2)
          for (let proofIndex = 0; proofIndex < 2; proofIndex += 1) {
            await expectProofTextWithinClippingPanel(proof.nth(proofIndex), '[aria-hidden="false"]')
          }
        }
      }
    }
  })
}

async function cardLogoGeometry(card) {
  return card.evaluate((element) => {
    const cardBounds = element.getBoundingClientRect()
    const buttonBounds = element.querySelector('button[aria-label^="View details for "], summary').getBoundingClientRect()
    const image = element.querySelector("picture img")
    const imageBounds = image.getBoundingClientRect()
    return {
      cardHeight: cardBounds.height,
      buttonTop: buttonBounds.top + globalThis.scrollY,
      imageWidth: imageBounds.width,
      imageHeight: imageBounds.height,
      loaded: image.complete && image.naturalWidth > 0,
    }
  })
}

for (const width of [320, 390]) {
  for (const route of ["/projects/", "/experience/"]) {
    test(`delayed card logos preserve geometry and normal-motion Details activation on ${route} at ${width}px`, { tag: "@layout" }, async ({ page }, testInfo) => {
      test.skip(!useLocalPreview, "Delayed-logo checks run only against the isolated loopback build")
      test.skip(testInfo.project.metadata.viewportClass !== "desktop", "Explicit width profiles run once per browser engine")
      await page.setViewportSize({ width, height: 1000 })
      await page.emulateMedia({ reducedMotion: "no-preference" })

      let releaseLogos
      let delayedLogos = 0
      const logoGate = new Promise((resolve) => { releaseLogos = resolve })
      await page.route(/\/assets\/(?:cdcLogo|nflDashboard|jobSearchLogo|discoveryServiceLogo|hdLogo)-[^/]+\.(?:webp|png)$/, async (requestRoute) => {
        delayedLogos += 1
        await logoGate
        await requestRoute.continue()
      })

      try {
        await page.goto(route, { waitUntil: "domcontentloaded" })
        const buttons = route === "/experience/"
          ? page.locator("summary").filter({ hasText: "Full accomplishments for Software Engineer II" })
          : page.locator('button[aria-label^="View details for "]')
        const cardCount = route === "/projects/" ? 4 : 1
        await expect(buttons).toHaveCount(cardCount)
        await page.evaluate(() => globalThis.document.fonts.ready)
        const cards = []
        const before = []
        for (let index = 0; index < cardCount; index += 1) {
          const button = buttons.nth(index)
          const card = button.locator("xpath=ancestor::article")
          await button.scrollIntoViewIfNeeded()
          cards.push(card)
          before.push(await cardLogoGeometry(card))
        }
        await expect.poll(() => delayedLogos).toBe(cardCount)
        for (const geometry of before) {
          expect(geometry.loaded, "Logo bytes should still be withheld during the initial measurement").toBe(false)
          expect(geometry.imageWidth, "The unloaded logo should reserve its width").toBeGreaterThan(0)
          expect(geometry.imageHeight, "The unloaded logo should reserve its height").toBeGreaterThan(0)
        }
        expect(await page.evaluate(() => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(false)
        if (route === "/projects/") await expect(cards[0].locator(":scope > div")).toHaveCSS("transition-duration", "0.5s")

        // Release image bytes between pointer down and up: a shifting button
        // previously discarded this activation in WebKit at narrow widths.
        await buttons.first().scrollIntoViewIfNeeded()
        const pressedBounds = await buttons.first().boundingBox()
        await page.mouse.move(pressedBounds.x + pressedBounds.width / 2, pressedBounds.y + pressedBounds.height / 2)
        await page.mouse.down()
        releaseLogos()
        for (const card of cards) {
          await expect.poll(() => card.locator("picture img").evaluate((image) => image.complete && image.naturalWidth > 0)).toBe(true)
        }
        await page.evaluate(() => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))))
        for (let index = 0; index < cardCount; index += 1) {
          const after = await cardLogoGeometry(cards[index])
          for (const metric of ["cardHeight", "buttonTop", "imageWidth", "imageHeight"]) {
            expect(Math.abs(after[metric] - before[index][metric]), `${route} card ${index + 1} ${metric} should remain stable when its logo arrives`).toBeLessThan(1)
          }
        }
        const releasedBounds = await buttons.first().boundingBox()
        expect(Math.abs(releasedBounds.y - pressedBounds.y), "The pressed button should retain its viewport position").toBeLessThan(1)
        await page.mouse.up()

        for (let index = 0; index < cardCount; index += 1) {
          const button = buttons.nth(index)
          if (index > 0) await button.click()
          if (route === "/experience/") {
            await expect(cards[index].locator("details")).toHaveAttribute("open")
            await cards[index].getByRole("button", { name: "Collapse full accomplishments" }).click()
            await expect(cards[index].locator("details")).not.toHaveAttribute("open")
          } else {
            await expect(button).toHaveAttribute("aria-expanded", "true")
            await expect(cards[index].getByRole("region").getByRole("heading", { level: 3 })).toBeFocused()
            await cards[index].getByRole("button", { name: /^Back to summary for / }).click()
            await expect(button).toHaveAttribute("aria-expanded", "false")
          }
          await expect(button).toBeFocused()
        }
      } finally {
        releaseLogos()
        await page.mouse.up()
      }
    })
  }
}

for (const width of [320, 390, 640, 1024, 1440]) {
  for (const textScale of [1, 2]) {
    test(`visible outcomes remain discoverable and contained at ${width}px / ${textScale * 100}% text`, { tag: "@layout" }, async ({ page }, testInfo) => {
      test.skip(!useLocalPreview, "Issue 264 layout checks run only against the isolated loopback build")
      test.skip(testInfo.project.metadata.viewportClass !== "desktop", "Explicit width profiles run once per browser engine")
      await page.setViewportSize({ width, height: 1000 })
      await page.emulateMedia({ reducedMotion: "reduce" })

      const recentOutcomeProof = [
        "security and CI/CD modernization across 15 booking services",
        "daily order reconciliation on GKE and Cloud Spanner",
        "Led a four-person team, including myself, through validation and handoff",
        "AI-assisted payment triage across 7 applications; implemented a little over half of the tool",
      ]
      await page.goto("/", { waitUntil: "domcontentloaded" })
      const outcomes = page.getByRole("list", { name: "Recent engineering outcomes" })
      await expect(outcomes).toBeVisible()
      await page.evaluate(() => globalThis.document.fonts.ready)
      if (textScale === 2) await enlargeText(page.locator("body"))
      const impact = page.getByRole("region", { name: "Impact metrics", exact: true })
      const metrics = impact.locator(":scope > div")
      await expect(metrics).toHaveCount(4)
      for (const metric of await metrics.all()) await expectContentContained(metric)
      for (const proof of recentOutcomeProof) await expect(outcomes).toContainText(proof)
      const hero = outcomes.locator("xpath=ancestor::section[1]")
      await expect(hero).toContainText("Software Engineer II at The Home Depot")
      await expect(hero).toContainText("Software Engineer II | Backend & Platform Engineering")
      const identity = page.getByRole("banner").getByRole("link", {
        name: /^(?:WA )?Waffy Ahmed Software Engineer II Backend & Platform Engineering$/,
      })
      await expect(identity).toContainText("Software Engineer II")
      await expect(identity).toContainText("Backend & Platform Engineering")
      await expectContentContained(identity)
      await expectContentContained(hero)
      await expect(hero.getByRole("link", { name: "Download Resume" })).toBeVisible()
      await expect(hero.getByRole("link", { name: "Contact", exact: true })).toBeVisible()

      for (const route of ["/experience/", "/projects/"]) {
        await page.goto(route, { waitUntil: "domcontentloaded" })
        if (route === "/experience/") {
          const card = page.getByRole("article", { name: "Software Engineer II", exact: true })
          await expect(card).toBeVisible()
          await page.evaluate(() => globalThis.document.fonts.ready)
          if (textScale === 2) await enlargeText(page.locator("body"))
          await expectContentContained(card)
          const outcomes = card.getByRole("list", { name: "Recent engineering outcomes" })
          for (const proof of recentOutcomeProof) await expect(outcomes).toContainText(proof)
          const summary = card.locator("summary")
          await summary.click()
          await expect(card.locator("details")).toHaveAttribute("open")
          await expectContentContained(card)
          await expect(card.getByRole("region").getByRole("listitem")).toHaveCount(6)
          await card.getByRole("button", { name: "Collapse full accomplishments" }).click()
          await expect(summary).toBeFocused()
          await expect(card.locator("details")).not.toHaveAttribute("open")
          continue
        }
        const buttons = page.locator('button[aria-label^="View details for "]')
        await expect(buttons).toHaveCount(4)
        await page.evaluate(() => globalThis.document.fonts.ready)
        if (textScale === 2) await enlargeText(page.locator("body"))

        if (width >= 1024) {
          const supportingProjects = page.getByRole("region", { name: "Data and mobile applications" })
          const faces = supportingProjects.locator('.mc-project-flip > [aria-hidden="false"]')
          await expect(faces).toHaveCount(3)
          const heights = await faces.evaluateAll((elements) =>
            elements.map((element) => element.getBoundingClientRect().height)
          )
          expect(Math.max(...heights) - Math.min(...heights), "Supporting project panels should match heights").toBeLessThan(1)
        }

        for (let index = 0; index < await buttons.count(); index += 1) {
          const button = buttons.nth(index)
          const card = button.locator("xpath=ancestor::article")
          const face = card.locator('[aria-hidden="false"]').first()
          await expectContentContained(face)
          await expect(button).toBeVisible()
          const projectProof = [
            ["Automated infectious-disease case-count reconciliation", "Saved 5000+ hours"],
            ["Dashboard for comparing NFL teams", "10 completed seasons"],
            ["Android job-search support application", "Fetches Adzuna jobs"],
            ["Campus event discovery and registration", "event capacities, details, and waitlists"],
          ][index]
          for (const proof of projectProof) await expect(face).toContainText(proof)
          await expect(card.getByRole("link", { name: "Source Code" })).toBeVisible()
          await button.click()
          const details = card.getByRole("region")
          await expect(details.getByRole("heading", { level: 3 })).toBeFocused()
          const group = card.getByRole("group")
          await expect(group).toHaveAttribute("tabindex", "0")
          if (textScale === 2) await enlargeText(group)
          await expectContentContained(details)
          await expect(button).toHaveAttribute("tabindex", "-1")
          await group.focus()
          await page.keyboard.press("End")
          const finalItem = group.locator("li").last()
          await expect.poll(async () => {
            const lastBounds = await finalItem.boundingBox()
            const groupBounds = await group.boundingBox()
            return lastBounds.y + lastBounds.height - (groupBounds.y + groupBounds.height)
          }, { message: "End should expose the final accomplishment or technical note" }).toBeLessThanOrEqual(1)
          await page.keyboard.press("Escape")
          await expect(button).toBeFocused()
          await expect(button).toHaveAttribute("aria-expanded", "false")
        }
      }
    })
  }
}

for (const [width, height, textScales, rootFont = false] of [
  [320, 1000, [2, 4]],
  [390, 1000, [2, 4]],
  [1440, 1000, [2, 4]],
  [1440, 750, [4]],
  [320, 900, [4], true],
  [390, 900, [4], true],
]) {
  const viewport = height === 1000 ? `${width}px` : `${width}x${height}px`
  for (const textScale of textScales) {
    test(`current-role disclosure stays readable at ${viewport} / ${textScale * 100}% ${rootFont ? "root font" : "text"}`, { tag: "@layout" }, async ({ page }, testInfo) => {
      test.skip(!useLocalPreview, "Disclosure layout checks use the isolated loopback build")
      test.skip(testInfo.project.metadata.viewportClass !== "desktop", "Explicit width profiles run once per browser engine")
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ reducedMotion: textScale === 4 ? "reduce" : "no-preference" })
      await page.goto("/experience/#recent-engineering-work", { waitUntil: "domcontentloaded" })
      const header = page.getByRole("banner")
      const card = page.getByRole("article", { name: "Software Engineer II", exact: true })
      await expect(card).toBeVisible()
      if (width === 1440) await expect(header).toHaveCSS("position", "sticky")
      await page.evaluate(() => globalThis.document.fonts.ready)
      await page.evaluate(({ scale, rootFont }) => {
        if (rootFont) {
          globalThis.document.documentElement.style.setProperty("font-size", `${scale * 100}%`, "important")
          return
        }
        const sizes = Array.from(globalThis.document.querySelectorAll("body *"), (element) =>
          [element, parseFloat(globalThis.getComputedStyle(element).fontSize)]
        )
        for (const [element, size] of sizes) element.style.fontSize = `${size * scale}px`
      }, { scale: textScale, rootFont })
      if (rootFont) await expect(page.locator("html")).toHaveCSS("font-size", "64px")
      const summary = card.locator("summary")
      const disclosure = card.locator("details")
      const expectSummaryUnobscured = async () => {
        await expect.poll(() => summary.evaluate((element) => {
          const bounds = element.getBoundingClientRect()
          if (bounds.top < 0 || bounds.bottom > globalThis.innerHeight) return false
          const x = bounds.left + bounds.width / 2
          // A focused summary can be inside the viewport but behind the header.
          // Check the first, middle and final lines against actual hit targets.
          return [bounds.top + 1, bounds.top + bounds.height / 2, bounds.bottom - 1].every((y) => {
            const target = globalThis.document.elementFromPoint(x, y)
            return target === element || element.contains(target)
          })
        }), { message: "Restored summary focus must remain visible and unobscured by the header" }).toBe(true)
      }
      const originalLocation = page.url()
      const originalHistoryLength = await page.evaluate(() => globalThis.history.length)
      await expect(disclosure).not.toHaveAttribute("open")
      await expect(card.getByRole("list", { name: "Recent engineering outcomes" }).getByRole("listitem")).toHaveCount(3)
      await expectContentContained(card, rootFont)
      if (rootFont) {
        for (const link of await card.getByRole("link").all()) await link.click({ trial: true })
        await summary.click({ trial: true })
      }
      await summary.focus()
      await page.keyboard.press("Enter")
      await expect(disclosure).toHaveAttribute("open")
      await expect(summary).toBeFocused()
      const details = card.getByRole("region", { name: "Full experience details" })
      await expect(details.getByRole("listitem")).toHaveCount(6)
      await expectContentContained(card, rootFont)
      if (rootFont) await details.getByRole("button", { name: /^Copy full/ }).click({ trial: true })
      expect(await details.evaluate((element) => {
        const style = globalThis.getComputedStyle(element)
        return { overflowY: style.overflowY, clipped: element.scrollHeight > element.clientHeight + 1 }
      })).toEqual({ overflowY: "visible", clipped: false })
      const collapse = card.getByRole("button", { name: "Collapse full accomplishments" })
      // Normal pointer actionability must succeed, including at 320px/400% text.
      await collapse.click()
      await expect(disclosure).not.toHaveAttribute("open")
      await expect(summary).toBeFocused()
      await expect(summary).toBeInViewport()
      await expectSummaryUnobscured()
      await page.keyboard.press("Space")
      await expect(disclosure).toHaveAttribute("open")
      await page.keyboard.press("Escape")
      await expect(disclosure).not.toHaveAttribute("open")
      await expect(summary).toBeFocused()
      await expectSummaryUnobscured()
      expect(page.url()).toBe(originalLocation)
      expect(await page.evaluate(() => globalThis.history.length)).toBe(originalHistoryLength)

      if (width === 1440 && textScale === 4) {
        await expect(header).toHaveCSS("position", "relative")
        await page.evaluate(() => {
          for (const element of globalThis.document.querySelectorAll("body *")) {
            element.style.removeProperty("font-size")
          }
        })
        await expect(header).toHaveCSS("position", "sticky")
      }
    })
  }
}

const canonicalRouteExpectations = [
  { path: "/", heading: "Waffy Ahmed" },
  { path: "/projects/", heading: "Practical builds for real workflows" },
  { path: "/experience/", heading: "Work Experience" },
  { path: "/case-studies/", heading: "Case studies" },
  {
    path: "/case-studies/kubernetes-autoscaling/",
    heading: "Kubernetes Autoscaling for Transaction-Critical Services",
  },
  {
    path: "/case-studies/legacy-deployment-recovery/",
    heading: "Legacy Deployment Recovery and Credential Rotation",
  },
  {
    path: "/case-studies/cdc-data-reconciliation/",
    heading: "CDC Data Reconciliation Platform",
  },
  { path: "/resume/", heading: "Resume" },
  { path: "/contact/", heading: "Let's connect" },
]

const delayedLazyRouteExpectations = [
  { path: "/projects/", heading: "Practical builds for real workflows", chunk: "Projects" },
  { path: "/experience/", heading: "Work Experience", chunk: "Experience" },
  { path: "/case-studies/", heading: "Case studies", chunk: "CaseStudies" },
  { path: "/resume/", heading: "Resume", chunk: "Resume" },
  { path: "/contact/", heading: "Let's connect", chunk: "Contact" },
]

function isExpectedAnalyticsCspError(message) {
  return (
    message.startsWith(
      "Connecting to 'https://stats.g.doubleclick.net/g/collect"
    ) &&
    message.includes(
      'violates the following Content Security Policy directive: "connect-src'
    ) &&
    message.endsWith("The action has been blocked.")
  )
}

function isExpectedProductionNotFoundResponse(response, siteOrigin) {
  return (
    !useLocalPreview &&
    response.request().resourceType() === "document" &&
    response.status() === 404 &&
    response.url() === new URL("/not-a-real-route/", siteOrigin).href
  )
}

function isExpectedProductionNotFoundConsoleError(message, page, siteOrigin) {
  const expectedNotFoundUrl = new URL("/not-a-real-route/", siteOrigin).href

  return (
    !useLocalPreview &&
    message.text() ===
      "Failed to load resource: the server responded with a status of 404 ()" &&
    page.url() === expectedNotFoundUrl &&
    message.location().url === expectedNotFoundUrl
  )
}

for (const profile of [
  { name: "desktop 1x", width: 1440, height: 1000, dpr: 1, source: "/resume-preview.webp" },
  { name: "desktop 2x", width: 1440, height: 1000, dpr: 2, source: "/resume-preview-1920.webp" },
  { name: "mobile 1x", width: 390, height: 844, dpr: 1, source: "/resume-preview-640.webp" },
  { name: "mobile 3x", width: 390, height: 844, dpr: 3, source: "/resume-preview.webp" },
]) {
  test.describe(`responsive resume ${profile.name}`, () => {
    test.use({ viewport: { width: profile.width, height: profile.height }, deviceScaleFactor: profile.dpr, isMobile: profile.width === 390, hasTouch: profile.width === 390 })
    test("selects a sharp source and preserves image space while it loads", async ({ page, gotoInitial }, testInfo) => {
      // Each profile sets its own viewport/DPR; don't duplicate across projects.
      test.skip(
        testInfo.project.metadata.viewportClass !== "desktop",
        "Explicit resume profiles run once per browser engine"
      )
      await page.addInitScript(() => {
        globalThis.__resumeLayoutShift = 0
        globalThis.__resumeLayoutShiftSupported =
          typeof PerformanceObserver !== "undefined" &&
          PerformanceObserver.supportedEntryTypes?.includes("layout-shift")
        if (!globalThis.__resumeLayoutShiftSupported) return
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput) globalThis.__resumeLayoutShift += entry.value
          }
        }).observe({ type: "layout-shift", buffered: true })
      })
      let releaseImage
      const imageGate = new Promise((resolve) => { releaseImage = resolve })
      await page.route("**/resume-preview*.webp", async (route) => {
        await imageGate
        await route.continue()
      })
      await gotoInitial("/resume/", { waitUntil: "domcontentloaded" })
      const preview = page.getByRole("img", { name: "Preview of Waffy Ahmed's resume" })
      await expect(preview).toBeVisible()
      await page.evaluate(() => globalThis.document.fonts.ready)
      await page.evaluate(() => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))))
      const before = await preview.boundingBox()
      // Scope this guard to image arrival, after the existing lazy route mounts.
      await page.evaluate(() => { globalThis.__resumeLayoutShift = 0 })
      releaseImage()
      await expect.poll(() => preview.evaluate((image) => image.complete && image.naturalWidth > 0)).toBe(true)
      await page.evaluate(() => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))))
      const metrics = await preview.evaluate((image) => ({
        source: new URL(image.currentSrc).pathname,
        width: image.getBoundingClientRect().width,
        height: image.getBoundingClientRect().height,
        top: image.getBoundingClientRect().top,
        overflow: globalThis.document.documentElement.scrollWidth > globalThis.innerWidth,
        cls: globalThis.__resumeLayoutShift,
        clsSupported: globalThis.__resumeLayoutShiftSupported,
      }))
      expect(metrics.source).toBe(profile.source)
      expect(metrics.width).toBeCloseTo(profile.width === 390 ? 306 : 882, 0)
      expect(metrics.overflow).toBe(false)
      expect(Math.abs(metrics.height - before.height)).toBeLessThan(1)
      expect(Math.abs(metrics.top - before.y)).toBeLessThan(1)
      if (testInfo.project.metadata.browserEngine === "chromium") {
        expect(
          metrics.clsSupported,
          "Chromium should expose layout-shift PerformanceObserver entries"
        ).toBe(true)
      }
      if (metrics.clsSupported) {
        expect(metrics.cls).toBeLessThan(0.001)
      } else {
        expect(testInfo.project.metadata.browserEngine).toBe("webkit")
        testInfo.annotations.push({
          type: "unsupported",
          description:
            "This WebKit runtime does not expose layout-shift PerformanceObserver entries; geometry assertions still ran.",
        })
      }
    })
  })
}

function monitorPage(page, baseURL) {
  const siteOrigin = new URL(baseURL).origin
  const pageErrors = []
  const consoleErrors = []
  const failedFirstPartyRequests = []
  const badFirstPartyResponses = []

  page.on("pageerror", (error) => {
    pageErrors.push(error.message)
  })
  page.on("console", (message) => {
    const text = message.text()

    if (
      message.type() === "error" &&
      !isExpectedAnalyticsCspError(text) &&
      !isExpectedProductionNotFoundConsoleError(message, page, siteOrigin)
    ) {
      consoleErrors.push(text)
    }
  })
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).origin === siteOrigin) {
      failedFirstPartyRequests.push(
        `${request.method()} ${request.url()}: ${request.failure()?.errorText || "failed"}`
      )
    }
  })
  page.on("response", (response) => {
    if (
      new URL(response.url()).origin === siteOrigin &&
      response.status() >= 400 &&
      !isExpectedProductionNotFoundResponse(response, siteOrigin)
    ) {
      badFirstPartyResponses.push(`${response.status()} ${response.url()}`)
    }
  })

  return {
    assertClean() {
      expect(pageErrors, "unexpected page errors").toEqual([])
      expect(consoleErrors, "unexpected console errors").toEqual([])
      expect(
        failedFirstPartyRequests,
        "failed first-party requests"
      ).toEqual([])
      expect(badFirstPartyResponses, "HTTP errors from first-party URLs").toEqual(
        []
      )
    },
  }
}

async function expectHydratedRoute(page, route) {
  expect(
    await page.evaluate(
      (guardMarker) => globalThis[guardMarker] === true,
      telemetryGuardMarker
    ),
    "automatic telemetry interception fixture should initialize before app code"
  ).toBe(true)
  await expect(
    page.getByRole("heading", { level: 1, name: route.heading })
  ).toBeVisible()
  await expect(
    page.locator("[data-route-ready]")
  ).toHaveAttribute("data-route-ready", route.path)
  await expect(
    page.getByRole("navigation", { name: "Primary navigation" })
  ).toBeVisible()
}

async function installWholeNavigationClsObserver(page) {
  await page.addInitScript(() => {
    const supported =
      typeof PerformanceObserver !== "undefined" &&
      PerformanceObserver.supportedEntryTypes?.includes("layout-shift")
    globalThis.__wholeNavigationCls = { supported, value: 0 }
    if (!supported) return

    let sessionValue = 0
    let sessionStartTime = 0
    let lastEntryTime = 0
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue

        const startsNewSession =
          sessionStartTime === 0 ||
          entry.startTime - lastEntryTime > 1000 ||
          entry.startTime - sessionStartTime > 5000
        if (startsNewSession) {
          sessionValue = entry.value
          sessionStartTime = entry.startTime
        } else {
          sessionValue += entry.value
        }
        lastEntryTime = entry.startTime
        globalThis.__wholeNavigationCls.value = Math.max(
          globalThis.__wholeNavigationCls.value,
          sessionValue
        )
      }
    }).observe({ type: "layout-shift", buffered: true })
  })
}

async function routeShellGeometry(page) {
  return page.locator("[data-route-shell]").evaluate((shell) => ({
    footerTop: shell.nextElementSibling?.getBoundingClientRect().top ?? -1,
    shellBottom: shell.getBoundingClientRect().bottom,
    viewportHeight: globalThis.innerHeight,
  }))
}

async function expectNoHorizontalOverflow(page) {
  const documentWidth = await page.evaluate(() => ({
    clientWidth: globalThis.document.documentElement.clientWidth,
    scrollWidth: globalThis.document.documentElement.scrollWidth,
  }))
  expect(documentWidth.scrollWidth).toBeLessThanOrEqual(
    documentWidth.clientWidth + 1
  )
}

const getViewportScrollY = (page) => page.evaluate(() => globalThis.scrollY)

const setViewportScrollY = (page, scrollY) =>
  page.evaluate((top) => {
    globalThis.scrollTo({ top, left: 0, behavior: "instant" })
  }, scrollY)

for (const route of delayedLazyRouteExpectations) {
  test(`${route.path} keeps the footer below the mobile viewport through lazy mount`, async ({
    page,
    gotoInitial,
  }, testInfo) => {
    test.skip(
      testInfo.project.metadata.viewportClass !== "mobile",
      "mobile viewport covers every affected lazy route; representative desktop checks run separately"
    )

    await installWholeNavigationClsObserver(page)
    let releaseChunk
    let chunkWasDelayed = false
    const chunkGate = new Promise((resolve) => { releaseChunk = resolve })
    await page.route("**/assets/*.js", async (requestRoute) => {
      const pathname = new URL(requestRoute.request().url()).pathname
      if (pathname.includes(`/assets/${route.chunk}-`)) {
        testInfo.annotations.push({ type: "delayed-script", description: pathname.slice(0, 200) })
        chunkWasDelayed = true
        await chunkGate
      }
      await requestRoute.continue()
    })

    try {
      await gotoInitial(route.path, { waitUntil: "domcontentloaded" })
      await expect(page.locator("[data-route-loading-fallback]")).toBeVisible()
      expect(chunkWasDelayed, `${route.chunk} lazy chunk should be delayed`).toBe(true)
      const fallbackGeometry = await routeShellGeometry(page)
      expect(fallbackGeometry.shellBottom).toBeGreaterThanOrEqual(
        fallbackGeometry.viewportHeight - 1
      )
      expect(fallbackGeometry.footerTop).toBeGreaterThanOrEqual(
        fallbackGeometry.viewportHeight - 1
      )
    } finally {
      releaseChunk()
    }

    await expectHydratedRoute(page, route)
    await page.evaluate(() => globalThis.document.fonts.ready)
    await page.evaluate(() => new Promise((resolve) =>
      globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))
    ))
    const mountedGeometry = await routeShellGeometry(page)
    expect(mountedGeometry.shellBottom).toBeGreaterThanOrEqual(
      mountedGeometry.viewportHeight - 1
    )
    expect(mountedGeometry.footerTop).toBeGreaterThanOrEqual(
      mountedGeometry.viewportHeight - 1
    )

    const cls = await page.evaluate(() => globalThis.__wholeNavigationCls)
    if (testInfo.project.metadata.browserEngine === "chromium") {
      expect(
        cls.supported,
        "Chromium should expose layout-shift PerformanceObserver entries"
      ).toBe(true)
      expect(cls.value).toBeLessThanOrEqual(0.1)
    } else {
      expect(testInfo.project.metadata.browserEngine).toBe("webkit")
      if (cls.supported) {
        expect(cls.value).toBeLessThanOrEqual(0.1)
      } else {
        testInfo.annotations.push({
          type: "unsupported",
          description:
            "This WebKit runtime does not expose layout-shift PerformanceObserver entries; fallback and mounted geometry assertions still ran.",
        })
      }
    }
  })
}

for (const route of canonicalRouteExpectations) {
  test(`${route.path} hydrates without horizontal overflow`, async ({
    page,
    gotoInitial,
    baseURL,
  }) => {
    const monitor = monitorPage(page, baseURL)

    await gotoInitial(route.path, { waitUntil: "domcontentloaded" })
    await expectHydratedRoute(page, route)
    await page.waitForLoadState("load")

    await expectNoHorizontalOverflow(page)
    monitor.assertClean()
  })
}

test("mobile keyboard navigation keeps every primary-nav focus ring visible", async ({
  page,
  gotoInitial,
  baseURL,
}, testInfo) => {
  test.skip(
    testInfo.project.metadata.viewportClass !== "mobile",
    "mobile viewport coverage only"
  )
  const usesMacWebKitTraversal =
    testInfo.project.metadata.browserEngine === "webkit" &&
    process.platform === "darwin"
  const focusTraversalKey = usesMacWebKitTraversal ? "Alt+Tab" : "Tab"
  testInfo.annotations.push({
    type: "keyboardTraversal",
    description: usesMacWebKitTraversal
      ? "Alt+Tab (macOS WebKit Option-Tab link traversal)"
      : "Tab",
  })

  const monitor = monitorPage(page, baseURL)

  await gotoInitial("/", { waitUntil: "domcontentloaded" })
  await expectHydratedRoute(page, canonicalRouteExpectations[0])

  const navigation = page.getByRole("navigation", {
    name: "Primary navigation",
  })
  const navLinks = navigation.getByRole("link")

  await expect(page.getByText("More ->", { exact: true })).toBeVisible()
  await expect(navLinks).toHaveCount(6)
  await expect(navLinks.first()).toHaveAttribute("aria-current", "page")
  await expect(navLinks.first()).toHaveClass(/active/)
  await page.keyboard.press(focusTraversalKey)
  await expect(
    page.getByRole("link", { name: "Skip to main content" })
  ).toBeFocused()
  await page.keyboard.press(focusTraversalKey)
  await expect(
    page.getByRole("link", {
      name: /^(?:WA )?Waffy Ahmed Software Engineer II Backend & Platform Engineering$/,
    })
  ).toBeFocused()
  await page.keyboard.press(focusTraversalKey)

  for (let index = 0; index < (await navLinks.count()); index += 1) {
    if (index > 0) {
      await page.keyboard.press(focusTraversalKey)
    }

    const focusedLink = navLinks.nth(index)
    await expect(focusedLink).toBeFocused()
    const bounds = await navigation.evaluate((nav) => {
      const link = nav.querySelector("a:focus")
      const navRect = nav.getBoundingClientRect()
      const linkRect = link?.getBoundingClientRect()

      return linkRect
        ? {
            navLeft: navRect.left,
            navRight: navRect.right,
            navTop: navRect.top,
            navBottom: navRect.bottom,
            linkLeft: linkRect.left,
            linkRight: linkRect.right,
            linkTop: linkRect.top,
            linkBottom: linkRect.bottom,
          }
        : null
    })

    expect(bounds, "a primary navigation link should retain focus").not.toBeNull()
    expect(bounds.linkLeft).toBeGreaterThanOrEqual(bounds.navLeft + 5)
    expect(bounds.linkRight).toBeLessThanOrEqual(bounds.navRight - 5)
    expect(bounds.linkTop).toBeGreaterThanOrEqual(bounds.navTop + 5)
    expect(bounds.linkBottom).toBeLessThanOrEqual(bounds.navBottom - 5)
  }

  await navLinks.nth(1).tap()
  await expect(page).toHaveURL(/\/projects\/$/)
  const projectsLink = page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name: "Projects" })
  await expect(projectsLink).toHaveAttribute("aria-current", "page")
  await expect(projectsLink).toHaveClass(/active/)
  await expectNoHorizontalOverflow(page)
  monitor.assertClean()
})

test("unknown route renders the target-aware 404 and returns home", async ({
  page,
  gotoInitial,
  baseURL,
}) => {
  const monitor = monitorPage(page, baseURL)

  const response = await gotoInitial("/not-a-real-route/", {
    waitUntil: "domcontentloaded",
  })

  expect(response?.status(), "unknown-route document response").toBe(
    useLocalPreview ? 200 : 404
  )

  if (useLocalPreview) {
    await expectHydratedRoute(page, {
      path: "/not-a-real-route/",
      heading: "Page not found",
    })
  } else {
    await expect(
      page.getByRole("heading", { level: 1, name: "Page not found" })
    ).toBeVisible()
  }

  await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
    "content",
    "noindex, nofollow"
  )
  await expectNoHorizontalOverflow(page)

  await page.getByRole("link", { name: "Go home" }).click()
  await expect(page).toHaveURL(/\/$/)
  await expectHydratedRoute(page, canonicalRouteExpectations[0])
  monitor.assertClean()
})

test("client navigation resets forward scroll and preserves history scroll restoration", async ({
  page,
  gotoInitial,
  baseURL,
}) => {
  const monitor = monitorPage(page, baseURL)
  const documentRequests = []
  const lazyScriptRequests = []

  page.on("request", (request) => {
    if (request.resourceType() === "document") {
      documentRequests.push(request.url())
    }
    if (
      request.resourceType() === "script" &&
      new URL(request.url()).origin === new URL(baseURL).origin
    ) {
      lazyScriptRequests.push(request.url())
    }
  })

  await gotoInitial("/", { waitUntil: "domcontentloaded" })
  await expect(
    page.getByRole("heading", { level: 1, name: "Waffy Ahmed" })
  ).toBeVisible()
  await setViewportScrollY(page, 600)
  await expect
    .poll(() => getViewportScrollY(page), {
      message: "Home route should be scrollable for history restoration",
    })
    .toBeGreaterThan(0)
  const sourceScrollY = await getViewportScrollY(page)
  lazyScriptRequests.length = 0

  const projectsLink = page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name: "Projects" })
  await projectsLink.focus()
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(/\/projects\/$/)
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Practical builds for real workflows",
    })
  ).toBeVisible()
  await expect.poll(() => getViewportScrollY(page)).toBe(0)
  await expect(page.locator("#main-content")).toBeFocused()
  await expect(page.locator("#main-content")).toHaveAttribute("tabindex", "-1")
  expect(
    lazyScriptRequests.some((url) => /\/assets\/.*\.js(?:\?|$)/.test(url)),
    "Projects navigation should load a first-party lazy JavaScript chunk"
  ).toBe(true)

  await setViewportScrollY(page, 300)
  await expect
    .poll(() => getViewportScrollY(page), {
      message: "Projects route should be scrollable for history restoration",
    })
    .toBeGreaterThan(0)
  const destinationScrollY = await getViewportScrollY(page)
  expect(destinationScrollY).not.toBe(sourceScrollY)

  await page.goBack()
  await expect(page).toHaveURL(/\/$/)
  await expect(
    page.getByRole("heading", { level: 1, name: "Waffy Ahmed" })
  ).toBeVisible()
  await expect.poll(() => getViewportScrollY(page)).toBe(sourceScrollY)

  await page.goForward()
  await expect(page).toHaveURL(/\/projects\/$/)
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Practical builds for real workflows",
    })
  ).toBeVisible()
  await expect.poll(() => getViewportScrollY(page)).toBe(destinationScrollY)
  expect(documentRequests).toHaveLength(1)
  monitor.assertClean()
})

async function expectProjectHeadingInView(heading) {
  await expect.poll(() => heading.evaluate((element) => {
    const { document, innerHeight } = globalThis
    const headerBottom = document.querySelector("header").getBoundingClientRect().bottom
    const range = document.createRange()
    range.selectNodeContents(element)
    const lines = Array.from(range.getClientRects())
    return {
      hasPaintedText: lines.length > 0,
      clippedLines: lines
        .filter((line) => line.top < headerBottom || line.bottom > innerHeight)
        .map(({ top, bottom }) => ({ top, bottom, headerBottom, viewportBottom: innerHeight })),
    }
  }), { message: "project heading should be fully visible below sticky navigation" }).toEqual({
    hasPaintedText: true,
    clippedLines: [],
  })
}

test("project detail links restore focus and selection across reload and history", async ({
  page,
  baseURL,
}) => {
  test.skip(!useLocalPreview, "Project detail links are verified against the loopback build")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.addInitScript(() => {
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new Error("Clipboard denied") } },
    })
  })
  const monitor = monitorPage(page, baseURL)
  const jobPath = "/projects/#job-search-aid"
  const campusPath = "/projects/#campus-discovery-service"
  const jobCard = page.locator("#job-search-aid")
  const jobHeading = jobCard.getByRole("heading", { name: "Job Search Aid details" })
  const jobDetails = jobCard.getByRole("button", { name: "View details for Job Search Aid" })
  const campusHeading = page.getByRole("heading", { name: "Campus Discovery Service details" })
  const campusDetails = page.getByRole("button", { name: "View details for Campus Discovery Service" })
  const copyButtons = page.getByRole("button", { name: /^Copy link to / })

  await page.goto(jobPath)
  await expect(jobHeading).toBeFocused()
  await expectProjectHeadingInView(jobHeading)
  await expect(jobCard.locator(":scope > div")).toHaveCSS("transform", "none")

  await page.reload()
  await expect(jobHeading).toBeFocused()
  await expectProjectHeadingInView(jobHeading)
  await jobCard.getByRole("button", { name: "Copy link to Job Search Aid" }).click()
  await expect(jobCard.getByRole("status")).toHaveText("Copy failed. Select the link and copy it manually.")
  const fallback = jobCard.getByRole("textbox", { name: "Link to Job Search Aid" })
  await expect(fallback).toHaveValue(new URL(jobPath, baseURL).href)
  await fallback.focus()
  expect(await fallback.evaluate((input) => input.value.slice(input.selectionStart, input.selectionEnd)))
    .toBe(new URL(jobPath, baseURL).href)
  await expectNoHorizontalOverflow(page)

  await campusDetails.click()
  await expect(page).toHaveURL(new URL(campusPath, baseURL).href)
  await expect(campusHeading).toBeFocused()
  await expect(copyButtons).toHaveCount(1)
  await expect(jobDetails).toHaveAttribute("aria-expanded", "false")

  await page.keyboard.press("Escape")
  await expect(page).toHaveURL(new URL("/projects/", baseURL).href)
  await expect(campusDetails).toBeFocused()
  await expect(copyButtons).toHaveCount(0)

  await page.goBack()
  await expect(campusHeading).toBeFocused()
  await expectProjectHeadingInView(campusHeading)
  await page.goBack()
  await expect(jobHeading).toBeFocused()
  await page.goForward()
  await expect(campusHeading).toBeFocused()
  await page.goForward()
  await expect(campusDetails).toBeFocused()
  await expect(copyButtons).toHaveCount(0)

  // Native fragment navigation does not assign React Router history keys.
  await page.evaluate(() => { globalThis.location.hash = "missing-project" })
  await expect(page).toHaveURL(/#missing-project$/)
  await expect(jobDetails).toBeVisible()
  await page.evaluate(() => { globalThis.location.hash = "job-search-aid" })
  await expect(jobHeading).toBeFocused()
  await expectNoHorizontalOverflow(page)

  await page.getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name: "Projects" }).click()
  await expect(page).toHaveURL(new URL("/projects/", baseURL).href)
  await expect(page.locator("#main-content")).toBeFocused()
  await expect.poll(() => getViewportScrollY(page)).toBe(0)
  await expect(copyButtons).toHaveCount(0)
  monitor.assertClean()
})

test("linked project heading stays in view on a short landscape screen", async ({ page, baseURL }, testInfo) => {
  test.skip(!useLocalPreview, "Project detail links are verified against the loopback build")
  test.skip(testInfo.project.metadata.viewportClass !== "desktop", "Explicit viewport runs once per browser engine")
  await page.setViewportSize({ width: 667, height: 375 })
  await page.emulateMedia({ reducedMotion: "no-preference" })
  const monitor = monitorPage(page, baseURL)
  await page.goto("/projects/#cdc-data-reconciliation")
  const card = page.locator("#cdc-data-reconciliation")
  const heading = card.getByRole("heading", { name: "CDC Data Reconciliation details" })
  await expect(card.locator(":focus")).toBeVisible()
  await card.locator(":scope > div").evaluate(async (flip) => {
    await Promise.all(flip.getAnimations().map((animation) => animation.finished))
  })
  await expectProjectHeadingInView(heading)
  await expect(heading).toBeFocused()
  monitor.assertClean()
})

test("linked project heading clears sticky navigation at 200% root font", async ({ page, baseURL }, testInfo) => {
  test.skip(!useLocalPreview, "Project detail links are verified against the loopback build")
  test.skip(testInfo.project.metadata.viewportClass !== "mobile", "Explicit viewport runs once per browser engine")
  await page.setViewportSize({ width: 320, height: 568 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  const monitor = monitorPage(page, baseURL)
  await page.goto("/projects/")
  const card = page.locator("#job-search-aid")
  const detailsButton = card.getByRole("button", { name: "View details for Job Search Aid" })
  await expect(detailsButton).toBeVisible()
  await page.evaluate(async () => {
    const { document, location } = globalThis
    await document.fonts.ready
    document.documentElement.style.setProperty("font-size", "200%", "important")
    location.hash = "job-search-aid"
  })
  await expect(page.locator("html")).toHaveCSS("font-size", "32px")
  const identity = page.getByRole("banner").getByRole("link", {
    name: "Waffy Ahmed Software Engineer II Backend & Platform Engineering",
    exact: true,
  })
  await expectContentContained(identity)
  await expectNoHorizontalOverflow(page)
  const heading = card.getByRole("heading", { name: "Job Search Aid details" })
  await expect(heading).toBeFocused()
  await expectProjectHeadingInView(heading)
  await page.keyboard.press("Escape")
  await expect(detailsButton).toBeFocused()
  await expect(page).toHaveURL(new URL("/projects/", baseURL).href)
  monitor.assertClean()
})

test("internal prototype link opens lazy project details and preserves keyboard controls", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(!useLocalPreview, "Project detail links are verified against the loopback build")
  if (testInfo.project.metadata.viewportClass === "mobile") {
    await page.setViewportSize({ width: 390, height: 600 })
  }
  const monitor = monitorPage(page, baseURL)
  await page.goto("/experience/")
  await page.getByRole("link", { name: "Explore the delivery prototype" }).click()
  await expect(page).toHaveURL(/\/projects\/#jira-to-gke-hackathon$/)
  const prototype = page.locator("#jira-to-gke-hackathon")
  const summary = prototype.locator("summary")
  const heading = prototype.getByRole("heading", { name: "Jira-to-GKE Delivery Prototype" })
  const ownership = prototype.getByRole("heading", { name: "Ownership" })
  await expect(ownership).toBeVisible()
  await expect(heading).toBeFocused()
  await expectProjectHeadingInView(heading)
  await expect(prototype.getByRole("button", { name: "Copy link to Jira-to-GKE Delivery Prototype" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page).toHaveURL(/\/projects\/$/)
  await expect(ownership).toHaveCount(0)
  await expect(summary).toBeFocused()
  await page.keyboard.press("Space")
  await expect(page).toHaveURL(/\/projects\/#jira-to-gke-hackathon$/)
  await expect(ownership).toBeVisible()
  await expect(heading).toBeFocused()
  await expectNoHorizontalOverflow(page)
  monitor.assertClean()
})

test("resume preview loads with real image dimensions", async ({ page, baseURL, gotoInitial }) => {
  const monitor = monitorPage(page, baseURL)

  await gotoInitial("/resume/", { waitUntil: "domcontentloaded" })
  const preview = page.getByRole("img", {
    name: "Preview of Waffy Ahmed's resume",
  })
  await expect(preview).toBeVisible()
  await expect
    .poll(() =>
      preview.evaluate((image) => ({
        complete: image.complete,
        naturalHeight: image.naturalHeight,
        naturalWidth: image.naturalWidth,
      }))
    )
    .toEqual({
      complete: true,
      naturalHeight: expect.any(Number),
      naturalWidth: expect.any(Number),
    })

  const dimensions = await preview.evaluate((image) => ({
    naturalHeight: image.naturalHeight,
    naturalWidth: image.naturalWidth,
  }))
  expect(dimensions.naturalWidth).toBeGreaterThan(0)
  expect(dimensions.naturalHeight).toBeGreaterThan(0)
  monitor.assertClean()
})

test("resume preview retains its PNG fallback when the source format is unsupported", async ({ page, baseURL, gotoInitial }) => {
  const monitor = monitorPage(page, baseURL)
  const preview = page.getByRole("img", { name: "Preview of Waffy Ahmed's resume" })
  // Simulate a slow image response on loopback so the preview can be visible
  // before the WebP finishes loading.
  if (useLocalPreview) {
    await page.route("**/resume-preview*.webp", async (route) => {
      await delay(150)
      await route.fallback()
    })
  }
  await gotoInitial("/resume/", { waitUntil: "domcontentloaded" })
  await expect(preview).toBeVisible()
  const previewState = () => preview.evaluate((image) => ({
    source: image.currentSrc ? new URL(image.currentSrc).pathname : "",
    // Browsers density-correct natural dimensions after picture reselection.
    loaded: image.complete && image.naturalWidth > 0 && image.naturalHeight > 0,
  }))

  // Changing the source type while the WebP is in flight cancels its request.
  await expect.poll(previewState).toEqual({
    source: expect.stringMatching(/^\/resume-preview(?:-\d+)?\.webp$/),
    loaded: true,
  })
  await preview.evaluate((image) => {
    image.closest("picture").querySelector("source").type = "image/unsupported-test-format"
  })
  await expect.poll(previewState).toEqual({ source: "/resume-preview.png", loaded: true })
  await expectNoHorizontalOverflow(page)
  monitor.assertClean()
})

test("contact form renders without submitting to Formspree", async ({
  page,
  gotoInitial,
  baseURL,
  externalRequests,
}) => {
  const monitor = monitorPage(page, baseURL)

  await gotoInitial("/contact/", { waitUntil: "domcontentloaded" })
  await expect(page.getByRole("heading", { name: "Contact Form" })).toBeVisible()
  await expect(page.locator("form")).toBeVisible()
  const contactFields = page.locator(".mc-field")
  await expect(contactFields).toHaveCount(4)
  expect(
    await contactFields.evaluateAll((fields) =>
      fields.map((field) => {
        const canvas = globalThis.document.createElement("canvas")
        canvas.width = 1
        canvas.height = 1
        const context = canvas.getContext("2d")

        context.fillStyle = globalThis.getComputedStyle(
          field,
          "::placeholder"
        ).color
        context.fillRect(0, 0, 1, 1)

        return Array.from(context.getImageData(0, 0, 1, 1).data)
      })
    )
  ).toEqual(Array.from({ length: 4 }, () => [144, 161, 185, 255]))
  expect(externalRequests.formspree).toEqual([])
  monitor.assertClean()
})
