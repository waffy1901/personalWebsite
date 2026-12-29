import React from "react"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  act,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { BrowserRouter, MemoryRouter } from "react-router"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SubmissionError } from "@formspree/core"
import { caseStudyReadingMinutes } from "../scripts/case-study-reading-time.mjs"
import App, { DelayedRoutePendingIndicator } from "./App.jsx"
import CaseStudyContent from "./components/CaseStudyContent.jsx"
import CaseStudyReadingTime from "./components/CaseStudyReadingTime.jsx"
import { caseStudies } from "./data/caseStudies.js"
import { recentCaseStudies } from "./data/recentCaseStudies.js"
import { currentRoleCaseStudyLinks, legacyDeploymentRecoverySeo } from "./data/caseStudySeo.js"
import { projects } from "./data/projects.js"
import { projectTechnicalNotes } from "./data/projectTechnicalNotes.js"
import { hackathonPrototype } from "./data/hackathonPrototype.js"
import { currentRoleEvidence, currentRoleHighlights, experiencePage, workExperiences } from "./data/experience.js"
import { currentRoleSummary } from "./data/currentRoleHighlights.js"
import { homeContent } from "./data/home.js"
import { publicPortfolio } from "./data/publicPortfolio.js"
import { portfolioUrls, resume, socialLinks } from "./data/profile.js"
import { resumeDocument } from "./data/resume.mjs"
import { currentEmployment, professionalIdentity } from "./data/siteIdentity.js"
import {
  defaultRouteMetadata,
  getRouteMetadata,
  routeMetadata,
  siteMetadata,
  sitemapRoutes,
  toCanonicalRoutePath,
  toCanonicalRouteUrl,
} from "./data/seo.js"

const curatedCaseStudySlugs = [
  "booking-security-cicd-recovery",
  "kubernetes-autoscaling",
  "production-order-reconciliation",
  "jfrog-oidc-adoption",
  "ai-assisted-payment-triage",
  "legacy-deployment-recovery",
  "cdc-data-reconciliation",
  "verified-deployment-pipeline",
]
const deferredCaseStudies = caseStudies.filter(({ narrativeDeferred }) => narrativeDeferred)

const formspreeSubmitMock = vi.hoisted(() =>
  vi.fn((event) => event?.preventDefault?.())
)
const formspreeMockState = vi.hoisted(() => ({
  current: {
    errors: null,
    submitting: false,
    succeeded: false,
  },
}))
const routePreloadMock = vi.hoisted(() => vi.fn(() => Promise.resolve()))
const prototypeDetailsLoadMock = vi.hoisted(() => vi.fn())

vi.mock("./components/HackathonPrototypeDetails.jsx", async (importOriginal) => {
  prototypeDetailsLoadMock()
  return importOriginal()
})

vi.mock("@formspree/react", async (importOriginal) => {
  const actual = await importOriginal()

  return {
    ...actual,
    useForm: () => [
      formspreeMockState.current,
      formspreeSubmitMock,
    ],
  }
})

vi.mock("./utils/routePrefetch.js", () => ({
  preloadRoute: routePreloadMock,
  createRouteIntentHandlers: (pathname) => ({
    onPointerEnter: () => routePreloadMock(pathname),
    onPointerDown: () => routePreloadMock(pathname),
    onFocus: () => routePreloadMock(pathname),
  }),
}))

const renderRoute = (route) =>
  render(
    <MemoryRouter initialEntries={[route]}>
      <App />
    </MemoryRouter>
  )

const renderBrowserRoute = (route) => {
  window.history.replaceState({}, "", route)

  return render(
    <BrowserRouter>
      <App />
    </BrowserRouter>
  )
}

const getAnalyticsCalls = () =>
  (window.dataLayer || []).map((call) => Array.from(call))

const getAnalyticsEvents = (eventName) =>
  getAnalyticsCalls().filter(
    ([command, trackedEventName]) =>
      command === "event" && trackedEventName === eventName
  )

const readJsonFile = (filePath) => JSON.parse(readFileSync(filePath, "utf8"))

const packageMajor = (packageJson, packageName) => {
  const rawVersion =
    packageJson.dependencies?.[packageName] ??
    packageJson.devDependencies?.[packageName] ??
    ""

  return rawVersion.match(/\d+/)?.[0]
}

const caseStudyMetricLabels = (caseStudy) =>
  caseStudy.metrics.map((metric) => `${metric.value} ${metric.label}`)

const clickWithoutNavigation = async (user, element) => {
  element.addEventListener("click", (event) => event.preventDefault(), {
    once: true,
  })
  await user.click(element)
}

const expectImagePolicy = (image, { loading, fetchPriority }) => {
  expect(image).toHaveAttribute("loading", loading)
  expect(image).toHaveAttribute("decoding", "async")

  if (fetchPriority) {
    expect(image).toHaveAttribute("fetchpriority", fetchPriority)
  }
}

const relativeLuminance = (hexColor) => {
  const normalized = hexColor.replace("#", "")
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(normalized.slice(offset, offset + 2), 16) / 255

    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4
  })

  return (0.2126 * channels[0]) + (0.7152 * channels[1]) + (0.0722 * channels[2])
}

const contrastRatio = (foreground, background) => {
  const lighter = Math.max(
    relativeLuminance(foreground),
    relativeLuminance(background)
  )
  const darker = Math.min(
    relativeLuminance(foreground),
    relativeLuminance(background)
  )

  return (lighter + 0.05) / (darker + 0.05)
}

const expectNormalTextContrast = (foreground, background) => {
  expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5)
}

beforeEach(() => {
  formspreeSubmitMock.mockClear()
  routePreloadMock.mockClear()
  prototypeDetailsLoadMock.mockClear()
  formspreeMockState.current = {
    errors: null,
    submitting: false,
    succeeded: false,
  }
  vi.stubEnv("VITE_FORMSPREE_KEY", "test-form-key")
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal("scrollTo", vi.fn())
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.getElementById("google-analytics-script")?.remove()
  delete window.__portfolioGaInitialized
  delete window.dataLayer
  delete window.gtag
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  window.history.replaceState({}, "", "/")
})

