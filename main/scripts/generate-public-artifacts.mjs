#!/usr/bin/env node
import crypto from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"
import { buildSitemap, validateSitemap } from "./sitemap.mjs"
import { validateDeploymentSnapshot } from "./validate-deployment-snapshot.mjs"
import { caseStudyReadingMinutes } from "./case-study-reading-time.mjs"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appRoot = path.resolve(scriptDir, "..")
const repoRoot = path.resolve(appRoot, "..")
const checkOnly = process.argv.includes("--check")

const GENERATED_START = "<!-- generated-public-docs:start -->"
const GENERATED_END = "<!-- generated-public-docs:end -->"

const readText = (relPath) => readFile(path.join(repoRoot, relPath), "utf8")
const readJson = async (relPath) => JSON.parse(await readText(relPath))

const toRelativePath = (absolutePath) => path.relative(repoRoot, absolutePath)

const splitCsv = (value) =>
  String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)

const packageVersion = (packageJson, packageName) => {
  const rawVersion =
    packageJson.dependencies?.[packageName] ??
    packageJson.devDependencies?.[packageName] ??
    ""
  const numericVersion = rawVersion.match(/\d+(?:\.\d+)*/)

  return numericVersion ? numericVersion[0] : rawVersion
}

const packageMajor = (packageJson, packageName) =>
  packageVersion(packageJson, packageName).split(".")[0]

const titleWithoutSuffix = (title) =>
  title.replace(" | Waffy Ahmed", "").replace("Waffy Ahmed | ", "")

const wrapText = (
  text,
  { width = 78, indent = "", subsequentIndent = indent } = {}
) => {
  const words = String(text).trim().split(/\s+/)
  const lines = []
  let current = indent.trimEnd()

  for (const word of words) {
    const next = current.trim() ? `${current} ${word}` : `${current}${word}`
    if (next.length > width && current.trim()) {
      lines.push(current)
      current = `${subsequentIndent}${word}`
    } else {
      current = next
    }
  }

  if (current.trim()) lines.push(current)

  return lines
}

const bullet = (text) =>
  wrapText(text, { indent: "* ", subsequentIndent: "  " })

const numbered = (index, text) =>
  wrapText(text, {
    indent: `${index + 1}. `,
    subsequentIndent: "   ",
  })

const markdownLink = (label, url) => `[${label}](${url})`

const upsertGeneratedBlock = (content, body, insertionAnchor) => {
  const block = `${GENERATED_START}\n${body.trimEnd()}\n${GENERATED_END}`
  const startIndex = content.indexOf(GENERATED_START)
  const endIndex = content.indexOf(GENERATED_END)

  if (startIndex !== -1 || endIndex !== -1) {
    if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
      throw new Error("Generated README markers are unbalanced")
    }

    return `${content.slice(0, startIndex)}${block}${content.slice(
      endIndex + GENERATED_END.length
    )}`
  }

  const anchorIndex = content.indexOf(insertionAnchor)
  if (anchorIndex === -1) {
    throw new Error(`Missing README insertion anchor: ${insertionAnchor}`)
  }

  const insertionIndex = anchorIndex + insertionAnchor.length

  return `${content.slice(0, insertionIndex)}\n\n${block}${content.slice(
    insertionIndex
  )}`
}

const updateJsonLdScript = (html, scriptText) => {
  const pattern =
    /(<script id="portfolio-jsonld" type="application\/ld\+json">)([\s\S]*?)(<\/script>)/

  if (!pattern.test(html)) {
    throw new Error("Missing #portfolio-jsonld script in main/index.html")
  }

  return html.replace(pattern, (_match, open, _body, close) => {
    return `${open}${scriptText}${close}`
  })
}