describe("App routes", () => {
  it("renders the home route", async () => {
    renderRoute("/")

    expect(
      await screen.findByRole("heading", { name: /waffy ahmed/i })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("link", { name: /download resume/i })
    ).toHaveAttribute("href", "/waffyAhmedResume.pdf")
    expect(
      screen.getByText(currentRoleSummary)
    ).toBeInTheDocument()
    expect(screen.getByText(professionalIdentity.headline)).toBeVisible()
    expect(screen.getByText("I build production systems that stay reliable under pressure.")).toBeVisible()
    const identityLink = screen.getByRole("banner").querySelector('a[href="/"]')
    expect(identityLink).toHaveTextContent(currentEmployment.currentTitle)
    expect(identityLink).toHaveTextContent(professionalIdentity.specialization)
    await waitFor(() => expect(document.title).toBe(siteMetadata.defaultTitle))
    for (const selector of ['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']) {
      expect(document.querySelector(selector)).toHaveAttribute("content", currentRoleSummary)
    }
    const profileImage = screen.getByRole("img", { name: /waffy ahmed/i })
    const profileWebpSource = profileImage
      .closest("picture")
      ?.querySelector('source[type="image/webp"]')

    expectImagePolicy(profileImage, {
      loading: "eager",
      fetchPriority: "high",
    })
    expect(profileImage).toHaveAttribute("width", "675")
    expect(profileImage).toHaveAttribute("height", "900")
    expect(profileWebpSource).toHaveAttribute(
      "srcset",
      expect.stringMatching(
        /profilePic-450\.webp 450w, .*profilePic-675\.webp 675w/
      )
    )
    expect(profileWebpSource).toHaveAttribute(
      "sizes",
      "(min-width: 1024px) 20.875rem, (min-width: 640px) 16.875rem, 12.875rem"
    )
  })

  it.each([true, false])("sets the portrait priority on the first render for desktop=%s", (desktop) => {
    const media = { matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    vi.stubGlobal("matchMedia", vi.fn(() => media))
    const { unmount } = renderRoute("/")
    const portrait = screen.getByRole("img", { name: /waffy ahmed/i })
    expectImagePolicy(portrait, {
      loading: desktop ? "eager" : "lazy",
      fetchPriority: desktop ? "high" : "auto",
    })
    expect(window.matchMedia).toHaveBeenCalledWith("(min-width: 1024px)")
    expect(media.addEventListener).toHaveBeenCalledWith("change", expect.any(Function))
    const notify = media.addEventListener.mock.calls[0][1]
    act(() => {
      media.matches = !desktop
      notify()
    })
    expectImagePolicy(portrait, {
      loading: desktop ? "lazy" : "eager",
      fetchPriority: desktop ? "auto" : "high",
    })
    expect(screen.getAllByRole("img", { name: /waffy ahmed/i })).toHaveLength(1)
    expect(screen.getByRole("img", { name: /waffy ahmed/i })).toBe(portrait)
    unmount()
    expect(media.removeEventListener).toHaveBeenCalledWith("change", notify)
  })

  it("keeps viewport priority and resize cleanup when matchMedia is unavailable", () => {
    vi.stubGlobal("matchMedia", undefined)
    vi.stubGlobal("innerWidth", 390)
    const removeListener = vi.spyOn(window, "removeEventListener")
    const { unmount } = renderRoute("/")
    const portrait = screen.getByRole("img", { name: /waffy ahmed/i })
    expectImagePolicy(portrait, { loading: "lazy", fetchPriority: "auto" })
    act(() => {
      window.innerWidth = 1280
      window.dispatchEvent(new Event("resize"))
    })
    expectImagePolicy(portrait, { loading: "eager", fetchPriority: "high" })
    unmount()
    expect(removeListener).toHaveBeenCalledWith("resize", expect.any(Function))
  })

  it("reserves the route shell through lazy route rendering", async () => {
    renderRoute("/projects")

    const routeShell = document.querySelector("[data-route-shell]")
    expect(routeShell).toHaveClass(
      "min-h-dvh",
      "flex-1",
      "overflow-auto"
    )

    await screen.findByRole("heading", {
      name: "Practical builds for real workflows",
    })
    expect(routeShell).toContainElement(
      document.querySelector('[data-route-ready="/projects"]')
    )
  })

  it("makes the skip link the first focusable control and moves focus to the route main", async () => {
    const user = userEvent.setup()
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })))
    renderRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    await user.tab()

    const skipLink = screen.getByRole("link", { name: /skip to main content/i })
    const main = screen.getByRole("main")

    expect(skipLink).toHaveFocus()
    expect(skipLink).toHaveClass("z-[60]", "focus:not-sr-only")
    expect(main).toHaveAttribute("id", "main-content")
    expect(main).toHaveAttribute("tabindex", "-1")

    await user.keyboard("{Enter}")

    expect(main).toHaveFocus()
  })

  it("keeps a mobile active nav link visible without scrolling the link itself", async () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    const originalScrollTo = HTMLElement.prototype.scrollTo
    const scrollIntoViewMock = vi.fn()
    const navScrollToMock = vi.fn()

    try {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: scrollIntoViewMock,
      })
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        configurable: true,
        value: navScrollToMock,
      })
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query) => ({
          matches: query === "(prefers-reduced-motion: reduce)",
        }))
      )
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function getBoundingClientRect() {
          if (this.getAttribute("aria-label") === "Primary navigation") {
            return { left: 0, right: 100 }
          }

          if (this.getAttribute("aria-current") === "page") {
            return { left: 110, right: 160 }
          }

          return { left: 0, right: 0 }
        }
      )

      renderRoute("/")
      await screen.findByRole("heading", { name: /waffy ahmed/i })

      expect(scrollIntoViewMock).not.toHaveBeenCalled()
      expect(navScrollToMock).toHaveBeenCalledWith({
        behavior: "auto",
        left: 66,
      })
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
          configurable: true,
          value: originalScrollIntoView,
        })
      } else {
        delete HTMLElement.prototype.scrollIntoView
      }

      if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", {
          configurable: true,
          value: originalScrollTo,
        })
      } else {
        delete HTMLElement.prototype.scrollTo
      }
    }
  })

  it("reveals focused mobile nav links with focus-ring clearance and keeps focus prefetch", async () => {
    const originalScrollTo = HTMLElement.prototype.scrollTo
    const navScrollToMock = vi.fn()

    try {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        configurable: true,
        value: navScrollToMock,
      })
      vi.stubGlobal(
        "matchMedia",
        vi.fn(() => ({ matches: false }))
      )
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function getBoundingClientRect() {
          if (this.getAttribute("aria-label") === "Primary navigation") {
            return { left: 0, right: 100 }
          }

          if (this.getAttribute("aria-current") === "page") {
            return { left: 20, right: 70 }
          }

          if (this.textContent === "Projects") {
            return { left: 112, right: 160 }
          }

          return { left: 20, right: 70 }
        }
      )

      renderRoute("/")
      const navigation = await screen.findByRole("navigation", {
        name: /primary navigation/i,
      })
      const projectsLink = within(navigation).getByRole("link", {
        name: /projects/i,
      })

      fireEvent.focus(projectsLink)

      expect(navScrollToMock).toHaveBeenCalledWith({
        behavior: "auto",
        left: 66,
      })
      expect(routePreloadMock).toHaveBeenCalledWith("/projects/")
    } finally {
      if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", {
          configurable: true,
          value: originalScrollTo,
        })
      } else {
        delete HTMLElement.prototype.scrollTo
      }
    }
  })

  it("does not scroll mobile links that already clear the focus ring or any desktop links", async () => {
    const originalScrollTo = HTMLElement.prototype.scrollTo
    const navScrollToMock = vi.fn()
    let isDesktop = false

    try {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        configurable: true,
        value: navScrollToMock,
      })
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query) => ({
          matches: query === "(min-width: 640px)" && isDesktop,
        }))
      )
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function getBoundingClientRect() {
          if (this.getAttribute("aria-label") === "Primary navigation") {
            return { left: 0, right: 100 }
          }

          if (this.textContent === "Resume") {
            return { left: 120, right: 180 }
          }

          return { left: 20, right: 80 }
        }
      )

      renderRoute("/")
      const navigation = await screen.findByRole("navigation", {
        name: /primary navigation/i,
      })
      fireEvent.focus(
        within(navigation).getByRole("link", { name: /projects/i })
      )
      expect(navScrollToMock).not.toHaveBeenCalled()

      isDesktop = true
      fireEvent.focus(
        within(navigation).getByRole("link", { name: /resume/i })
      )
      expect(navScrollToMock).not.toHaveBeenCalled()
    } finally {
      if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", {
          configurable: true,
          value: originalScrollTo,
        })
      } else {
        delete HTMLElement.prototype.scrollTo
      }
    }
  })

  it("keeps the skip target and site footer available after in-app navigation", async () => {
    const user = userEvent.setup()
    renderBrowserRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    const projectsLink = within(
      screen.getByRole("navigation", { name: /primary navigation/i })
    ).getByRole("link", { name: /projects/i })

    await user.click(projectsLink)
    await screen.findByRole("heading", {
      name: /practical builds for real workflows/i,
    })

    const main = screen.getByRole("main")
    const footer = screen.getByRole("contentinfo")

    expect(main).toHaveAttribute("id", "main-content")
    await waitFor(() => expect(main).toHaveFocus())
    expect(footer).toContainElement(screen.getByText(/created:/i))
    expect(main).not.toContainElement(footer)
  })

  it.each([
    { key: "{Enter}", name: "Enter" },
    { key: " ", name: "Space" },
  ])("preserves the ChatGPT footer handoff with $name activation", async ({ key }) => {
    const user = userEvent.setup()
    const openMock = vi.spyOn(window, "open").mockReturnValue(null)
    const clipboardWriteMock = vi.spyOn(navigator.clipboard, "writeText")
    renderRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    const footer = screen.getByRole("contentinfo")
    const chatgptButton = within(footer).getByRole("button", {
      name: "Summarize with ChatGPT",
    })

    expect(within(footer).getAllByRole("button")).toHaveLength(1)
    expect(footer.innerHTML).not.toMatch(/claude/i)
    expect(footer).toHaveTextContent(/created:\s*\S+/i)
    expect(footer).toHaveTextContent(/last updated:\s*\S+/i)
    expect(footer).toHaveTextContent(`© ${new Date().getFullYear()} Waffy Ahmed`)

    chatgptButton.focus()
    expect(chatgptButton).toHaveFocus()
    await user.keyboard(key)

    expect(openMock).toHaveBeenCalledExactlyOnceWith(
      `https://chat.openai.com/?q=${encodeURIComponent(`Summarize ${portfolioUrls.aiSummary}`)}`,
      "_blank",
      "noopener,noreferrer"
    )
    expect(clipboardWriteMock).not.toHaveBeenCalled()
  })

  it("keeps one main landmark and one h1 on every primary route", async () => {
    for (const route of [
      "/",
      "/resume",
      "/contact",
      "/case-studies",
      "/experience",
      "/projects",
    ]) {
      const view = renderRoute(route)

      await screen.findByRole("main")
      await waitFor(() =>
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
      )
      expect(screen.getAllByRole("main")).toHaveLength(1)
      expect(screen.getAllByRole("contentinfo")).toHaveLength(1)
      const footer = screen.getByRole("contentinfo")
      expect(within(footer).getAllByRole("button")).toHaveLength(1)
      expect(within(footer).getByRole("button", {
        name: "Summarize with ChatGPT",
      })).toBeInTheDocument()
      expect(footer.innerHTML).not.toMatch(/claude/i)

      view.unmount()
    }
  })

  it("preloads lazy routes when primary navigation shows intent", async () => {
    renderRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    const navigation = screen.getByRole("navigation", {
      name: /primary navigation/i,
    })
    const projectsLink = within(navigation).getByRole("link", {
      name: /projects/i,
    })

    expect(routePreloadMock).not.toHaveBeenCalled()

    fireEvent.pointerEnter(projectsLink)
    expect(routePreloadMock).toHaveBeenCalledWith("/projects/")

    routePreloadMock.mockClear()
  prototypeDetailsLoadMock.mockClear()
    fireEvent.focus(projectsLink)
    expect(routePreloadMock).toHaveBeenCalledWith("/projects/")
  })

  it("preloads internal case-study links only after pointer, press, or focus intent", async () => {
    const caseStudiesRender = renderRoute("/case-studies")

    const [caseStudyLink] = await screen.findAllByRole("link", { name: /read case study/i })
    fireEvent.pointerEnter(caseStudyLink)
    expect(routePreloadMock).toHaveBeenLastCalledWith(
      "/case-studies/booking-security-cicd-recovery/"
    )

    routePreloadMock.mockClear()
  prototypeDetailsLoadMock.mockClear()
    caseStudiesRender.unmount()
    renderRoute("/case-studies/kubernetes-autoscaling")
    const backLink = (await screen.findAllByRole("link", { name: /^case studies$/i }))
      .find((link) => link.className.includes("mb-5"))
    const relatedLink = screen.getByRole("link", { name: /view related experience/i })

    expect(backLink).toBeDefined()
    fireEvent.pointerDown(backLink)
    fireEvent.focus(relatedLink)
    expect(routePreloadMock).toHaveBeenNthCalledWith(1, "/case-studies/")
    expect(routePreloadMock).toHaveBeenNthCalledWith(2, "/experience/")
  })

  it("announces a pending route only after the transition remains pending", async () => {
    vi.useFakeTimers()
    const { rerender } = render(<DelayedRoutePendingIndicator pending />)

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(249)
    })
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(screen.getAllByRole("status")).toHaveLength(1)
    expect(screen.getByRole("status")).toHaveTextContent(/loading next page/i)

    rerender(<DelayedRoutePendingIndicator pending={false} />)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    vi.useRealTimers()
  })

  it("uses accessible shared contrast treatments on the home route", async () => {
    renderRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })

    expect(screen.getByText("Explore")).toHaveClass("mc-eyebrow")
    expect(
      screen.getByText("Production reliability case study", { selector: "span.inline-flex" })
    ).toHaveClass("text-[#FFB077]", "border-[#FFB077]/40")

    const stylesheet = readFileSync("src/index.css", "utf8")
    const eyebrowRule = stylesheet.match(/\.mc-eyebrow\s*\{[^}]+\}/)?.[0]

    expect(eyebrowRule).toContain("text-[#1D4ED8]")
    expectNormalTextContrast("#1D4ED8", "#E8EDF2")
    expectNormalTextContrast("#FFB077", "#10254A")
  })

  it("renders the projects route", async () => {
    renderRoute("/projects")

    expect(
      await screen.findByRole("heading", {
        name: /practical builds for real workflows/i,
      })
    ).toBeInTheDocument()
    expect(
      screen.getAllByRole("heading", { name: /cdc data reconciliation/i })
    ).not.toHaveLength(0)
    const projectLogo = document.querySelector(`img[src="${projects[0].logo}"]`)
    expectImagePolicy(projectLogo, {
      loading: "lazy",
    })
    expect(projectLogo.closest("picture")?.querySelector('source[type="image/webp"]')).toHaveAttribute(
      "srcset",
      projects[0].logoWebp
    )
  })

  it("renders the experience route", async () => {
    renderRoute("/experience")

    expect(
      await screen.findByRole("heading", { name: /work experience/i })
    ).toBeInTheDocument()
    expect(screen.getByText(experiencePage.description)).toBeVisible()
    expect(document.querySelector('meta[name="description"]')).toHaveAttribute(
      "content", getRouteMetadata("/experience").description
    )
  })

  it("leads the case-study library with booking recovery and autoscaling outcomes", async () => {
    renderRoute("/case-studies")

    expect(
      await screen.findByRole("heading", { level: 1, name: "Case studies" })
    ).toBeInTheDocument()
    const links = screen.getAllByRole("link", { name: /^read case study on /i })
    expect(links.map((link) => link.getAttribute("href"))).toEqual(
      curatedCaseStudySlugs.map((slug) => `/case-studies/${slug}/`)
    )
    const featured = within(screen.getByRole("region", { name: "Featured case studies" }))
    const [booking, autoscaling] = featured.getAllByRole("article")
    expect(featured.getAllByRole("article")).toHaveLength(2)
    expect(booking).toHaveAccessibleName("Booking Security and CI/CD Recovery")
    expect(booking).toHaveTextContent(/directly remediating 10 and assisting with five.*blocked for roughly 11 months/i)
    const reportedOutcomes = within(booking).getByRole("list", { name: "Owner-reported outcomes" })
    expect(reportedOutcomes).toHaveTextContent("unique critical/high CVE IDs removed from production workloads")
    expect(reportedOutcomes).toHaveTextContent("final build-gate pass")
    expect(autoscaling).toHaveAccessibleName("Kubernetes Autoscaling for Transaction-Critical Services")
    expect(autoscaling).toHaveTextContent("Horizontal Pod Autoscaling (HPA)")
    expect(autoscaling).toHaveTextContent("lower mean latency")
    expect(autoscaling).toHaveTextContent("fewer errors (reported)")
    expect(autoscaling).toHaveTextContent("weekly requests")

    const deploymentPipeline = within(screen.getByRole("article", { name: /verified deployment pipeline/i }))
    expect(deploymentPipeline.getByText("Personal project / 2026")).toBeVisible()
    expect(deploymentPipeline.queryByRole("list", { name: "Outcomes" })).not.toBeInTheDocument()
  })

  it("omits the reading estimate when no estimate is available", () => {
    const { container } = render(<CaseStudyReadingTime slug="missing" />)
    expect(container).toBeEmptyDOMElement()
  })

  it.each(caseStudies)("shows the same reading estimate for $slug on the card and detail page", async (study) => {
    const minutes = caseStudyReadingMinutes(study)
    const label = `About ${minutes} ${minutes === 1 ? "minute" : "minutes"} to read`
    renderRoute("/case-studies/")
    const card = await screen.findByRole("article", { name: study.title })
    expect(within(card).getByText(label)).toBeVisible()

    fireEvent.click(within(card).getByRole("link", { name: `Read case study on ${study.title}` }))
    const heading = await screen.findByRole("heading", { name: study.title, level: 1 })
    expect(within(heading.closest("header")).getByText(label)).toBeVisible()
  })

  it("reports booking production CVE removal separately from the final build-gate result", async () => {
    renderRoute("/case-studies/booking-security-cicd-recovery/")

    expect(await screen.findByText("unique critical/high CVE IDs removed from production workloads")).toBeVisible()
    expect(screen.getByText(/The owner reports 66 unique critical\/high CVE IDs removed from production workloads/))
      .toHaveTextContent(/16 code\/SAST findings.*separately reports a final 100% build-gate pass.*up from 33%/)
    expect(screen.getByText(/^owner-reported: 66 unique critical\/high CVE IDs removed from production workloads/)).toBeVisible()
  })

  it("renders a case study detail route", async () => {
    renderRoute("/case-studies/kubernetes-autoscaling")

    expect(
      await screen.findByRole("heading", {
        name: /kubernetes autoscaling for transaction-critical services/i,
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { name: /engineering path/i })
    ).toBeInTheDocument()
  })

  it.each(caseStudies)("links every $slug narrative heading exactly once from the contents and its permalink", async (study) => {
    const path = `/case-studies/${study.slug}/`
    renderRoute(path)
    const contents = await screen.findByRole("navigation", { name: "On this page" })
    const links = within(contents).getAllByRole("link")
    expect(links).toHaveLength(study.sections.length)
    study.sections.forEach(({ id, heading }, index) => {
      expect(id).toMatch(/^[a-z]+(?:-[a-z]+)*$/)
      const target = screen.getByRole("heading", { level: 2, name: heading })
      expect(target).toHaveAttribute("id", id)
      expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1)
      expect(links[index]).toHaveAccessibleName(heading)
      expect(links[index]).toHaveAttribute("href", `${path}#${id}`)
      expect(screen.getByRole("link", { name: `Permalink to ${heading}` })).toHaveAttribute("href", `${path}#${id}`)
    })
  })

  it("keeps the autoscaling decision URL and its illustrations through a heading edit and reorder", () => {
    const study = caseStudies.find(({ slug }) => slug === "kubernetes-autoscaling")
    const path = "/case-studies/kubernetes-autoscaling/#decision-and-tradeoff"
    const sections = study.sections.toReversed().map((section) =>
      section.id === "decision-and-tradeoff" ? { ...section, heading: "Capacity choices" } : section
    )
    render(
      <MemoryRouter initialEntries={[path]}>
        <CaseStudyContent caseStudy={{ ...study, sections }} />
      </MemoryRouter>
    )
    const heading = screen.getByRole("heading", { name: "Capacity choices" })
    expect(heading).toHaveAttribute("id", "decision-and-tradeoff")
    expect(screen.getByRole("link", { name: "Capacity choices" })).toHaveAttribute("href", path)
    expect(screen.getByRole("link", { name: "Permalink to Capacity choices" })).toHaveAttribute("href", path)
    const diagram = screen.getByRole("figure", { name: study.causalDiagram.title })
    expect(heading.closest("section").nextElementSibling).toBe(diagram)
    expect(diagram.nextElementSibling).toHaveTextContent(study.configurationExample.title)
  })

  it.each(["", "#", "#missing", "#case-study-flow", "#%E0%A4%A"])("ignores non-narrative case-study fragments %s", async (hash) => {
    renderRoute(`/case-studies/kubernetes-autoscaling/${hash}`)
    await screen.findByRole("navigation", { name: "On this page" })
    expect(document.body).toHaveFocus()
    expect(window.scrollTo).not.toHaveBeenCalled()
  })

  it.each(deferredCaseStudies)("renders the complete $slug story with an ordered diagram", async (caseStudy) => {
    renderRoute(`/case-studies/${caseStudy.slug}/`)
    expect(await screen.findByRole("heading", { name: caseStudy.title, level: 1 })).toBeInTheDocument()
    const snapshot = screen.queryByRole("region", { name: "Deployment snapshot" })
    if (caseStudy.slug === "verified-deployment-pipeline") {
      expect(snapshot).toBeVisible()
      expect(within(snapshot).getByRole("link", { name: "GitHub releases" })).toBeVisible()
      expect(within(snapshot).getByRole("link", { name: "Actions runs" })).toBeVisible()
    } else {
      expect(snapshot).not.toBeInTheDocument()
    }
    const sequence = screen.getByRole("list", { name: caseStudy.causalDiagram.sequenceLabel })
    expect(within(sequence).getAllByRole("listitem").map((step) => within(step).getByRole("heading").textContent)).toEqual(caseStudy.causalDiagram.steps.map((step) => step.title))
    if (caseStudy.configurationExample) {
      expect(screen.getByRole("heading", { name: caseStudy.configurationExample.title })).toBeInTheDocument()
      expect(screen.getByText(caseStudy.configurationExample.description)).toBeInTheDocument()
    }
    for (const section of caseStudy.sections) {
      expect(screen.getByRole("heading", { name: section.heading })).toBeInTheDocument()
      for (const paragraph of section.paragraphs) expect(screen.getByText(paragraph)).toBeInTheDocument()
      for (const { label, href } of section.sources ?? []) {
        expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", href)
      }
    }
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute("href", `https://waffy.dev/case-studies/${caseStudy.slug}/`)
    expect(document.title).toBe(`${caseStudy.title} | Waffy Ahmed`)
    for (const link of caseStudy.links) expect(screen.getByRole("link", { name: link.label })).toHaveAttribute("href", link.to ?? link.href)
  })

  it("navigates between deferred stories and an existing full story", async () => {
    const user = userEvent.setup()
    renderRoute("/case-studies/jfrog-oidc-adoption/")
    await screen.findByRole("heading", { name: recentCaseStudies[3].title })
    await user.click(screen.getByRole("link", { name: "Read booking release recovery" }))
    await screen.findByRole("heading", { name: recentCaseStudies[1].title })
    expect(screen.queryByRole("heading", { name: recentCaseStudies[3].title })).not.toBeInTheDocument()
    await user.click(screen.getByRole("link", { name: "Read legacy deployment recovery" }))
    await screen.findByRole("heading", { name: legacyDeploymentRecoverySeo.title })
    expect(screen.queryByRole("heading", { name: recentCaseStudies[1].title })).not.toBeInTheDocument()
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute("href", `https://waffy.dev/case-studies/${legacyDeploymentRecoverySeo.slug}/`)
  })

  it.each([
    ["booking-security-cicd-recovery", /alternative was to seek security exceptions/i],
    ["ai-assisted-payment-triage", /ask was to extend an existing skill\/router/i],
    ["jfrog-oidc-adoption", /alternative I considered was a service account and password with custom masking/i],
  ])("preserves the owner-confirmed decision context for %s", async (slug, context) => {
    renderRoute(`/case-studies/${slug}/`)
    expect(await screen.findByText(context)).toBeVisible()
    if (slug === "jfrog-oidc-adoption") {
      expect(screen.getByText(/first to adopt this approach within my engineering organization/i)).toHaveTextContent(/later engineer's migration PR review.*not a company-wide standard claim/)
    }
  })

  it.each(["/", "/experience/"])("offers all four recent stories from %s without replacing the HPA proof route", async (path) => {
    renderRoute(path)
    const navigation = await screen.findByRole("navigation", { name: "Recent SWE II case studies" })
    expect(within(navigation).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/case-studies/booking-security-cicd-recovery/",
      "/case-studies/production-order-reconciliation/",
      "/case-studies/jfrog-oidc-adoption/",
      "/case-studies/ai-assisted-payment-triage/",
    ])
    for (const item of currentRoleCaseStudyLinks) {
      expect(within(navigation).getByRole("link", { name: item.label })).toHaveAttribute("href", `/case-studies/${item.slug}/`)
    }
    if (path === "/") expect(screen.getByRole("link", { name: /read the kubernetes autoscaling case study/i })).toHaveAttribute("href", "/case-studies/kubernetes-autoscaling/")
  })

  it("explains the selected autoscaling tradeoff, failure mode, and evidence limits", async () => {
    renderRoute("/case-studies/kubernetes-autoscaling")
    await screen.findByRole("heading", { name: /ownership and validation/i })

    expect(screen.getByText(/failure mode was capacity exhaustion/)).toBeInTheDocument()
    expect(screen.getByText(/test-informed counterfactual, not proof/)).toBeInTheDocument()
    expect(screen.getByText(/at the cost of a larger and changing resource footprint/)).toBeInTheDocument()
    expect(screen.getByText(/does not isolate HPA as the sole cause/)).toBeInTheDocument()
    expect(screen.getByText(/exact dates and the error measure's denominator are not confirmed/)).toBeInTheDocument()
    expect(screen.getByText(/stabilization settings, rollback checks, or team handoff details/)).toBeInTheDocument()
    expect(screen.getByText(/minReplicas: 20\s+maxReplicas: 20/)).toBeInTheDocument()
    expect(screen.getByText(/minReplicas: 50\s+maxReplicas: 100/)).toBeInTheDocument()
    expect(screen.getByText(/not a deployable HPA manifest/)).toBeInTheDocument()
  })

  it("keeps the causal mechanism and named edges in semantic document order", async () => {
    renderRoute("/case-studies/kubernetes-autoscaling")
    const diagram = await screen.findByRole("figure", { name: /how bounded autoscaling changes capacity/i })
    const sequence = within(diagram).getByRole("list", { name: /autoscaling causal sequence/i })
    const steps = within(sequence).getAllByRole("listitem")
    expect(steps.map((step) => within(step).getByRole("heading").textContent)).toEqual([
      "Workload demand",
      "Resource signals",
      "HPA decision within bounds",
      "Service replicas",
      "Observed service behavior",
    ])
    const relationships = [
      "Demand creates resource pressure: Workload demand to Resource signals.",
      "Resource signals inform the replica decision: Resource signals to HPA decision within bounds.",
      "Replica bounds constrain capacity changes: HPA decision within bounds to Service replicas.",
      "Available capacity affects service behavior: Service replicas to Observed service behavior.",
    ]
    relationships.forEach((relationship, index) => {
      expect(within(steps[index]).getByText(relationship)).toBeInTheDocument()
    })
    expect(within(diagram).getByText(/does not identify the HPA metrics source/)).toBeInTheDocument()
    const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)
    const decisionIndex = headings.indexOf("Decision and tradeoff")
    expect(headings.slice(decisionIndex, decisionIndex + 4)).toEqual([
      "Decision and tradeoff",
      "How bounded autoscaling changes capacity",
      "Replica bounds illustration",
      "Outcome",
    ])
  })

  it.each(["legacy-deployment-recovery", "cdc-data-reconciliation"])("preserves the generic diagram for %s", async (slug) => {
    renderRoute(`/case-studies/${slug}`)
    await screen.findByRole("heading", { name: /engineering path/i })
    expect(screen.queryByRole("list", { name: /autoscaling causal sequence/i })).not.toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: /replica bounds illustration/i })).not.toBeInTheDocument()
    expect(screen.getByText("The writeup keeps system context, rollout path, and measured evidence in the same frame.")).toBeInTheDocument()
  })

  it("updates route-level SEO metadata", async () => {
    renderRoute("/case-studies/kubernetes-autoscaling")

    await waitFor(() =>
      expect(document.title).toBe(
        "Kubernetes Autoscaling for Transaction-Critical Services | Waffy Ahmed"
      )
    )
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://waffy.dev/case-studies/kubernetes-autoscaling/"
    )
    expect(document.querySelector('meta[property="og:title"]')).toHaveAttribute(
      "content",
      "Kubernetes Autoscaling for Transaction-Critical Services | Waffy Ahmed"
    )
    for (const selector of ['meta[property="og:image"]', 'meta[property="og:image:secure_url"]', 'meta[name="twitter:image"]']) {
      expect(document.querySelector(selector)).toHaveAttribute("content", "https://waffy.dev/og-image-v3.jpg")
    }
    expect(document.querySelector('meta[property="og:image:type"]')).toHaveAttribute("content", "image/jpeg")
  })

  it("preserves route-level SEO metadata on trailing-slash direct loads", async () => {
    renderRoute("/projects/")

    expect(
      await screen.findByRole("heading", {
        name: /practical builds for real workflows/i,
      })
    ).toBeInTheDocument()
    await waitFor(() =>
      expect(document.title).toBe("Projects | Waffy Ahmed")
    )
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://waffy.dev/projects/"
    )
    expect(document.querySelector('meta[name="robots"]')).toHaveAttribute(
      "content",
      "index, follow"
    )
  })

  it("keeps route lookup slashless while publishing one canonical trailing slash", () => {
    for (const route of routeMetadata) {
      expect(route.canonicalPath).toBe(toCanonicalRoutePath(route.path))
      expect(toCanonicalRoutePath(route.canonicalPath)).toBe(
        route.canonicalPath
      )

      if (route.path !== "/") {
        expect(getRouteMetadata(route.canonicalPath)).toBe(route)
      }
    }

    expect(getRouteMetadata("/missing-page/")).toBe(defaultRouteMetadata)
    expect(sitemapRoutes).toEqual(
      routeMetadata.map((route) => route.canonicalPath)
    )
    expect(toCanonicalRouteUrl("/projects///")).toBe(
      "https://waffy.dev/projects/"
    )
  })

  it("sends analytics page views when analytics is configured", async () => {
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderRoute("/projects/")

    await waitFor(() =>
      expect(document.getElementById("google-analytics-script")).toHaveAttribute(
        "src",
        "https://www.googletagmanager.com/gtag/js?id=G-TEST123"
      )
    )
    await waitFor(() =>
      expect(getAnalyticsCalls()).toEqual(
        expect.arrayContaining([
          ["config", "G-TEST123", { send_page_view: false }],
          [
            "event",
            "page_view",
            expect.objectContaining({
              page_path: "/projects/",
              send_to: "G-TEST123",
            }),
          ],
        ])
      )
    )
  })

  it("sends exactly one page view for an in-app navigation", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderBrowserRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    await waitFor(() => expect(getAnalyticsEvents("page_view")).toHaveLength(1))
    const projectsLink = within(
      screen.getByRole("navigation", { name: /primary navigation/i })
    ).getByRole("link", { name: /projects/i })

    await user.click(projectsLink)
    await screen.findByRole("heading", {
      name: /practical builds for real workflows/i,
    })
    await waitFor(() => expect(getAnalyticsEvents("page_view")).toHaveLength(2))
    expect(getAnalyticsEvents("page_view").map(([, , params]) => params.page_path)).toEqual([
      "/",
      "/projects/",
    ])
  })

  it("focuses case-study targets while preserving the query, canonical URL and single pathname-only page view", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    const path = "/case-studies/booking-security-cicd-recovery/"
    renderBrowserRoute(`${path}?source=review#decision-and-tradeoff`)
    const decision = await screen.findByRole("heading", { name: "Decision and tradeoff" })
    await waitFor(() => expect(decision).toHaveFocus())
    const contents = screen.getByRole("navigation", { name: "On this page" })
    await user.click(within(contents).getByRole("link", { name: "Verification and recovery" }))
    const verification = screen.getByRole("heading", { name: "Verification and recovery" })
    await waitFor(() => expect(verification).toHaveFocus())
    expect(window.location.search + window.location.hash).toBe("?source=review#verification-and-recovery")
    await user.tab()
    expect(screen.getByRole("link", { name: "Permalink to Verification and recovery" })).toHaveFocus()
    await user.keyboard("{Enter}")
    await waitFor(() => expect(verification).toHaveFocus())
    expect(window.scrollTo).not.toHaveBeenCalled()
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute("href", `https://waffy.dev${path}`)
    expect(getAnalyticsEvents("page_view")).toEqual([
      ["event", "page_view", expect.objectContaining({ page_path: path, page_location: `http://localhost:3000${path}` })],
    ])
    expect(getAnalyticsEvents("case_study_link_click")).toHaveLength(0)
  })

  it("resets scroll and focuses the route main for forward navigation", async () => {
    const user = userEvent.setup()
    const scrollToMock = vi.fn()
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    vi.stubGlobal("scrollTo", scrollToMock)
    renderBrowserRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    const projectsLink = within(
      screen.getByRole("navigation", { name: /primary navigation/i })
    ).getByRole("link", { name: /projects/i })

    await user.click(projectsLink)
    await screen.findByRole("heading", {
      name: /practical builds for real workflows/i,
    })

    const main = screen.getByRole("main")
    expect(main).toHaveAttribute("id", "main-content")
    expect(main).toHaveAttribute("tabindex", "-1")
    await waitFor(() =>
      expect(scrollToMock).toHaveBeenCalledWith({
        top: 0,
        left: 0,
        behavior: "instant",
      })
    )
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(main).toHaveFocus()
  })

  it("does not override scroll or focus during history navigation", async () => {
    const scrollToMock = vi.fn()
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    vi.stubGlobal("scrollTo", scrollToMock)
    renderBrowserRoute("/")

    await screen.findByRole("heading", { name: /waffy ahmed/i })
    scrollToMock.mockClear()
    focusSpy.mockClear()
    window.history.pushState(
      { key: "history-navigation", idx: 1 },
      "",
      "/projects/"
    )
    fireEvent.popState(window)

    await screen.findByRole("heading", {
      name: /practical builds for real workflows/i,
    })

    expect(scrollToMock).not.toHaveBeenCalled()
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it("excludes query strings and fragments from analytics page views", async () => {
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderBrowserRoute(
      "/projects/?email=alice%40example.com&token=reset-secret#access_token=fragment-secret"
    )

    await waitFor(() => expect(getAnalyticsEvents("page_view")).toHaveLength(1))

    const [[, , pageViewParams]] = getAnalyticsEvents("page_view")

    expect(pageViewParams).toEqual(
      expect.objectContaining({
        page_location: "http://localhost:3000/projects/",
        page_path: "/projects/",
        send_to: "G-TEST123",
      })
    )
    expect(JSON.stringify(pageViewParams)).not.toMatch(
      /alice|reset-secret|fragment-secret/
    )
  })

  it("shows the current employer and recent engineering outcomes beside the Home actions", async () => {
    renderRoute("/")
    await screen.findByRole("heading", { name: "Waffy Ahmed", level: 1 })

    expect(screen.getByText(/Software Engineer II at The Home Depot, focused on/)).toBeVisible()
    const outcomes = screen.getByRole("list", { name: "Recent engineering outcomes" })
    expect(within(outcomes).getAllByRole("listitem")).toHaveLength(3)
    expect(outcomes).toHaveTextContent(/security and CI\/CD modernization across 15 booking services/)
    expect(outcomes).toHaveTextContent(/productionized daily order reconciliation on GKE and Cloud Spanner/i)
    expect(outcomes).toHaveTextContent(/Led a four-person team, including myself.*7 applications.*implemented a little over half/i)
    expect(outcomes).not.toHaveTextContent(/201|33%|100%/)
    currentRoleHighlights.forEach((highlight) => expect(within(outcomes).getByText(highlight)).toBeVisible())
    const hero = outcomes.closest("section")
    expect(within(hero).getByRole("link", { name: "Download Resume" })).toHaveAttribute("href", resume.pdf)
    expect(within(hero).getByRole("link", { name: "Contact" })).toHaveAttribute("href", "/contact/")
  })

  it("shows four scoped engineering outcomes in the first Home impact band", async () => {
    renderRoute("/")
    const band = await screen.findByRole("region", { name: "Impact metrics" })
    const metrics = [...band.children]

    expect(metrics).toHaveLength(4)
    expect(metrics[0]).toHaveTextContent(/66.*unique critical\/high CVE IDs removed from production workloads.*about 15 booking services in 2026/)
    expect(metrics[1]).toHaveTextContent(/~2,200.*backlog items reprocessed.*October 2026 production order-reconciliation queue fix/)
    expect(metrics[2]).toHaveTextContent(/7.*payment applications in AI-assisted triage.*2026 handoff.*actively uses the tool/)
    expect(metrics[3]).toHaveTextContent(/40%.*lower mean latency.*121 ms to 72 ms.*2025 Kubernetes HPA rollout for one service/)
    expect(screen.getByRole("region", { name: "Kubernetes autoscaling metrics" })).toBeVisible()
  })

  it("opens current Experience from the Home hero and preloads on focus", async () => {
    const user = userEvent.setup()
    renderRoute("/")
    const proofLink = await screen.findByRole("link", { name: homeContent.proofLink })

    expect(proofLink).toHaveAttribute("href", "/experience/")
    expect(routePreloadMock).not.toHaveBeenCalled()
    fireEvent.focus(proofLink)
    expect(routePreloadMock).toHaveBeenLastCalledWith("/experience/")
    await user.click(proofLink)
    expect(await screen.findByRole("heading", { name: /work experience/i, level: 1 })).toBeVisible()
  })

  it("shows each project purpose, distinctive result or capability, and source before details open", async () => {
    renderRoute("/projects/")
    await screen.findByRole("heading", { name: /practical builds for real workflows/i })

    for (const project of projects.filter((item) => item.github)) {
      const card = screen.getByRole("article", { name: `${project.title} project` })
      expect(within(card).getByText(project.summary)).toBeVisible()
      expect(within(card).getByText(project.outcome)).toBeVisible()
      expect(within(card).getByRole("link", { name: "Source Code" })).toHaveAttribute("href", project.github)
      const dashboardLink = within(card).queryByRole("link", { name: "Live dashboard" })
      if (project.liveUrl) {
        expect(dashboardLink).toHaveAttribute("href", project.liveUrl)
        expect(dashboardLink).toHaveAttribute("target", "_blank")
      } else {
        expect(dashboardLink).not.toBeInTheDocument()
      }
      expect(within(card).getByRole("button", { name: `View details for ${project.title}` })).toHaveAttribute("aria-expanded", "false")
      expect(within(card).queryByRole("region")).not.toBeInTheDocument()
    }
    expect(screen.getByText("Saved 5000+ hours of manual reconciliation annually.")).toBeVisible()
    expect(screen.getByText("Fetches Adzuna jobs by preferred title, location, and search radius.")).toBeVisible()
    expect(screen.getByText("Gives students access to event capacities, details, and waitlists.")).toBeVisible()
  })

  it("separates the hackathon prototype's demonstrated result from intended scope", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderBrowserRoute("/projects/")
    const heading = await screen.findByRole("heading", { name: hackathonPrototype.title })
    const card = heading.closest("article")
    expect(card).toHaveAttribute("id", hackathonPrototype.id)
    expect(within(card).getByText(hackathonPrototype.status)).toBeVisible()
    expect(within(card).getByText(hackathonPrototype.outcome)).toBeVisible()
    expect(within(card).getByText(hackathonPrototype.reviewBoundary)).toBeVisible()
    expect(within(card).queryByRole("link", { name: "Source Code" })).not.toBeInTheDocument()
    expect(card.querySelector("img")).toBeNull()
    const disclosure = card.querySelector("details")
    const summary = card.querySelector("summary")
    expect(disclosure).not.toHaveAttribute("open")
    expect(prototypeDetailsLoadMock).not.toHaveBeenCalled()
    expect(within(card).queryByText(hackathonPrototype.limitations[0])).not.toBeInTheDocument()
    summary.focus()
    // JSDOM does not emulate native summary keyboard activation; browser QA covers it.
    await user.click(summary)
    expect(disclosure).toHaveAttribute("open")
    expect(window.location.hash).toBe(`#${hackathonPrototype.id}`)
    expect(await within(card).findByRole("heading", { name: "Ownership" })).toBeVisible()
    expect(prototypeDetailsLoadMock).toHaveBeenCalledTimes(1)
    for (const item of hackathonPrototype.limitations) expect(within(card).getByText(item)).toBeVisible()
    expect(within(card).getByRole("heading", { name: "Intended single-call workflow" })).toBeVisible()
    expect(card.querySelectorAll("ol > li")).toHaveLength(hackathonPrototype.intendedFlow.length)
    await waitFor(() => expect(getAnalyticsEvents("project_details_open")).toHaveLength(1))
    expect(getAnalyticsEvents("project_details_open")[0][2]).toEqual(expect.objectContaining({
      project_id: hackathonPrototype.id,
      project_title: hackathonPrototype.title,
      placement: "project_card",
    }))
    await user.click(summary)
    expect(disclosure).not.toHaveAttribute("open")
    expect(window.location.hash).toBe("")
    expect(summary).toHaveFocus()
    expect(getAnalyticsEvents("project_details_open")).toHaveLength(1)
    expect(getAnalyticsEvents("page_view")).toHaveLength(1)
  })

  it.each([
    ["Production incident response and recovery", "Production recovery", "production-recovery"],
    ["October hackathon: Jira-to-GKE Delivery Prototype", hackathonPrototype.title, hackathonPrototype.id],
  ])("opens the Home evidence link %s at its existing fragment", async (label, heading, targetId) => {
    const user = userEvent.setup()
    renderRoute("/")
    const navigation = await screen.findByRole("navigation", { name: "More recent engineering evidence" })
    await user.click(within(navigation).getByRole("link", { name: label }))
    expect(await screen.findByRole("heading", { name: heading, exact: true })).toBeVisible()
    expect(document.getElementById(targetId)).toBeVisible()
  })

  it("restores the prototype fragment on direct entry and Experience navigation", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    const scrollIntoViewMock = vi.fn()
    const original = HTMLElement.prototype.scrollIntoView
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoViewMock })
    try {
      const expectHeadingFocusedAndScrolled = async () => {
        const heading = screen.getByRole("heading", { name: hackathonPrototype.title })
        await waitFor(() => expect(heading).toHaveFocus())
        expect(scrollIntoViewMock.mock.contexts).toEqual([heading])
      }
      const view = renderRoute(hackathonPrototype.path)
      expect(await screen.findByRole("heading", { name: "Ownership" })).toBeVisible()
      await expectHeadingFocusedAndScrolled()
      view.unmount()
      scrollIntoViewMock.mockClear()
      renderRoute("/experience/")
      const link = await screen.findByRole("link", { name: "Explore the delivery prototype" })
      expect(link).toHaveAttribute("href", hackathonPrototype.path)
      await user.click(link)
      expect(await screen.findByRole("heading", { name: "Ownership" })).toBeVisible()
      await expectHeadingFocusedAndScrolled()
      expect(getAnalyticsEvents("project_details_open")).toHaveLength(0)
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: original })
      else delete HTMLElement.prototype.scrollIntoView
    }
  })

  it.each(projects.filter((project) => project.github))(
    "opens only $title from its project fragment",
    async ({ id, title, liveUrl }) => {
      vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
      renderBrowserRoute(`/projects/#${id}`)

      const details = await screen.findByRole("region", { name: `${title} details` })
      expect(details.closest("article")).toHaveAttribute("id", id)
      expect(screen.getAllByRole("button", { name: /^Back to summary for / })).toHaveLength(1)
      const heading = within(details).getByRole("heading", { name: `${title} details` })
      await waitFor(() => expect(heading).toHaveFocus())
      expect(await within(details).findByText(projectTechnicalNotes[id][0])).toBeVisible()
      if (liveUrl) {
        expect(within(details).getByRole("link", { name: "Live dashboard" })).toHaveAttribute("href", liveUrl)
      }
      expect(getAnalyticsEvents("project_details_open")).toHaveLength(0)
      expect(getAnalyticsEvents("page_view")).toHaveLength(1)
    }
  )

  it.each(["missing-project", "%E0%A4%A"])("keeps the projects index usable at #%s", async (fragment) => {
    renderRoute(`/projects/#${fragment}`)
    await screen.findByRole("heading", { name: /practical builds for real workflows/i })
    expect(screen.queryByRole("button", { name: /^Back to summary for / })).not.toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: /^View details for / })).toHaveLength(projects.filter((project) => project.github).length)
    expect(screen.getByText("Delivery flow, ownership, and limitations").closest("details")).not.toHaveAttribute("open")
  })

  it("preserves the project fragment through the uppercase redirect", async () => {
    renderBrowserRoute("/Projects/?ref=example#job-search-aid")
    expect(await screen.findByRole("region", { name: "Job Search Aid details" })).toBeVisible()
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      "/projects/?ref=example#job-search-aid"
    )
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute(
      "href", "https://waffy.dev/projects/"
    )
  })

  it("copies a canonical project link with keyboard activation and status feedback", async () => {
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, "writeText")
    renderBrowserRoute("/projects/?ref=example#job-search-aid")

    const details = await screen.findByRole("region", { name: "Job Search Aid details" })
    const heading = within(details).getByRole("heading", { name: "Job Search Aid details" })
    const notes = await within(details).findByRole("group", { name: "Job Search Aid technical details" })
    const back = within(details).getByRole("button", { name: "Back to summary for Job Search Aid" })
    const copy = within(details).getByRole("button", { name: "Copy link to Job Search Aid" })
    await waitFor(() => expect(heading).toHaveFocus())
    await user.tab()
    expect(notes).toHaveFocus()
    await user.tab()
    expect(back).toHaveFocus()
    await user.tab()
    expect(copy).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(writeText).toHaveBeenCalledExactlyOnceWith(`${window.location.origin}/projects/#job-search-aid`)
    expect(within(details).getByRole("status")).toHaveTextContent("Project link copied.")
    expect(window.location.search).toBe("?ref=example")
  })

  it.each(["denied", "unavailable"])("offers a selectable project link when clipboard access is %s", async (clipboard) => {
    const user = userEvent.setup()
    if (clipboard === "denied") {
      vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard denied"))
    } else {
      vi.spyOn(navigator, "clipboard", "get").mockReturnValue(undefined)
    }
    renderBrowserRoute("/projects#job-search-aid")

    const copy = await screen.findByRole("button", { name: "Copy link to Job Search Aid" })
    const heading = screen.getByRole("heading", { name: "Job Search Aid details" })
    await waitFor(() => expect(heading).toHaveFocus())
    await user.click(copy)

    const link = await screen.findByRole("textbox", { name: "Link to Job Search Aid" })
    expect(link).toHaveValue(`${window.location.origin}/projects/#job-search-aid`)
    expect(link).toHaveAttribute("readonly")
    expect(screen.getByRole("status")).toHaveTextContent("Copy failed.")
    await user.tab()
    expect(link).toHaveFocus()
    expect(link.selectionStart).toBe(0)
    expect(link.selectionEnd).toBe(link.value.length)
  })

  it("retains prototype claim qualifiers in generated discovery without a fabricated repository", () => {
    const portfolio = readJsonFile("public/portfolio.json")
    const project = portfolio.projects.find((item) => item.id === hackathonPrototype.id)
    expect(project).toMatchObject({
      status: hackathonPrototype.status,
      focusId: "ai-assisted-engineering",
      url: `https://waffy.dev${hackathonPrototype.path}`,
      demonstrated: hackathonPrototype.demonstrated,
      intendedFlow: hackathonPrototype.intendedFlow,
      reviewBoundary: hackathonPrototype.reviewBoundary,
      ownership: hackathonPrototype.ownership,
      limitations: hackathonPrototype.limitations,
    })
    expect(project.intendedFlow.map((step) => step.title)).toEqual([
      "Jira story",
      "Preflight and discovery",
      "Repository analysis and planning",
      "Implementation and source PR",
      "Docker build",
      "Google Artifact Registry publication",
      "GKE delivery validation",
      "Draft production PR",
    ])
    expect(project).not.toHaveProperty("source")
    const summary = readFileSync("public/ai-summary.txt", "utf8").replace(/\s+/g, " ")
    for (const item of hackathonPrototype.limitations) expect(summary).toContain(item)
    expect(summary).toContain("Intended wider workflow (not all demonstrated):")
    const readme = readFileSync("../README.md", "utf8")
    expect(readme).toContain(`[${hackathonPrototype.title}](https://waffy.dev${hackathonPrototype.path})`)
    expect(readme).not.toContain("](undefined)")
    expect(summary).not.toContain("Repository: undefined")
    expect(portfolio.contentLastReviewed).toBe(publicPortfolio.contentLastReviewed)
  })

  it("tracks project source and details interactions", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderBrowserRoute("/projects")

    await screen.findByRole("heading", {
      name: /practical builds for real workflows/i,
    })
    await waitFor(() =>
      expect(document.getElementById("google-analytics-script")).toBeInTheDocument()
    )

    const [sourceCodeLink] = screen.getAllByRole("link", {
      name: /source code/i,
    })
    expect(screen.queryByText(/details available/i)).not.toBeInTheDocument()
    expect(
      screen.getAllByRole("button", { name: /view details/i })
    ).toHaveLength(projects.filter((project) => project.github).length)
    const cdcCard = screen.getByRole("article", { name: "CDC Data Reconciliation project" })
    expect(cdcCard.querySelector('button[aria-label^="Back to summary for "]')).toHaveAttribute("tabindex", "-1")

    await clickWithoutNavigation(user, sourceCodeLink)
    await user.click(
      screen.getByRole("button", {
        name: /view details for cdc data reconciliation/i,
      })
    )

    await waitFor(() =>
      expect(
        screen.getByRole("heading", {
          name: "CDC Data Reconciliation details",
        })
      ).toHaveFocus()
    )
    expect(sourceCodeLink).toHaveAttribute("tabindex", "-1")
    expect(cdcCard.querySelector('button[aria-label^="View details for "]')).toHaveAttribute("tabindex", "-1")
    expect(window.location.pathname + window.location.hash).toBe("/projects#cdc-data-reconciliation")

    expect(getAnalyticsEvents("project_source_click")).toEqual([
      [
        "event",
        "project_source_click",
        expect.objectContaining({
          link_domain: "github.com",
          project_id: "cdc-data-reconciliation",
          send_to: "G-TEST123",
        }),
      ],
    ])
    expect(getAnalyticsEvents("project_details_open")).toEqual([
      [
        "event",
        "project_details_open",
        expect.objectContaining({
          project_id: "cdc-data-reconciliation",
          project_title: "CDC Data Reconciliation",
          send_to: "G-TEST123",
        }),
      ],
    ])

    await user.keyboard("{Escape}")

    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: /view details for cdc data reconciliation/i,
        })
      ).toHaveFocus()
    )
    expect(sourceCodeLink).toHaveAttribute("tabindex", "0")
    expect(window.location.hash).toBe("")
    expect(getAnalyticsEvents("page_view")).toHaveLength(1)
  })

  it("tracks resume and social link interactions", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderRoute("/")

    const downloadResumeLink = await screen.findByRole("link", {
      name: /download resume/i,
    })
    await waitFor(() =>
      expect(document.getElementById("google-analytics-script")).toBeInTheDocument()
    )

    await clickWithoutNavigation(user, downloadResumeLink)
    await clickWithoutNavigation(
      user,
      screen.getByRole("link", { name: /linkedin/i })
    )

    expect(getAnalyticsEvents("resume_download")).toEqual([
      [
        "event",
        "resume_download",
        expect.objectContaining({
          placement: "home_header",
          send_to: "G-TEST123",
        }),
      ],
    ])
    expect(getAnalyticsEvents("social_link_click")).toEqual([
      [
        "event",
        "social_link_click",
        expect.objectContaining({
          link_domain: "www.linkedin.com",
          placement: "home",
          social_platform: "linkedin",
          send_to: "G-TEST123",
        }),
      ],
    ])
  })

  it("tracks contact form submissions", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderRoute("/contact")

    const firstNameInput = await screen.findByLabelText(/first name/i)
    await waitFor(() =>
      expect(document.getElementById("google-analytics-script")).toBeInTheDocument()
    )

    await user.type(firstNameInput, "Waffy")
    await user.type(screen.getByLabelText(/last name/i), "Ahmed")
    await user.type(screen.getByLabelText(/email/i), "waffy@example.com")
    await user.type(screen.getByLabelText(/message/i), "Hello from the test.")
    await user.click(screen.getByRole("button", { name: /send message/i }))

    expect(getAnalyticsEvents("contact_form_submit")).toEqual([
      [
        "event",
        "contact_form_submit",
        expect.objectContaining({
          placement: "contact_form",
          send_to: "G-TEST123",
        }),
      ],
    ])
    expect(formspreeSubmitMock).toHaveBeenCalledTimes(1)
  })

  it("blocks honeypot-filled contact form submissions", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderRoute("/contact")

    const firstNameInput = await screen.findByLabelText(/first name/i)
    await waitFor(() =>
      expect(document.getElementById("google-analytics-script")).toBeInTheDocument()
    )

    await user.type(firstNameInput, "Waffy")
    await user.type(screen.getByLabelText(/last name/i), "Ahmed")
    await user.type(screen.getByLabelText(/email/i), "waffy@example.com")
    await user.type(
      screen.getByLabelText(/message/i),
      "Hello from a real visitor."
    )
    fireEvent.change(document.querySelector('input[name="_gotcha"]'), {
      target: { value: "Acme" },
    })
    await user.click(screen.getByRole("button", { name: /send message/i }))

    expect(formspreeSubmitMock).not.toHaveBeenCalled()
    expect(getAnalyticsEvents("contact_form_submit")).toEqual([])
  })

  it("announces and focuses successful contact submissions", async () => {
    formspreeMockState.current = {
      errors: null,
      submitting: false,
      succeeded: true,
    }
    renderRoute("/contact")

    await screen.findByText(/thank you for your message/i)
    const successStatus = screen.getByRole("status")

    expect(successStatus).toHaveAttribute("aria-live", "polite")
    expect(successStatus).toHaveAttribute("aria-atomic", "true")
    expect(successStatus).toHaveAttribute("tabindex", "-1")
    expect(successStatus).toHaveTextContent(/thank you for your message/i)
    await waitFor(() => expect(successStatus).toHaveFocus())
  })

  it("renders and focuses general contact failures with canonical email recovery", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    formspreeMockState.current = {
      errors: new SubmissionError({ message: "Submission failed" }),
      submitting: false,
      succeeded: false,
    }
    renderRoute("/contact")

    const submissionAlert = await screen.findByRole("alert")
    const recoveryLink = screen.getByRole("link", { name: /open an email draft/i })

    expect(submissionAlert).toHaveTextContent(/message could not be sent/i)
    expect(submissionAlert).toHaveTextContent(/try again, or email me directly/i)
    expect(submissionAlert).toHaveAttribute("tabindex", "-1")
    expect(recoveryLink).toHaveAttribute("href", socialLinks.find((link) => link.id === "email").href)
    expect(screen.getByLabelText(/first name/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/last name/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/^email$/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/message/i)).not.toHaveAttribute("aria-invalid")
    await waitFor(() => expect(submissionAlert).toHaveFocus())

    await waitFor(() =>
      expect(document.getElementById("google-analytics-script")).toBeInTheDocument()
    )
    await clickWithoutNavigation(user, recoveryLink)
    expect(getAnalyticsEvents("contact_email_click")).toEqual([
      [
        "event",
        "contact_email_click",
        expect.objectContaining({
          link_url: "mailto:waffyahmed@gmail.com",
          placement: "contact_form_error_recovery",
          send_to: "G-TEST123",
        }),
      ],
    ])
  })

  it("associates Formspree field errors with every visible contact control", async () => {
    formspreeMockState.current = {
      errors: new SubmissionError(
        { field: "firstName", message: "Enter your first name." },
        { field: "lastName", message: "Enter your last name." },
        { field: "email", message: "Use a valid email address." },
        { field: "message", message: "Add a little more detail." }
      ),
      submitting: false,
      succeeded: false,
    }
    renderRoute("/contact")

    const submissionAlert = await screen.findByRole("alert")
    const fields = [
      ["first name", "firstName-error", "First name Enter your first name."],
      ["last name", "lastName-error", "Last name Enter your last name."],
      ["^email$", "email-error", "Email Use a valid email address."],
      ["message", "message-error", "Message Add a little more detail."],
    ]

    expect(submissionAlert).toHaveTextContent(/correct the highlighted fields/i)
    expect(screen.queryByRole("link", { name: /open an email draft/i })).not.toBeInTheDocument()
    for (const [label, errorId, message] of fields) {
      const field = screen.getByLabelText(new RegExp(label, "i"))

      expect(field).toHaveAttribute("aria-invalid", "true")
      expect(field).toHaveAttribute("aria-describedby", expect.stringContaining(errorId))
      expect(document.getElementById(errorId)).toHaveTextContent(message)
    }
    expect(screen.getByLabelText(/message/i)).toHaveAttribute(
      "aria-describedby",
      "message-hint message-error"
    )
    await waitFor(() => expect(submissionAlert).toHaveFocus())
  })

  it("keeps combined form and field errors actionable", async () => {
    formspreeMockState.current = {
      errors: new SubmissionError(
        { message: "Service unavailable." },
        { field: "email", message: "Use a valid email address." }
      ),
      submitting: false,
      succeeded: false,
    }
    renderRoute("/contact")

    const submissionAlert = await screen.findByRole("alert")

    expect(submissionAlert).toHaveTextContent(/correct the highlighted fields, try again, or email me directly/i)
    expect(screen.getByRole("link", { name: /open an email draft/i })).toHaveAttribute(
      "href",
      "mailto:waffyahmed@gmail.com"
    )
    expect(screen.getByLabelText(/^email$/i)).toHaveAttribute("aria-invalid", "true")
    expect(document.getElementById("email-error")).toHaveTextContent(
      "Email Use a valid email address."
    )
    expect(screen.getByLabelText(/first name/i)).not.toHaveAttribute("aria-invalid")
  })

  it("gives unknown provider field failures general recovery without invalidating controls", async () => {
    formspreeMockState.current = {
      errors: new SubmissionError({
        field: "unexpectedField",
        message: "Unexpected provider error.",
      }),
      submitting: false,
      succeeded: false,
    }
    renderRoute("/contact")

    const submissionAlert = await screen.findByRole("alert")

    expect(submissionAlert).toHaveTextContent(/try again, or email me directly/i)
    expect(screen.getByRole("link", { name: /open an email draft/i })).toHaveAttribute(
      "href",
      "mailto:waffyahmed@gmail.com"
    )
    expect(screen.getByLabelText(/first name/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/last name/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/^email$/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/message/i)).not.toHaveAttribute("aria-invalid")
  })

  it("gives empty provider errors general recovery without invalidating controls", async () => {
    formspreeMockState.current = {
      errors: new SubmissionError(),
      submitting: false,
      succeeded: false,
    }
    renderRoute("/contact")

    const submissionAlert = await screen.findByRole("alert")

    expect(submissionAlert).toHaveTextContent(/message could not be sent/i)
    expect(submissionAlert).toHaveTextContent(/try again, or email me directly/i)
    expect(screen.getByRole("link", { name: /open an email draft/i })).toHaveAttribute(
      "href",
      "mailto:waffyahmed@gmail.com"
    )
    expect(screen.getByLabelText(/first name/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/last name/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/^email$/i)).not.toHaveAttribute("aria-invalid")
    expect(screen.getByLabelText(/message/i)).not.toHaveAttribute("aria-invalid")
  })

  it("preserves values and native constraints while contact errors resolve", async () => {
    const user = userEvent.setup()
    formspreeMockState.current = {
      errors: new SubmissionError({
        field: "email",
        message: "Use a valid email address.",
      }),
      submitting: false,
      succeeded: false,
    }
    const view = renderRoute("/contact")
    const firstName = await screen.findByLabelText(/first name/i)
    const email = screen.getByLabelText(/^email$/i)
    const message = screen.getByLabelText(/message/i)

    await user.type(firstName, "Waffy")
    await user.type(email, "waffy@example.com")
    await user.type(message, "Hello from a real visitor.")
    expect(firstName).toBeRequired()
    expect(firstName).toHaveAttribute("maxlength", "60")
    expect(email).toHaveAttribute("type", "email")
    expect(email).toHaveAttribute("maxlength", "254")
    expect(message).toHaveAttribute("minlength", "10")
    expect(message).toHaveAttribute("maxlength", "1500")
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(email).toHaveAttribute("aria-invalid", "true")

    formspreeMockState.current = {
      errors: null,
      submitting: false,
      succeeded: false,
    }
    view.rerender(
      <MemoryRouter initialEntries={["/contact"]}>
        <App />
      </MemoryRouter>
    )

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(firstName).toHaveValue("Waffy")
    expect(email).toHaveValue("waffy@example.com")
    expect(message).toHaveValue("Hello from a real visitor.")
    expect(email).not.toHaveAttribute("aria-invalid")
    expect(email).not.toHaveAttribute("aria-describedby")
    expect(message).toHaveAttribute("aria-describedby", "message-hint")
  })

  it("disables contact submission while Formspree is submitting", async () => {
    formspreeMockState.current = {
      errors: null,
      submitting: true,
      succeeded: false,
    }
    renderRoute("/contact")

    const submitButton = await screen.findByRole("button", { name: /send message/i })

    expect(submitButton).toBeDisabled()
    fireEvent.submit(submitButton.closest("form"))
    expect(formspreeSubmitMock).not.toHaveBeenCalled()
  })

  it("publishes ProfilePage structured data with a main entity", () => {
    const indexHtml = readFileSync("index.html", "utf8")
    const indexDocument = new DOMParser().parseFromString(indexHtml, "text/html")
    const jsonLd = JSON.parse(
      indexDocument.querySelector("#portfolio-jsonld").textContent
    )
    const profilePage = jsonLd["@graph"].find(
      (item) => item["@type"] === "ProfilePage"
    )
    const person = jsonLd["@graph"].find((item) => item["@type"] === "Person")

    expect(profilePage.mainEntity).toEqual({
      "@id": "https://waffy.dev/#person",
    })
    expect(person.jobTitle).toBe("Software Engineer II")
    expect(person.worksFor.name).toBe("The Home Depot")
    expect(profilePage.description).toBe(currentRoleSummary)
    expect(indexDocument.title).toBe(siteMetadata.defaultTitle)
    for (const selector of ['meta[property="og:title"]', 'meta[name="twitter:title"]']) {
      expect(indexDocument.querySelector(selector).getAttribute("content")).toBe(siteMetadata.defaultTitle)
    }
    for (const selector of ['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']) {
      expect(indexDocument.querySelector(selector).getAttribute("content")).toBe(currentRoleSummary)
    }
    for (const selector of ['meta[property="og:image:alt"]', 'meta[name="twitter:image:alt"]']) {
      expect(indexDocument.querySelector(selector).getAttribute("content")).toBe(siteMetadata.imageAlt)
    }
  })

  it("publishes structured portfolio JSON for AI-readable profile data", () => {
    const portfolioJson = readJsonFile("public/portfolio.json")

    expect(portfolioJson.person.name).toBe("Waffy Ahmed")
    expect(portfolioJson.person.title).toBe("Software Engineer II")
    expect(portfolioJson.person.headline).toBe(professionalIdentity.headline)
    expect(portfolioJson.person.specialization).toBe(professionalIdentity.specialization)
    expect(portfolioJson.roleFit.join(" ")).not.toMatch(/Site Reliability Engineer|\bSRE\b/)
    expect(portfolioJson.skills).toEqual(expect.arrayContaining(["Incident response", "Observability"]))
    expect(portfolioJson.schemaVersion).toBe("2.0")
    expect(portfolioJson.person.currentRole).toMatchObject({
      title: "Software Engineer II",
      organization: "The Home Depot",
      startDate: "2026-07",
    })
    expect(portfolioJson.person.roleHistory).toEqual([
      {
        title: "Software Engineer II",
        organization: "The Home Depot",
        startDate: "2026-07",
        endDate: null,
      },
      {
        title: "Software Engineer I",
        organization: "The Home Depot",
        startDate: "2025-01",
        endDate: "2026-07",
      },
    ])
    expect(portfolioJson.links.resume).toBe(
      "https://waffy.dev/waffyAhmedResume.pdf"
    )
    expect(portfolioJson).not.toHaveProperty("analyticsEvents")
    expect(portfolioJson.caseStudies.map((caseStudy) => caseStudy.slug)).toEqual(curatedCaseStudySlugs)
  })

  it("keeps generated public artifacts current", () => {
    const output = execFileSync(
      "node",
      ["scripts/generate-public-artifacts.mjs", "--check"],
      {
        encoding: "utf8",
      }
    )

    expect(output).toContain("Generated public artifacts are current")
  })

  it("aligns generated public artifacts with canonical data", () => {
    const portfolioJson = readJsonFile("public/portfolio.json")
    const packageJson = readJsonFile("package.json")
    const sitemap = readFileSync("public/sitemap.xml", "utf8")
    const llms = readFileSync("public/llms.txt", "utf8")
    const aiSummary = readFileSync("public/ai-summary.txt", "utf8")
    const rootReadme = readFileSync("../README.md", "utf8")
    const appReadme = readFileSync("README.md", "utf8")
    const generatedDocs = `${rootReadme}\n${appReadme}`
    const socialById = Object.fromEntries(
      socialLinks.map((link) => [link.id, link.href])
    )
    const frameworkExpectations = [
      ["React", "react"],
      ["React Router", "react-router"],
      ["Vite", "vite"],
      ["Tailwind CSS", "tailwindcss"],
      ["Vitest", "vitest"],
      ["ESLint", "eslint"],
    ]

    expect(portfolioJson.contentLastReviewed).toBe(
      publicPortfolio.contentLastReviewed
    )
    expect(portfolioJson.links.resume).toBe(
      `https://waffy.dev${resume.pdf}`
    )
    expect(portfolioJson.links.linkedin).toBe(socialById.linkedin)
    expect(portfolioJson.links.github).toBe(socialById.github)
    expect(portfolioJson.links.email).toBe(socialById.email)
    expect(portfolioJson.links.aiSummary).toBe("https://waffy.dev/ai-summary.txt")
    expect(portfolioJson.links.llms).toBe("https://waffy.dev/llms.txt")
    expect(portfolioJson.links.sitemap).toBe("https://waffy.dev/sitemap.xml")
    expect(publicPortfolio).not.toHaveProperty("analyticsEvents")
    expect(portfolioJson.person.currentRole).toEqual(
      publicPortfolio.person.currentRole
    )
    expect(portfolioJson.person.roleHistory).toEqual(
      publicPortfolio.person.roleHistory
    )
    expect(llms).toContain(
      `${currentEmployment.currentTitle} at ${currentEmployment.organization}`
    )
    expect(aiSummary).toContain(
      `${currentEmployment.currentTitle} at ${currentEmployment.organization}`
    )
    expect(aiSummary).toContain(
      "Productionized daily order reconciliation"
    )
    const normalizedAiSummary = aiSummary.replace(/\s+/g, " ")
    for (const bullet of workExperiences[0].bullets) {
      expect(normalizedAiSummary).toContain(bullet)
    }
    expect(portfolioJson.skills).toContain("Cloud Spanner")
    expect(
      portfolioJson.technicalDomains.find(
        (domain) => domain.label === "Platform reliability"
      )?.items
    ).toEqual(
      expect.arrayContaining([
        "Kubernetes CronJobs",
        "Workload Identity",
        "Secret Manager / External Secrets",
      ])
    )
    expect(portfolioJson.caseStudies.map((caseStudy) => caseStudy.slug)).toEqual(
      caseStudies.map((caseStudy) => caseStudy.slug)
    )
    expect(portfolioJson.caseStudies.map((caseStudy) => caseStudy.metrics)).toEqual(
      caseStudies.map(caseStudyMetricLabels)
    )
    expect(portfolioJson.projects.map((project) => project.id)).toEqual(
      projects.map((project) => project.id)
    )
    expect(portfolioJson.projects.map((project) => project.summary)).toEqual(
      projects.map((project) => project.summary)
    )
    for (const { id, path, liveUrl } of projects.filter((project) => project.liveUrl)) {
      expect(portfolioJson.projects.find((project) => project.id === id)).toMatchObject({
        url: `https://waffy.dev${path}`,
        liveUrl,
      })
      expect(aiSummary).toContain(liveUrl)
    }

    for (const caseStudy of caseStudies) {
      const caseStudyUrl = `https://waffy.dev/case-studies/${caseStudy.slug}/`

      expect(sitemap).toContain(caseStudyUrl)
      expect(llms).toContain(caseStudyUrl)
      expect(aiSummary).toContain(caseStudyUrl)
    }

    for (const url of [
      portfolioJson.links.aiSummary,
      portfolioJson.links.llms,
      portfolioJson.links.sitemap,
      portfolioJson.links.resume,
    ]) {
      expect(llms).toContain(url)
    }

    for (const [label, packageName] of frameworkExpectations) {
      expect(generatedDocs).toContain(
        `${label} ${packageMajor(packageJson, packageName)}`
      )
    }
  })

  it("prioritizes professional engineering evidence in AI discovery", () => {
    const aiSummary = readFileSync("public/ai-summary.txt", "utf8")
    const llms = readFileSync("public/llms.txt", "utf8")
    const normalizedSummary = aiSummary.replace(/\s+/g, " ")
    const summaryIntro = normalizedSummary.split("Core Technical Domains:")[0]
    const llmsIntro = llms.split("## Canonical Sources")[0]

    for (const highlight of publicPortfolio.person.currentRole.highlights) {
      expect(summaryIntro).toContain(highlight)
      expect(llmsIntro).toContain(highlight)
    }

    for (const route of routeMetadata) {
      expect(aiSummary).toContain(toCanonicalRouteUrl(route.path))
      expect(llms).toContain(toCanonicalRouteUrl(route.path))
    }

    for (const internalDetail of [
      "Frontend Implementation Context",
      "Vite React application",
      "React single-page application",
      "React Router",
      "Vitest",
      "ESLint",
      "Formspree",
      "Google Analytics",
      "analytics metadata",
      "VITE_",
    ]) {
      expect(aiSummary).not.toContain(internalDetail)
      expect(llms).not.toContain(internalDetail)
    }
  })

  it("shares grouped current-role evidence with generated discovery", () => {
    const portfolioJson = readJsonFile("public/portfolio.json")
    const aiSummary = readFileSync("public/ai-summary.txt", "utf8").replace(/\s+/g, " ")
    const llms = readFileSync("public/llms.txt", "utf8")

    expect(portfolioJson.schemaVersion).toBe("2.0")
    expect(portfolioJson.person.currentRole.evidence).toEqual(currentRoleEvidence)
    expect(aiSummary).toContain(`https://waffy.dev/experience/#${currentRoleEvidence.id}`)
    for (const group of currentRoleEvidence.groups) {
      expect(aiSummary).toContain(group.title)
      for (const entry of group.entries) {
        expect(aiSummary).toContain(entry.summary)
        // The short entry point remains navigational; detail lives in canonical sources.
        expect(llms).not.toContain(entry.summary)
      }
    }
  })

  it("mirrors the deeper selected case and its qualifications in public discovery", () => {
    const selected = caseStudies.find((caseStudy) => caseStudy.slug === "kubernetes-autoscaling")
    const publicCases = readJsonFile("public/portfolio.json").caseStudies
    const mirrored = publicCases.find((caseStudy) => caseStudy.slug === selected.slug)
    const aiSummary = readFileSync("public/ai-summary.txt", "utf8").replace(/\s+/g, " ")
    expect(mirrored.engineeringPath).toEqual(selected.flow)
    expect(mirrored.sections).toEqual(selected.sections)
    expect(mirrored.metricDetails).toEqual(selected.metrics)
    const { afterSection: diagramPlacement, ...publicDiagram } = selected.causalDiagram
    const { afterSection: examplePlacement, ...publicExample } = selected.configurationExample
    expect(diagramPlacement).toBe(examplePlacement)
    expect(mirrored.causalDiagram).toEqual(publicDiagram)
    expect(mirrored.configurationExample).toEqual(publicExample)
    for (const section of selected.sections) {
      for (const paragraph of section.paragraphs) expect(aiSummary).toContain(paragraph)
    }
    for (const step of selected.causalDiagram.steps) {
      expect(aiSummary).toContain(step.detail)
      if (step.relationship) expect(aiSummary).toContain(step.relationship)
    }
    expect(aiSummary).toContain(selected.causalDiagram.description)
    expect(aiSummary).toContain(selected.causalDiagram.feedback)
    expect(aiSummary).toContain(selected.configurationExample.description)
    for (const snippet of selected.configurationExample.examples) {
      expect(aiSummary).toContain(snippet.code.replace(/\s+/g, " "))
    }
    for (const otherCase of publicCases.filter((caseStudy) => !caseStudies.find((item) => item.slug === caseStudy.slug).causalDiagram)) {
      expect(otherCase).not.toHaveProperty("sections")
      expect(otherCase).not.toHaveProperty("causalDiagram")
      expect(otherCase).not.toHaveProperty("configurationExample")
    }
  })

  it.each(deferredCaseStudies)("preserves full $slug evidence and qualifications in generated discovery", (selected) => {
    const mirrored = readJsonFile("public/portfolio.json").caseStudies.find((item) => item.slug === selected.slug)
    const aiSummary = readFileSync("public/ai-summary.txt", "utf8").replace(/\s+/g, " ")
    expect(mirrored.sections).toEqual(selected.sections)
    expect(mirrored.metricDetails).toEqual(selected.metrics)
    expect(mirrored.causalDiagram.sequenceLabel).toBe(selected.causalDiagram.sequenceLabel)
    for (const section of selected.sections) for (const paragraph of section.paragraphs) expect(aiSummary).toContain(paragraph)
    for (const metric of selected.metrics) expect(aiSummary).toContain(metric.detail)
    for (const example of selected.configurationExample?.examples ?? []) expect(aiSummary).toContain(example.code.replace(/\s+/g, " "))
  })

  it("renders the resume route", async () => {
    renderRoute("/resume")

    expect(await screen.findByRole("link", { name: /open pdf/i })).toHaveAttribute(
      "href",
      "/waffyAhmedResume.pdf"
    )
    expect(screen.getByText(resume.introduction)).toBeVisible()
    expect(document.querySelector('meta[name="description"]')).toHaveAttribute(
      "content", getRouteMetadata("/resume").description
    )
    const resumePreview = screen.getByRole("img", {
      name: /preview of waffy ahmed's resume/i,
    })
    const resumePreviewSource = resumePreview
      .closest("picture")
      ?.querySelector('source[type="image/webp"]')

    expect(resumePreview).toHaveAttribute("src", "/resume-preview.png")
    expect(resumePreviewSource).toHaveAttribute("srcset", "/resume-preview-640.webp 640w, /resume-preview.webp 960w, /resume-preview-1280.webp 1280w, /resume-preview-1920.webp 1920w")
    expect(resumePreviewSource).toHaveAttribute("sizes", "(min-width: 974px) 882px, (min-width: 640px) calc(100vw - 92px), calc(100vw - 84px)")
    expect(resumePreview).toHaveAttribute("width", "960")
    expect(resumePreview).toHaveAttribute("height", "1243")
    expectImagePolicy(resumePreview, {
      loading: "eager",
      fetchPriority: "high",
    })
    expect(
      screen.queryByText(/your browser cannot display this pdf inline/i)
    ).not.toBeInTheDocument()
    expect(screen.getByRole("article", { name: resumeDocument.name })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Education" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Experience" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Projects" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Skills" })).toBeInTheDocument()
    expect(screen.getByText(/Led security and CI\/CD remediation across 15 services, upgrading frameworks and fixing pipelines/)).toHaveTextContent(/66 unique critical\/high CVEs from production workloads.*33% to 100%/)
    expect(screen.getByText(/Led a team of 4 engineers from design through stakeholder validation and handoff of an AI triage agent/)).toBeInTheDocument()
    expect(screen.getByText(/Drove JFrog OIDC adoption across 2 teams and 20 repositories/)).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: /^CDC Data Reconciliation/ })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Fintech @ Georgia Tech" })).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: /email:\s*waffyahmed@gmail.com/i })).toHaveAttribute(
      "href",
      "mailto:waffyahmed@gmail.com"
    )
  })

  it("preserves resume PDF actions and their analytics placements", async () => {
    const user = userEvent.setup()
    vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST123")
    renderRoute("/resume")
    const open = await screen.findByRole("link", { name: /^open pdf$/i })
    const preview = screen.getByRole("link", { name: /open waffy ahmed resume pdf/i })
    const download = screen.getByRole("link", { name: /^download resume$/i })
    for (const link of [open, preview]) {
      expect(link).toHaveAttribute("href", "/waffyAhmedResume.pdf")
      expect(link).toHaveAttribute("target", "_blank")
      expect(link).toHaveAttribute("rel", "noopener noreferrer")
    }
    expect(download).toHaveAttribute("href", "/waffyAhmedResume.pdf")
    expect(download).toHaveAttribute("download")
    for (const link of [open, preview, download]) {
      link.addEventListener("click", (event) => event.preventDefault())
      await user.click(link)
    }
    expect(getAnalyticsEvents("resume_open")).toEqual([
      ["event", "resume_open", expect.objectContaining({ placement: "resume_actions" })],
      ["event", "resume_open", expect.objectContaining({ placement: "resume_preview" })],
    ])
    expect(getAnalyticsEvents("resume_download")).toEqual([
      ["event", "resume_download", expect.objectContaining({ placement: "resume_actions" })],
    ])
  })

  it("renders the contact route", async () => {
    renderRoute("/contact")

    expect(
      await screen.findByRole("heading", { name: /let's connect/i })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { name: /contact form/i })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("link", { name: /^email$/i })
    ).toHaveAttribute("href", "mailto:waffyahmed@gmail.com")
    expect(screen.queryByText("waffyahmed@gmail.com")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /copy email/i })).not.toBeInTheDocument()
    expect(screen.getByLabelText(/email/i)).toBeRequired()
    expect(screen.getByLabelText(/email/i)).toHaveAttribute("maxlength", "254")
    expect(screen.getByLabelText(/message/i)).toHaveAttribute("minlength", "10")
    expect(screen.getByLabelText(/message/i)).toHaveValue("")
  })

  it("uses accessible dark-surface, action, and navigation contrast treatments", async () => {
    renderRoute("/contact")

    await screen.findByRole("heading", { name: /let's connect/i })

    expect(screen.getByText("Open channel", { selector: "p" })).toHaveClass(
      "mc-eyebrow-dark"
    )
    expect(
      screen.getByText("Open channel", { selector: "span.inline-flex" })
    ).toHaveClass("text-[#86EFAC]", "border-[#86EFAC]/40")
    expect(screen.getByText(professionalIdentity.specialization)).toHaveClass(
      "text-slate-600"
    )
    expect(screen.getByText("WA")).toHaveClass("group-hover:text-[#0B1220]")

    const submitButton = screen.getByRole("button", { name: /send message/i })
    const stylesheet = readFileSync("src/index.css", "utf8")
    const darkEyebrowRule = stylesheet.match(
      /\.mc-eyebrow-dark\s*\{[^}]+\}/
    )?.[0]
    const primaryButtonRule = stylesheet.match(
      /\.mc-button-primary\s*\{[^}]+\}/
    )?.[0]
    const fieldRule = stylesheet.match(/\.mc-field\s*\{[^}]+\}/)?.[0]

    expect(darkEyebrowRule).toContain("text-[#93B4FF]")
    expect(submitButton).toHaveClass("mc-button-primary")
    expect(submitButton).not.toHaveClass("disabled:opacity-60")
    expect(primaryButtonRule).toContain("text-[#0B1220]")
    expect(primaryButtonRule).toContain("hover:bg-[#FFB077]")
    expect(primaryButtonRule).toContain("disabled:bg-[#CBD5E1]")
    expect(primaryButtonRule).toContain("disabled:text-[#334155]")
    expect(primaryButtonRule).toContain("focus:ring-[#F96302]")
    expect(primaryButtonRule).toContain("focus:ring-offset-[#0B1220]")
    expect(fieldRule).toContain("placeholder:text-slate-400")
    expect(fieldRule).not.toContain("placeholder:text-slate-500")

    expectNormalTextContrast("#93B4FF", "#0B1220")
    expectNormalTextContrast("#86EFAC", "#0B1220")
    expectNormalTextContrast("#0B1220", "#F96302")
    expectNormalTextContrast("#0B1220", "#FFB077")
    expectNormalTextContrast("#334155", "#CBD5E1")
    expectNormalTextContrast("#475569", "#F4F1EA")
    expectNormalTextContrast("#90A1B9", "#0B1220")
  })

  it("redirects legacy uppercase routes to lowercase pages", async () => {
    renderRoute("/Projects")

    expect(
      await screen.findByRole("heading", {
        name: /practical builds for real workflows/i,
      })
    ).toBeInTheDocument()
    await waitFor(() =>
      expect(document.title).toBe("Projects | Waffy Ahmed")
    )
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://waffy.dev/projects/"
    )
  })

  it.each(["/missing-page", "/case-studies/unknown-story/"])("renders %s with non-indexable not-found metadata", async (path) => {
    renderRoute(path)

    expect(
      await screen.findByRole("heading", { name: /page not found/i })
    ).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /go home/i })).toHaveAttribute(
      "href",
      "/"
    )
    await waitFor(() =>
      expect(document.title).toBe("Page Not Found | Waffy Ahmed")
    )
    expect(document.querySelector('meta[name="robots"]')).toHaveAttribute(
      "content",
      "noindex, nofollow"
    )
    expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://waffy.dev/"
    )
  })

  it("publishes Netlify redirects for app routes and a real 404", () => {
    const redirectLines = readFileSync("public/_redirects", "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))

    expect(redirectLines).not.toContain("/* /index.html 200")
    routeMetadata
      .filter((route) => route.path !== "/")
      .forEach((route) => {
        expect(redirectLines).toContain(
          `${route.path} ${route.path}/index.html 200`
        )
      })
    expect(redirectLines).toContain("/Projects /projects/ 301")
    expect(redirectLines.at(-1)).toBe("/* /404.html 404")

    const notFoundHtml = readFileSync("public/404.html", "utf8")

    expect(notFoundHtml).toContain(
      '<meta name="robots" content="noindex, nofollow" />'
    )
    expect(notFoundHtml).toContain(
      '<link rel="canonical" href="https://waffy.dev/" />'
    )
  })

  it("restores cold evidence fragments after lazy mount and ignores invalid fragments", async () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrollIntoViewMock = vi.fn()
    const frames = new Map()
    let frameId = 0
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback) => {
      frames.set(++frameId, callback)
      return frameId
    }))
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id) => frames.delete(id)))
    const flushFrame = () => act(() => {
      const callbacks = [...frames.values()]
      frames.clear()
      callbacks.forEach((callback) => callback(0))
    })

    try {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: scrollIntoViewMock,
      })
      const group = currentRoleEvidence.groups[0]
      for (const id of [currentRoleEvidence.id, group.id, group.entries[0].id]) {
        const view = renderRoute(`/experience/#${id}`)
        await screen.findByRole("heading", { name: currentRoleEvidence.heading })
        expect(scrollIntoViewMock).not.toHaveBeenCalled()
        flushFrame()
        flushFrame()
        expect(scrollIntoViewMock).toHaveBeenCalledExactlyOnceWith({
          block: "start",
          behavior: "instant",
        })
        expect(scrollIntoViewMock.mock.contexts[0]).toBe(document.getElementById(id))
        view.unmount()
        scrollIntoViewMock.mockClear()
      }

      for (const hash of ["#unknown-evidence", "#%E0%A4%A"]) {
        const view = renderRoute(`/experience/${hash}`)
        await screen.findByRole("heading", { name: currentRoleEvidence.heading })
        expect(frames.size).toBe(0)
        expect(scrollIntoViewMock).not.toHaveBeenCalled()
        view.unmount()
      }

      const view = renderRoute(`/experience/#${group.id}`)
      await screen.findByRole("heading", { name: currentRoleEvidence.heading })
      expect(frames.size).toBe(1)
      view.unmount()
      expect(frames.size).toBe(0)
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
          configurable: true,
          value: originalScrollIntoView,
        })
      } else {
        delete HTMLElement.prototype.scrollIntoView
      }
    }
  })

  it("exposes recent engineering work without opening the current-role card", async () => {
    const user = userEvent.setup()
    renderRoute("/experience")

    const evidence = await screen.findByRole("region", {
      name: currentRoleEvidence.heading,
    })
    expect(screen.getByText("Full experience details")).not.toBeVisible()

    const links = within(evidence).getAllByRole("link").filter((link) => link.getAttribute("href").startsWith("#"))
    for (const link of links) {
      const targetId = link.getAttribute("href").slice(1)
      const target = document.getElementById(targetId)
      expect(target).toBeVisible()
      expect(evidence.contains(target)).toBe(true)
      expect(document.querySelectorAll(`[id="${targetId}"]`)).toHaveLength(1)
    }
    for (const group of currentRoleEvidence.groups) {
      const region = within(evidence).getByRole("region", { name: group.title })
      expect(within(region).getAllByRole("article")).toHaveLength(group.entries.length)
      expect(within(region).getByText(group.entries[0].summary)).toBeVisible()
    }

    links[0].focus()
    expect(links[0]).toHaveFocus()
    await user.tab()
    expect(links[1]).toHaveFocus()
    expect(evidence.compareDocumentPosition(screen.getByRole("heading", {
      name: /foundation work, internships, and technical leadership/i,
    })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("keeps current-role outcomes visible and discloses the complete canonical record", async () => {
    const user = userEvent.setup()
    const clipboardWriteMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWriteMock },
    })
    renderBrowserRoute("/experience/")
    const currentCard = (await screen.findByRole("heading", { name: "Software Engineer II", exact: true })).closest("article")
    const outcomes = within(currentCard).getByRole("list", { name: "Recent engineering outcomes" })
    const disclosure = currentCard.querySelector("details")
    const summary = currentCard.querySelector("summary")
    const initialUrl = window.location.href
    const initialHistoryLength = window.history.length
    expect(summary).toHaveTextContent("Full accomplishments for Software Engineer II at The Home Depot")
    expect(disclosure).not.toHaveAttribute("open")
    expect(within(currentCard).getByLabelText("Copy full accomplishments for Software Engineer II at The Home Depot")).not.toBeVisible()
    expect(within(outcomes).getAllByRole("listitem")).toHaveLength(3)
    currentRoleHighlights.forEach((highlight) => expect(within(outcomes).getByText(highlight)).toBeVisible())
    workExperiences[0].highlightCaseStudies.forEach((study) => {
      expect(within(outcomes).getByText(study.label)).toBeVisible()
      expect(within(outcomes).getByRole("link", { name: `Read ${study.title}` })).toHaveAttribute("href", `/case-studies/${study.slug}/`)
    })

    summary.focus()
    // Native keyboard activation belongs to real-browser coverage, not JSDOM.
    await user.click(summary)
    expect(disclosure).toHaveAttribute("open")
    expect(summary).toHaveFocus()
    const details = within(currentCard).getByRole("region", { name: "Full experience details" })
    expect(within(details).getAllByRole("listitem")).toHaveLength(6)
    workExperiences[0].bullets.forEach((bullet) => expect(within(details).getByText(bullet)).toBeVisible())
    currentRoleHighlights.forEach((highlight) => expect(within(outcomes).getByText(highlight)).toBeVisible())
    await user.click(within(details).getByRole("button", { name: "Copy full accomplishments for Software Engineer II at The Home Depot" }))
    expect(clipboardWriteMock).toHaveBeenCalledWith(workExperiences[0].bullets.join("\n"))
    expect(within(details).getByRole("status")).toHaveTextContent("Software Engineer II details copied.")

    await user.click(summary)
    expect(disclosure).not.toHaveAttribute("open")
    expect(summary).toHaveFocus()
    expect(window.location.href).toBe(initialUrl)
    expect(window.history.length).toBe(initialHistoryLength)
    expect(screen.getByText("July 2026 - Present")).toBeVisible()
    expect(screen.getByText("January 2025 - July 2026")).toBeVisible()
  })

  it("announces current-role copy failure and restores the disclosure after bottom collapse or Escape", async () => {
    const user = userEvent.setup()
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("Denied")) },
    })
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrollIntoViewMock = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoViewMock })
    try {
      renderBrowserRoute(`/experience/#${currentRoleEvidence.id}`)
      const currentCard = (await screen.findByRole("heading", { name: "Software Engineer II", exact: true })).closest("article")
      const summary = currentCard.querySelector("summary")
      const disclosure = currentCard.querySelector("details")
      const initialUrl = window.location.href
      const initialHistoryLength = window.history.length
      await user.click(summary)
      await user.click(within(currentCard).getByRole("button", { name: "Copy full accomplishments for Software Engineer II at The Home Depot" }))
      expect(within(currentCard).getByRole("status")).toHaveTextContent("Software Engineer II details could not be copied.")
      await user.click(within(currentCard).getByRole("button", { name: "Collapse full accomplishments" }))
      expect(disclosure).not.toHaveAttribute("open")
      expect(summary).toHaveFocus()
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "end", behavior: "instant" })
      await user.click(summary)
      await user.tab()
      await user.keyboard("{Escape}")
      expect(disclosure).not.toHaveAttribute("open")
      expect(summary).toHaveFocus()
      expect(window.location.href).toBe(initialUrl)
      expect(window.history.length).toBe(initialHistoryLength)
    } finally {
      if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView })
      else delete HTMLElement.prototype.scrollIntoView
    }
  })

  it("places Software Engineer I above Fintech and expands its full accomplishments", async () => {
    const user = userEvent.setup()
    renderRoute("/experience")

    await screen.findByRole("heading", { name: /work experience/i })
    const softwareEngineerOneHeading = screen.getByRole("heading", {
      name: "Software Engineer I",
    })
    const fintechHeading = screen.getByRole("heading", {
      name: "Frontend Engineer",
    })
    const softwareEngineerOneEntry = softwareEngineerOneHeading.closest("article")

    expect(
      softwareEngineerOneHeading.compareDocumentPosition(fintechHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(within(softwareEngineerOneEntry).getAllByRole("listitem")).toHaveLength(5)

    const expandButton = within(softwareEngineerOneEntry).getByRole("button", {
      name: /view all accomplishments for software engineer i at the home depot/i,
    })
    expect(expandButton).toHaveAttribute("aria-expanded", "false")

    await user.click(expandButton)

    expect(within(softwareEngineerOneEntry).getAllByRole("listitem")).toHaveLength(12)
    expect(expandButton).toHaveAttribute("aria-expanded", "true")
    expect(expandButton).toHaveTextContent(/show fewer accomplishments/i)

    await user.click(expandButton)

    expect(within(softwareEngineerOneEntry).getAllByRole("listitem")).toHaveLength(5)
    expect(expandButton).toHaveAttribute("aria-expanded", "false")
  })
})