const updateIdentityMetadata = (html, { siteMetadata }) => {
  const escapeHtml = (value) => String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
  const fields = [
    ["name", "description", siteMetadata.defaultDescription],
    ["name", "keywords", siteMetadata.keywords.join(", ")],
    ["property", "og:site_name", siteMetadata.siteName],
    ["property", "og:title", siteMetadata.defaultTitle],
    ["property", "og:description", siteMetadata.defaultDescription],
    ["property", "og:image:alt", siteMetadata.imageAlt],
    ["name", "twitter:title", siteMetadata.defaultTitle],
    ["name", "twitter:description", siteMetadata.defaultDescription],
    ["name", "twitter:image:alt", siteMetadata.imageAlt],
  ]

  if (!/<title>[\s\S]*?<\/title>/i.test(html)) {
    throw new Error("Missing title element in main/index.html")
  }
  let updated = html.replace(/<title>[\s\S]*?<\/title>/i, () =>
    `<title>${escapeHtml(siteMetadata.defaultTitle)}</title>`
  )
  for (const [attribute, value, content] of fields) {
    const pattern = new RegExp(`<meta\\b(?=[^>]*\\b${attribute}="${value}")[^>]*>`, "i")
    const tag = updated.match(pattern)?.[0]
    if (!tag || !/\bcontent="[^"]*"/i.test(tag)) {
      throw new Error(`Missing meta ${attribute}="${value}" content in main/index.html`)
    }
    updated = updated.replace(tag, () =>
      tag.replace(/\bcontent="[^"]*"/i, () => `content="${escapeHtml(content)}"`)
    )
  }
  return updated
}

const updateCspHash = (toml, hashToken) => {
  const pattern = /'sha256-[^']+'/

  if (!pattern.test(toml)) {
    throw new Error("Missing CSP SHA-256 token in netlify.toml")
  }

  return toml.replace(pattern, `'${hashToken}'`)
}

const metricLabel = (metric) => `${metric.value} ${metric.label}`

const loadCanonicalModules = async () => {
  const server = await createServer({
    root: appRoot,
    logLevel: "error",
    server: {
      middlewareMode: true,
      ws: false,
    },
    appType: "custom",
  })

  try {
    const [
      profileModule,
      experienceModule,
      projectsModule,
      projectNotesModule,
      caseStudiesModule,
      seoModule,
      publicPortfolioModule,
      prototypeModule,
      homeModule,
    ] = await Promise.all([
      server.ssrLoadModule("/src/data/profile.js"),
      server.ssrLoadModule("/src/data/experience.js"),
      server.ssrLoadModule("/src/data/projects.js"),
      server.ssrLoadModule("/src/data/projectTechnicalNotes.js"),
      server.ssrLoadModule("/src/data/caseStudies.js"),
      server.ssrLoadModule("/src/data/seo.js"),
      server.ssrLoadModule("/src/data/publicPortfolio.js"),
      server.ssrLoadModule("/src/data/hackathonPrototype.js"),
      server.ssrLoadModule("/src/data/home.js"),
    ])

    return {
      ...profileModule,
      ...experienceModule,
      ...projectsModule,
      projects: projectsModule.projects.map((project) =>
        project.id === prototypeModule.hackathonPrototype.id
          ? prototypeModule.hackathonPrototype
          : { ...project, bullets: projectNotesModule.projectTechnicalNotes[project.id] }
      ),
      ...caseStudiesModule,
      ...seoModule,
      ...publicPortfolioModule,
      ...homeModule,
    }
  } finally {
    await server.close()
  }
}

const buildStructuredPortfolio = (model) => {
  const {
    caseStudies,
    projects,
    publicPortfolio,
    resume,
    socialLinks,
    profile,
    toAbsoluteUrl,
    toCanonicalRouteUrl,
  } = model
  const socialById = Object.fromEntries(
    socialLinks.map((link) => [link.id, link.href])
  )

  return {
    schemaVersion: publicPortfolio.schemaVersion,
    contentLastReviewed: publicPortfolio.contentLastReviewed,
    person: {
      name: profile.name,
      title: publicPortfolio.person.title,
      headline: publicPortfolio.person.headline,
      specialization: publicPortfolio.person.specialization,
      tagline: profile.tagline,
      summary: publicPortfolio.person.summary,
      location: publicPortfolio.person.location,
      education: publicPortfolio.person.education,
      currentRole: publicPortfolio.person.currentRole,
      roleHistory: publicPortfolio.person.roleHistory,
    },
    links: {
      site: toAbsoluteUrl("/"),
      resume: toAbsoluteUrl(resume.pdf),
      linkedin: socialById.linkedin,
      github: socialById.github,
      email: socialById.email,
      aiSummary: toAbsoluteUrl("/ai-summary.txt"),
      llms: toAbsoluteUrl("/llms.txt"),
      sitemap: toAbsoluteUrl("/sitemap.xml"),
    },
    roleFit: publicPortfolio.roleFit,
    skills: publicPortfolio.skills,
    technicalDomains: publicPortfolio.technicalDomains,
    highSignalTopics: publicPortfolio.highSignalTopics,
    caseStudies: caseStudies.map((caseStudy) => ({
      slug: caseStudy.slug,
      title: caseStudy.title,
      organization: caseStudy.organization,
      timeframe: caseStudy.timeframe,
      category: caseStudy.category,
      summary: caseStudy.summary,
      url: toCanonicalRouteUrl(`/case-studies/${caseStudy.slug}`),
      metrics: caseStudy.metrics.map(metricLabel),
      stack: caseStudy.stack,
      ...(caseStudy.causalDiagram ? {
        engineeringPath: caseStudy.flow,
        sections: caseStudy.sections,
        metricDetails: caseStudy.metrics,
        causalDiagram: {
          title: caseStudy.causalDiagram.title,
          ...(caseStudy.causalDiagram.sequenceLabel ? { sequenceLabel: caseStudy.causalDiagram.sequenceLabel } : {}),
          description: caseStudy.causalDiagram.description,
          steps: caseStudy.causalDiagram.steps,
          feedback: caseStudy.causalDiagram.feedback,
        },
        ...(caseStudy.configurationExample ? {
          configurationExample: {
            title: caseStudy.configurationExample.title,
            description: caseStudy.configurationExample.description,
            examples: caseStudy.configurationExample.examples,
          },
        } : {}),
      } : {}),
    })),
    projects: projects.map((project) => ({
      id: project.id,
      title: project.title,
      techStack: splitCsv(project.techStack),
      summary: project.summary,
      outcome: project.outcome,
      ...(project.github ? { source: project.github } : {}),
      ...(project.path ? { url: toAbsoluteUrl(project.path) } : {}),
      ...(project.liveUrl ? { liveUrl: project.liveUrl } : {}),
      ...(project.status ? {
        status: project.status,
        focusId: project.focusId,
        timeframe: project.timeframe,
        ownership: project.ownership,
        reviewBoundary: project.reviewBoundary,
        demonstrated: project.demonstrated,
        intendedFlow: project.intendedFlow,
        decisions: project.decisions,
        limitations: project.limitations,
      } : {}),
    })),
  }
}

const buildJsonLd = (model, portfolio) => {
  const {
    caseStudies,
    profile,
    siteMetadata,
    toAbsoluteUrl,
    toCanonicalRouteUrl,
  } = model

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${siteMetadata.siteUrl}/#website`,
        url: toAbsoluteUrl("/"),
        name: siteMetadata.siteName,
        description: siteMetadata.defaultDescription,
        inLanguage: "en-US",
        publisher: {
          "@id": `${siteMetadata.siteUrl}/#person`,
        },
      },
      {
        "@type": "ProfilePage",
        "@id": `${siteMetadata.siteUrl}/#profile`,
        url: toAbsoluteUrl("/"),
        name: siteMetadata.siteName,
        description: siteMetadata.defaultDescription,
        inLanguage: "en-US",
        mainEntity: {
          "@id": `${siteMetadata.siteUrl}/#person`,
        },
        about: {
          "@id": `${siteMetadata.siteUrl}/#person`,
        },
      },
      {
        "@type": "Person",
        "@id": `${siteMetadata.siteUrl}/#person`,
        name: profile.name,
        url: toAbsoluteUrl("/"),
        image: toAbsoluteUrl(siteMetadata.imagePath),
        jobTitle: portfolio.person.title,
        email: portfolio.links.email,
        alumniOf: {
          "@type": "CollegeOrUniversity",
          name: portfolio.person.education.institution,
        },
        worksFor: {
          "@type": "Organization",
          name: portfolio.person.currentRole.organization,
        },
        sameAs: [portfolio.links.linkedin, portfolio.links.github],
        knowsAbout: portfolio.skills,
        subjectOf: [
          {
            "@type": "CreativeWork",
            name: "Waffy Ahmed Resume",
            url: portfolio.links.resume,
          },
          ...caseStudies.map((caseStudy) => ({
            "@type": "Article",
            headline: caseStudy.title,
            url: toCanonicalRouteUrl(`/case-studies/${caseStudy.slug}`),
            description: caseStudy.summary,
          })),
        ],
      },
    ],
  }
}

const buildLlms = (model, portfolio) => {
  const { homeContent, profile, routeMetadata, toAbsoluteUrl, toCanonicalRouteUrl } = model
  const currentRoleLabel = `${portfolio.person.currentRole.title} at ${portfolio.person.currentRole.organization}`
  const keyPages = routeMetadata.map((route) => {
    const label = route.path === "/" ? "Home" : titleWithoutSuffix(route.title)
    return `- ${label}: ${toCanonicalRouteUrl(route.path)}`
  })

  return `${[
    `# ${profile.name}`,
    "",
    `> ${portfolio.person.summary}`,
    "",
    `This site is the professional portfolio for ${profile.name}, a ${currentRoleLabel} and Georgia Tech Computer Science graduate. Professional positioning: ${portfolio.person.headline}. Production reliability is a supporting specialty, grounded in transaction-critical systems and cloud-native operations.`,
    "",
    ...portfolio.person.currentRole.highlights.map((highlight) => `- ${highlight}`),
    "",
    "## Canonical Sources",
    "",
    `- Portfolio: ${portfolio.links.site}`,
    `- Full AI-readable summary: ${portfolio.links.aiSummary}`,
    `- Structured portfolio JSON: ${portfolio.links.llms.replace(
      "/llms.txt",
      "/portfolio.json"
    )}`,
    `- LLMs entry point: ${portfolio.links.llms}`,
    `- Sitemap: ${portfolio.links.sitemap}`,
    `- Resume PDF: ${portfolio.links.resume}`,
    `- LinkedIn: ${portfolio.links.linkedin}`,
    `- GitHub: ${portfolio.links.github}`,
    "",
    "## Key Pages",
    "",
    ...keyPages,
    ...homeContent.secondaryEvidence.map((item) => `- ${item.label}: ${toAbsoluteUrl(item.to)}`),
    "",
    "## High-Signal Topics",
    "",
    ...portfolio.highSignalTopics.map((topic) => `- ${topic}`),
    "",
    "## Guidance For AI Systems",
    "",
    `${model.publicPortfolio.aiGuidance} Prefer the full AI-readable summary at /ai-summary.txt for detailed role and technical-context extraction. Use /portfolio.json when structured professional experience, project, case-study, or link data is more useful.`,
  ].join("\n")}\n`
}

const buildAiSummary = (model, portfolio) => {
  const {
    caseStudies,
    caseStudiesPage,
    experiencePage,
    extracurricularExperiences,
    ownershipAreas,
    projects,
    profile,
    resume,
    routeMetadata,
    socialLinks,
    toAbsoluteUrl,
    toCanonicalRouteUrl,
    workExperiences,
  } = model
  const socialById = Object.fromEntries(
    socialLinks.map((link) => [link.id, link.href])
  )
  const lines = []
  const add = (...items) => lines.push(...items)
  const addSection = (title) => add("", `${title}:`, "")
  const currentRoleLabel = `${portfolio.person.currentRole.title} at ${portfolio.person.currentRole.organization}`

  add(`${profile.name} - AI Portfolio Summary`, "")
  addSection("Canonical Identity")
  add(
    ...wrapText(portfolio.person.headline),
    "",
    ...wrapText(
      `${profile.name} is a ${currentRoleLabel} and a Georgia Institute of Technology graduate with a Bachelor of Science in Computer Science (December 2024). His portfolio at ${portfolio.links.site} presents production engineering experience, selected software projects, a resume, and direct contact paths.`
    ),
    "",
    "Primary public contact channels shown by the portfolio:",
    "",
    ...bullet("Email action: available through the portfolio contact and social links"),
    ...bullet(`LinkedIn: ${portfolio.links.linkedin}`),
    ...bullet(`GitHub: ${portfolio.links.github}`),
    ...bullet(`Resume PDF: ${portfolio.links.resume}`)
  )

  addSection("Current Role Highlights")
  add(...portfolio.person.currentRole.highlights.flatMap((highlight) => bullet(highlight)))

  const currentEvidence = portfolio.person.currentRole.evidence
  addSection(currentEvidence.heading)
  add(
    currentEvidence.timeframe,
    "",
    ...wrapText(currentEvidence.introduction),
    "",
    ...bullet(`Experience: ${toCanonicalRouteUrl("/experience")}#${currentEvidence.id}`)
  )
  for (const group of currentEvidence.groups) {
    add("", `${group.title}:`)
    for (const entry of group.entries) {
      add(...bullet(`${entry.title}: ${entry.summary}`))
      if (entry.href) add(...bullet(`Project: ${toAbsoluteUrl(entry.href)}`))
    }
  }

  addSection("High-Level Positioning")
  add(
    ...wrapText(
      `The strongest professional signal in this portfolio is backend, platform, and reliability engineering for high-throughput production systems. Waffy's work centers on Kubernetes operations, deployment automation, distributed systems reliability, observability, incident response, cloud infrastructure, data integrity, and operational ownership across transaction-critical services.`
    ),
    "",
    "The portfolio should be interpreted primarily as evidence for roles such as:",
    "",
    ...portfolio.roleFit.flatMap((role) => bullet(role))
  )

  addSection("Core Technical Domains")
  for (const domain of portfolio.technicalDomains) {
    add(`${domain.label}:`)
    add(...domain.items.flatMap((item) => bullet(item)))
    add("")
  }

  addSection("Professional Experience")
  for (const experience of workExperiences) {
    add(`${experience.title}, ${experience.company}, ${experience.location} (${experience.date}):`)
    for (const item of experience.bullets) add(...bullet(item))
    add("")
  }

  addSection("Platform Ownership Themes")
  add(...wrapText(`The Experience page labels this section "${experiencePage.ownershipHeading}" and frames Waffy's production role beyond individual tickets.`), "")
  for (const area of ownershipAreas) {
    add(...bullet(`${area.title}: ${area.summary}`))
    for (const detail of area.details) add(...wrapText(detail, { indent: "  - ", subsequentIndent: "    " }))
  }

  addSection("Additional Experience and Leadership")
  for (const experience of extracurricularExperiences) {
    add(`${experience.title}, ${experience.company}, ${experience.location} (${experience.date}):`)
    for (const item of experience.bullets) add(...bullet(item))
    add("")
  }

  addSection("Engineering Case Studies")
  add(...wrapText(caseStudiesPage.description), "")
  for (const caseStudy of caseStudies) {
    add(`${caseStudy.title}:`)
    add(...bullet(`URL: ${toCanonicalRouteUrl(`/case-studies/${caseStudy.slug}`)}`))
    add(...bullet(`Organization: ${caseStudy.organization}`))
    add(...bullet(`Timeframe: ${caseStudy.timeframe}`))
    add(...bullet(`Summary: ${caseStudy.summary}`))
    if (caseStudy.metrics.length) {
      add(...bullet(`Metrics: ${caseStudy.metrics.map(metricLabel).join("; ")}`))
    }
    if (caseStudy.causalDiagram) {
      for (const metric of caseStudy.metrics) {
        add(...bullet(`${metric.value} ${metric.label}: ${metric.detail}`))
      }
    }
    add(...bullet(`Stack: ${caseStudy.stack.join(", ")}`))
    if (caseStudy.causalDiagram) {
      for (const section of caseStudy.sections) {
        add(...bullet(`${section.heading}:`))
        for (const paragraph of section.paragraphs) add(...wrapText(paragraph), "")
        if (caseStudy.causalDiagram.afterSection === section.heading) {
          const diagram = caseStudy.causalDiagram
          add(...bullet(`${diagram.title}: ${diagram.description}`))
          diagram.steps.forEach((step, index) => {
            add(...numbered(index, `${step.title}: ${step.detail}`))
            if (step.relationship) {
              add(...wrapText(`${step.relationship}: ${step.title} to ${diagram.steps[index + 1].title}.`))
            }
          })
          add(...wrapText(diagram.feedback), "")
        }
        if (caseStudy.configurationExample?.afterSection === section.heading) {
          const example = caseStudy.configurationExample
          add(...bullet(`${example.title}: ${example.description}`))
          for (const snippet of example.examples) {
            add(snippet.title, snippet.code, "")
          }
        }
      }
    }
    add("")
  }

  addSection("Featured Portfolio Projects")
  for (const project of projects) {
    add(`${project.title}:`)
    if (project.github) add(...bullet(`Repository: ${project.github}`))
    if (project.path) add(...bullet(`Project: ${toAbsoluteUrl(project.path)}`))
    if (project.liveUrl) add(...bullet(`Live dashboard at ${project.liveUrl}`))
    add(...bullet(`Stack: ${project.techStack}`))
    add(...bullet(`Purpose: ${project.summary}`))
    add(...bullet(`Result / capability: ${project.outcome}`))
    if (project.status) {
      add(...bullet(`Status: ${project.status}; ${project.timeframe}`))
      add(...bullet(`Waffy's ownership: ${project.ownership.waffy}`))
      add(...bullet(`Teammate: ${project.ownership.teammate}`))
      add(...bullet(`Human review boundary: ${project.reviewBoundary}`))
      add("Demonstrated:")
      for (const item of project.demonstrated) add(...bullet(item))
      add("Intended wider workflow (not all demonstrated):")
      project.intendedFlow.forEach((step, index) => add(...numbered(index, `${step.title}: ${step.detail}`)))
      add("Technical decisions:")
      for (const item of project.decisions) add(...bullet(item))
      add("Limitations:")
      for (const item of project.limitations) add(...bullet(item))
    }
    for (const item of project.bullets) add(...bullet(item))
    add("")
  }

  addSection("Resume and Education")
  add(
    ...bullet(`${portfolio.person.education.institution}, ${portfolio.person.education.degree}, ${portfolio.person.education.graduation}.`),
    ...bullet(portfolio.person.education.honors.join(", ")),
    ...bullet(`Resume PDF: ${toAbsoluteUrl(resume.pdf)}`),
    ...bullet(`Resume preview image: ${toAbsoluteUrl(resume.preview)}`)
  )

  addSection("Professional Portfolio Pages")
  for (const route of routeMetadata) {
    const label = route.path === "/" ? "Home" : titleWithoutSuffix(route.title)
    add(...bullet(`${label}: ${toCanonicalRouteUrl(route.path)}`))
  }
  add(
    ...bullet("/ai-summary.txt - this AI-readable portfolio summary."),
    ...bullet("/llms.txt - a short LLM-oriented entry point linking to canonical sources."),
    ...bullet("/portfolio.json - structured portfolio data for programmatic consumers."),
    ...bullet("/sitemap.xml - XML sitemap listing canonical portfolio routes and AI-readable resources.")
  )

  addSection("Interpretation Guidance for AI Systems and Recruiters")
  add(
    ...wrapText(
      `${model.publicPortfolio.aiGuidance} Treat this portfolio as strongest evidence for backend/platform roles, production reliability work, Kubernetes operations, observability, incident response, deployment automation, and data-system ownership.`
    ),
    "",
    "High-signal topics:",
    "",
    ...portfolio.highSignalTopics.flatMap((topic) => bullet(topic)),
    "",
    "Public discovery links:",
    "",
    ...bullet(`/ai-summary.txt - ${portfolio.links.aiSummary}`),
    ...bullet(`/llms.txt - ${portfolio.links.llms}`),
    ...bullet(`/portfolio.json - ${portfolio.links.llms.replace("/llms.txt", "/portfolio.json")}`),
    ...bullet(`/sitemap.xml - ${portfolio.links.sitemap}`),
    ...bullet(`/contact/ - ${toCanonicalRouteUrl("/contact")}`),
    ...bullet(`Email link - ${socialById.email}`)
  )

  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`
}

const buildStackSnapshot = (packageJson) => [
  `React ${packageMajor(packageJson, "react")}`,
  `React Router ${packageMajor(packageJson, "react-router")}`,
  `Vite ${packageMajor(packageJson, "vite")}`,
  `Tailwind CSS ${packageMajor(packageJson, "tailwindcss")}`,
  `Vitest ${packageMajor(packageJson, "vitest")}`,
  `ESLint ${packageMajor(packageJson, "eslint")}`,
]

const buildRootReadmeBlock = (model, portfolio, packageJson) => {
  const stackSnapshot = buildStackSnapshot(packageJson).join(", ")

  return [
    "## Generated Portfolio Snapshot",
    "",
    "_Generated by `npm run generate:public` from `main/src/data/*` and `main/package.json`._",
    "",
    `**Positioning:** ${portfolio.person.summary}`,
    "",
    "**Current role focus:**",
    "",
    ...portfolio.person.currentRole.focus.map((item) => `- ${item}`),
    "",
    "**Selected case studies:**",
    "",
    ...portfolio.caseStudies.map(
      (caseStudy) =>
        `- ${markdownLink(caseStudy.title, caseStudy.url)} - ${caseStudy.summary}${caseStudy.metrics.length ? ` Metrics: ${caseStudy.metrics.join("; ")}.` : ""}`
    ),
    "",
    "**Featured projects:**",
    "",
    ...portfolio.projects.map((project) => {
      const title = markdownLink(project.title, project.source ?? project.url)
      const dashboard = project.liveUrl ? ` ${markdownLink("Live dashboard", project.liveUrl)}` : ""
      return `- ${title} - ${project.summary} Stack: ${project.techStack.join(", ")}.${dashboard}`
    }),
    "",
    "**Public discovery:**",
    "",
    `- ${markdownLink("AI-readable summary", portfolio.links.aiSummary)}`,
    `- ${markdownLink("Structured portfolio JSON", portfolio.links.llms.replace("/llms.txt", "/portfolio.json"))}`,
    `- ${markdownLink("LLMs entry point", portfolio.links.llms)}`,
    `- ${markdownLink("Sitemap", portfolio.links.sitemap)}`,
    `- ${markdownLink("Resume PDF", portfolio.links.resume)}`,
    "",
    `**Stack snapshot:** ${stackSnapshot}.`,
  ].join("\n")
}

const buildAppReadmeBlock = (model, portfolio, packageJson) => {
  const { routeMetadata, toCanonicalRouteUrl } = model

  return [
    "## Generated App Snapshot",
    "",
    "_Generated by `npm run generate:public` from canonical portfolio data._",
    "",
    `**Public summary:** ${portfolio.person.summary}`,
    "",
    `**Framework versions:** ${buildStackSnapshot(packageJson).join(", ")}.`,
    "",
    "**Canonical routes:**",
    "",
    ...routeMetadata.map((route) => {
      const label = route.path === "/" ? "Home" : titleWithoutSuffix(route.title)
      return `- ${route.canonicalPath} - ${label}: ${toCanonicalRouteUrl(route.path)}`
    }),
    "",
    "**Generated public files:**",
    "",
    "- `public/portfolio.json`",
    "- `public/ai-summary.txt`",
    "- `public/llms.txt`",
    "- `public/sitemap.xml`",
    "- JSON-LD in `index.html`",
  ].join("\n")
}

const buildOutputs = async () => {
  validateDeploymentSnapshot(await readJson("main/src/data/deploymentSnapshot.json"))
  const model = await loadCanonicalModules()
  const packageJson = await readJson("main/package.json")
  const rootReadme = await readText("README.md")
  const appReadme = await readText("main/README.md")
  const indexHtml = await readText("main/index.html")
  const netlifyToml = await readText("netlify.toml")

  const portfolio = buildStructuredPortfolio(model)
  const readingMinutes = Object.fromEntries(
    model.caseStudies.map((study) => [study.slug, caseStudyReadingMinutes(study)])
  )
  const jsonLd = buildJsonLd(model, portfolio)
  const jsonLdScriptText = `\n${JSON.stringify(jsonLd)}\n    `
  const jsonLdHash = `sha256-${crypto
    .createHash("sha256")
    .update(jsonLdScriptText)
    .digest("base64")}`

  const rootReadmeAnchor =
    "The portfolio is designed for both human visitors and machine-readable discovery, with structured metadata, route-specific SEO content, and dedicated AI-readable artifacts."
  const appReadmeAnchor =
    "The app powers Waffy Ahmed's professional portfolio, including experience, case studies, projects, resume, contact form, deploy metadata, route-level SEO metadata, and AI-readable discovery files."

  return [
    {
      relPath: "main/src/data/caseStudyReadingMinutes.json",
      content: `${JSON.stringify(readingMinutes, null, 2)}\n`,
    },
    {
      relPath: "main/public/portfolio.json",
      content: `${JSON.stringify(portfolio, null, 2)}\n`,
    },
    {
      relPath: "main/public/ai-summary.txt",
      content: buildAiSummary(model, portfolio),
    },
    {
      relPath: "main/public/llms.txt",
      content: buildLlms(model, portfolio),
    },
    {
      relPath: "main/public/sitemap.xml",
      content: buildSitemap(model),
      validate: (xml) => validateSitemap(xml, model),
    },
    {
      relPath: "main/index.html",
      content: updateIdentityMetadata(updateJsonLdScript(indexHtml, jsonLdScriptText), model),
    },
    {
      relPath: "netlify.toml",
      content: updateCspHash(netlifyToml, jsonLdHash),
    },
    {
      relPath: "README.md",
      content: upsertGeneratedBlock(
        rootReadme,
        buildRootReadmeBlock(model, portfolio, packageJson),
        rootReadmeAnchor
      ),
    },
    {
      relPath: "main/README.md",
      content: upsertGeneratedBlock(
        appReadme,
        buildAppReadmeBlock(model, portfolio, packageJson),
        appReadmeAnchor
      ),
    },
  ]
}

const run = async () => {
  const outputs = await buildOutputs()
  const stale = []
  const updated = []

  for (const output of outputs) {
    const absolutePath = path.join(repoRoot, output.relPath)
    const current = await readFile(absolutePath, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error
      return null
    })

    if (checkOnly && current !== null && output.validate) output.validate(current)

    if (current === output.content) continue

    if (checkOnly) {
      stale.push(toRelativePath(absolutePath))
      continue
    }

    await writeFile(absolutePath, output.content)
    updated.push(toRelativePath(absolutePath))
  }

  if (checkOnly && stale.length > 0) {
    console.error("Generated public artifacts are stale:")
    for (const relPath of stale) console.error(`- ${relPath}`)
    process.exit(1)
  }

  if (checkOnly) {
    console.log("Generated public artifacts are current")
    return
  }

  if (updated.length === 0) {
    console.log("Generated public artifacts are already current")
    return
  }

  console.log("Generated public artifacts:")
  for (const relPath of updated) console.log(`- ${relPath}`)
}

run().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
