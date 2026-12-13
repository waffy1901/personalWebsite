#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { resumePreviewVariants } from "../../../../main/src/data/resume-preview.mjs"

const checkerPath = join(dirname(fileURLToPath(import.meta.url)), "check_frontend_performance.mjs")

function writeFixture(root, relativePath, contents) {
  const filePath = join(root, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, contents)
}

function replaceFixture(root, relativePath, replacements) {
  const filePath = join(root, relativePath)
  let contents = readFileSync(filePath, "utf8")

  for (const [from, to] of replacements) {
    assert.ok(contents.includes(from), `Fixture is missing expected text: ${from}`)
    contents = contents.replace(from, to)
  }

  writeFileSync(filePath, contents)
}

function runChecker(fixtureRoot) {
  return spawnSync(process.execPath, [checkerPath, fixtureRoot], { encoding: "utf8" })
}

function webpHeader(width, height) {
  const buffer = Buffer.alloc(26)
  buffer.write("RIFF")
  buffer.writeUInt32LE(18, 4)
  buffer.write("WEBPVP8L", 8)
  buffer.writeUInt32LE(5, 16)
  buffer[20] = 0x2f
  buffer.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21)
  return buffer
}

function createFixture(decoding) {
  const root = mkdtempSync(join(tmpdir(), "portfolio-performance-"))

  writeFixture(
    root,
    "main/src/App.jsx",
    [
      'import { lazy, Suspense } from "react"',
      'import { Route, Routes } from "react-router"',
      'import Home from "./pages/Home.jsx"',
      "",
      'const Resume = lazy(() => import("./pages/Resume.jsx"))',
      'const Contact = lazy(() => import("./pages/Contact.jsx"))',
      'const CaseStudies = lazy(() => import("./pages/CaseStudies.jsx"))',
      'const CaseStudy = lazy(() => import("./pages/CaseStudy.jsx"))',
      'const Experience = lazy(() => import("./pages/Experience.jsx"))',
      'const Projects = lazy(() => import("./pages/Projects.jsx"))',
      'const NotFound = lazy(() => import("./pages/NotFound.jsx"))',
      "",
      "function RouteLoadingFallback() {",
      '  return <div role="status" aria-live="polite">Loading</div>',
      "}",
      "",
      "export default function App() {",
      "  return (",
      "    <Suspense fallback={<RouteLoadingFallback />}>",
      "      <Routes>",
      '        <Route path="/" element={<Home />} />',
      '        <Route path="/resume" element={<Resume />} />',
      '        <Route path="/contact" element={<Contact />} />',
      '        <Route path="/case-studies" element={<CaseStudies />} />',
      '        <Route path="/case-studies/:slug" element={<CaseStudy />} />',
      '        <Route path="/experience" element={<Experience />} />',
      '        <Route path="/projects" element={<Projects />} />',
      '        <Route path="*" element={<NotFound />} />',
      "      </Routes>",
      "    </Suspense>",
      "  )",
      "}",
      "",
    ].join("\n"),
  )
  writeFixture(
    root,
    "main/src/pages/Home.jsx",
    [
      'const desktopHeroQuery = "(min-width: 1024px)"',
      "export default function Home({ profile }) {",
      '  const desktopHero = useSyncExternalStore(subscribeDesktopHero, isDesktopHero, serverDesktopHero)',
      '  return <img src={profile.profilePicture} loading={desktopHero ? "eager" : "lazy"} fetchPriority={desktopHero ? "high" : "auto"} decoding="async" alt="Profile" />',
      "}",
      "",
    ].join("\n"),
  )
  writeFixture(
    root,
    "main/src/data/profile.js",
    [
      "export const resume = {",
      '  preview: "/resume-preview.png",',
      '  optimizedPreview: "/resume-preview.webp",',
      '  previewSrcSet: resumePreviewSrcSet,',
      '  previewSizes: resumePreviewSizes,',
      "}",
      "",
    ].join("\n"),
  )
  writeFixture(
    root,
    "main/src/pages/Resume.jsx",
    [
      "export default function Resume() {",
      '  return <picture><source srcSet={resume.previewSrcSet} sizes={resume.previewSizes} type="image/webp" /><img src={resume.preview} loading="eager" fetchPriority="high" decoding="async" alt="Resume preview" /></picture>',
      "}",
      "",
    ].join("\n"),
  )
  writeFixture(root, "main/src/data/resume-preview.mjs", `export const resumePreviewVariants = ${JSON.stringify(resumePreviewVariants)}`)
  for (const variant of resumePreviewVariants) {
    writeFixture(root, `main/public${variant.src}`, webpHeader(variant.width, variant.height))
  }
  writeFixture(
    root,
    "main/src/components/ProjectCard.jsx",
    [
      "export default function ProjectCard() {",
      '  return <img src="/project.png" loading="lazy" decoding="' + decoding + '" alt="Project" />',
      "}",
      "",
    ].join("\n"),
  )

  return root
}

test("accepts a valid route and image fixture", () => {
  const fixtureRoot = createFixture("async")

  try {
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 0)
    assert.match(result.stdout, /policy check passed/)
    assert.equal(result.stderr, "")
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("accepts props on the lazy route element", () => {
  const fixtureRoot = createFixture("async")

  try {
    replaceFixture(fixtureRoot, "main/src/App.jsx", [
      ['element={<Projects />}', 'element={<Projects restoreSummaryFocus={level > 0} />}'],
    ])
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects image decoding values other than "async"', () => {
  const fixtureRoot = createFixture("sync")

  try {
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /ProjectCard\.jsx has an <img> without decoding="async"/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

for (const [before, after, message] of [
  ['loading={desktopHero ? "eager" : "lazy"}', 'loading="eager"', /desktop eager \/ narrow lazy loading/],
  ['fetchPriority={desktopHero ? "high" : "auto"}', 'fetchPriority="high"', /desktop high \/ narrow auto priority/],
  ['(min-width: 1024px)', '(min-width: 640px)', /read and subscribe to the 1024px hero layout/],
  ['useSyncExternalStore(subscribeDesktopHero, isDesktopHero, serverDesktopHero)', 'false', /before the first image render/],
]) {
  test(`rejects a broken responsive Home portrait policy: ${after}`, () => {
    const root = createFixture("async")
    try {
      replaceFixture(root, "main/src/pages/Home.jsx", [[before, after]])
      const result = runChecker(root)
      assert.equal(result.status, 1)
      assert.match(result.stderr, message)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test("rejects a missing optimized resume preview", () => {
  const fixtureRoot = createFixture("async")

  try {
    rmSync(join(fixtureRoot, "main/public/resume-preview.webp"))
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /resume-preview\.webp is required/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("rejects an optimized resume preview above the byte ceiling", () => {
  const fixtureRoot = createFixture("async")

  try {
    writeFixture(
      fixtureRoot,
      "main/public/resume-preview.webp",
      "x".repeat(120_001),
    )
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /must not exceed 120000 bytes/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("rejects a resume page that does not wire the WebP source", () => {
  const fixtureRoot = createFixture("async")

  try {
    replaceFixture(fixtureRoot, "main/src/pages/Resume.jsx", [
      ['srcSet={resume.previewSrcSet}', 'srcSet="/resume-preview.webp"'],
    ])
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /should use resume\.previewSrcSet/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

for (const variant of resumePreviewVariants) {
  test(`guards ${variant.width}w dimensions and byte ceiling`, () => {
    const fixtureRoot = createFixture("async")
    try {
      writeFixture(fixtureRoot, `main/public${variant.src}`, webpHeader(320, 414))
      assert.match(runChecker(fixtureRoot).stderr, /dimensions must be/)
      writeFixture(fixtureRoot, `main/public${variant.src}`, Buffer.alloc(variant.maxBytes + 1))
      assert.match(runChecker(fixtureRoot).stderr, new RegExp(`must not exceed ${variant.maxBytes} bytes`))
      rmSync(join(fixtureRoot, `main/public${variant.src}`))
      assert.match(runChecker(fixtureRoot).stderr, /is required for the optimized resume preview/)
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
}

test("rejects responsive preview wiring without sizes", () => {
  const fixtureRoot = createFixture("async")
  try {
    replaceFixture(fixtureRoot, "main/src/pages/Resume.jsx", [[' sizes={resume.previewSizes}', '']])
    assert.match(runChecker(fixtureRoot).stderr, /should use resume.previewSrcSet and resume.previewSizes/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("rejects data attributes that resemble image policy attributes", () => {
  const fixtureRoot = createFixture("async")

  try {
    replaceFixture(fixtureRoot, "main/src/components/ProjectCard.jsx", [
      ['loading="lazy"', 'data-loading="lazy"'],
      ['decoding="async"', 'data-decoding="async"'],
    ])
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /without decoding="async"/)
    assert.match(result.stderr, /without loading="lazy"/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("rejects lazy pages that are not used by their routes", () => {
  const fixtureRoot = createFixture("async")

  try {
    replaceFixture(fixtureRoot, "main/src/App.jsx", [
      ['path="/resume" element={<Resume />}', 'path="/resume" element={<Home />}'],
    ])
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /should render Resume for route \/resume/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("rejects an unrelated Suspense boundary outside the route tree", () => {
  const fixtureRoot = createFixture("async")

  try {
    replaceFixture(fixtureRoot, "main/src/App.jsx", [
      [
        "    <Suspense fallback={<RouteLoadingFallback />}>",
        "    <>\n      <Suspense fallback={null}><Home /></Suspense>",
      ],
      ["    </Suspense>", "    </>"],
    ])
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /should wrap lazy routes in Suspense/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test("rejects sibling Suspense boundaries around an unwrapped route tree", () => {
  const fixtureRoot = createFixture("async")

  try {
    replaceFixture(fixtureRoot, "main/src/App.jsx", [
      [
        "    <Suspense fallback={<RouteLoadingFallback />}>",
        "    <>\n      <Suspense fallback={null}><Home /></Suspense>",
      ],
      [
        "    </Suspense>",
        "      <Suspense fallback={null}><Home /></Suspense>\n    </>",
      ],
    ])
    const result = runChecker(fixtureRoot)

    assert.equal(result.status, 1)
    assert.match(result.stderr, /should wrap lazy routes in Suspense/)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

// Exercise both trusted entry points from this CI fixture suite. The snapshot
// contains the real data and artifacts, with inert markers in place of tooling.
const trustedRoot = fileURLToPath(new URL("../../../../", import.meta.url))
const resumeChecker = join(trustedRoot, ".codex/skills/resume-site-sync/scripts/check_resume_assets.mjs")

function createReviewFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "portfolio-review-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of [
    "main/src/App.jsx", "main/src/pages/Home.jsx", "main/src/pages/Resume.jsx",
    "main/src/data/profile.js", "main/src/data/resume.mjs", "main/src/data/resume-preview.mjs",
    "main/scripts/resume-layout-reference.json", "main/public/waffyAhmedResume.pdf",
    "main/public/resume-preview.png", "main/public/portfolio.json", "main/public/llms.txt",
    "main/public/_redirects", ...resumePreviewVariants.map(({ src }) => "main/public" + src),
  ]) {
    writeFixture(root, file, readFileSync(join(trustedRoot, file)))
  }
  const marker = join(root, "executed.txt")
  const mark = 'process.getBuiltinModule("fs").writeFileSync(' + JSON.stringify(marker) + ', "executed")'
  for (const file of [
    "main/scripts/resume-layout.mjs", "main/scripts/resume-preview-assets.mjs",
    "main/node_modules/acorn/dist/acorn.mjs",
    relative(trustedRoot, checkerPath), relative(trustedRoot, resumeChecker),
  ]) writeFixture(root, file, mark)

  function check(checker, expectedError) {
    const result = spawnSync(process.execPath, [checker, root], { cwd: trustedRoot, encoding: "utf8" })
    assert.equal(existsSync(marker), false, "Candidate code ran")
    assert.equal(result.status, expectedError ? 1 : 0, result.stderr)
    if (expectedError) assert.match(result.stderr, expectedError)
    else assert.match(result.stdout, /check passed/)
  }
  return { root, mark, check }
}

test("checks separate snapshots using only trusted validators, parser and layout code", (t) => {
  const { root, check } = createReviewFixture(t)
  check(checkerPath)
  check(resumeChecker)
  const variants = resumePreviewVariants.map((variant) => ({ ...variant, maxBytes: 1 }))
  writeFixture(root, "main/src/data/resume-preview.mjs", "export const resumePreviewVariants = " + JSON.stringify(variants))
  for (const checker of [checkerPath, resumeChecker]) check(checker, /must not exceed 1 bytes/)
})

test("uses candidate layout JSON, document text and PDF bytes", (t) => {
  const { root, check } = createReviewFixture(t)
  const layout = "main/scripts/resume-layout-reference.json"
  writeFixture(root, layout, '{"paragraphs":{}}')
  check(resumeChecker, /Missing resume print layout/)
  writeFixture(root, layout, readFileSync(join(trustedRoot, layout)))
  replaceFixture(root, "main/src/data/resume.mjs", [['name: "Waffy Ahmed"', 'name: "Fixture Name"']])
  check(resumeChecker, /Extracted resume PDF text is missing: Fixture Name/)
  writeFixture(root, "main/public/waffyAhmedResume.pdf", "%PDF-invalid")
  check(resumeChecker, /Resume PDF missing structural token/)
})

test("rejects top-level statements and nested expressions without evaluating either", (t) => {
  const { root, mark, check } = createReviewFixture(t)
  const manifest = "main/src/data/resume-preview.mjs"
  writeFixture(root, manifest, mark + "\n" + readFileSync(join(root, manifest), "utf8"))
  for (const checker of [checkerPath, resumeChecker]) check(checker, /resume-preview\.mjs.*Only exported constants/)
  replaceFixture(root, "main/src/data/resume.mjs", [['name: "Waffy Ahmed"', 'name: (' + mark + ', "Waffy Ahmed")']])
  check(resumeChecker, /resume\.mjs.*Expected a literal/)
})

test("names the malformed resume field", (t) => {
  const { root, check } = createReviewFixture(t)
  writeFixture(root, "main/src/data/resume.mjs", 'export const resumeDocument = { name: "Fixture", contact: [{}] }')
  check(resumeChecker, /resumeDocument\.contact\[0\]\.text must contain text/)
})

test("diagnoses invalid manifests without following candidate paths", (t) => {
  const { root, check } = createReviewFixture(t)
  for (const [expression, error] of [
    ["[", /resume-preview\.mjs.*Unexpected token/],
    ["[]", /non-empty array/],
    ['[{src: "/../other.webp", width: 1, height: 1, maxBytes: 1}]', /Invalid resumePreviewVariants/],
    ['[{src: "/resume-preview.webp", width: 1, height: 1}]', /byte ceiling/],
    ["[{get src() { return 1 }}]", /plain object property/],
  ]) {
    writeFixture(root, "main/src/data/resume-preview.mjs", "export const resumePreviewVariants = " + expression)
    check(checkerPath, error)
  }
})

for (const checker of [checkerPath, resumeChecker]) {
  test(`${relative(trustedRoot, checker)} rejects srcset declared before its variants`, (t) => {
    const { root, check } = createReviewFixture(t)
    writeFixture(root, "main/src/data/resume-preview.mjs", [
      'export const resumePreviewSrcSet = resumePreviewVariants.map(({ src, width }) => `${src} ${width}w`).join(", ")',
      "export const resumePreviewVariants = " + JSON.stringify(resumePreviewVariants),
    ].join("\n"))
    check(checker, /resume-preview\.mjs.*resumePreviewVariants must be declared before resumePreviewSrcSet/)
  })
}

for (const [file, error] of [
  ["main/public/resume-preview-640.webp", /Refusing symbolic link in main\/public\/resume-preview-640\.webp/],
  ["main/src/data", /Refusing symbolic link in main\/src\/data\/profile\.js/],
]) {
  test(`refuses a symbolic link at ${file}`, (t) => {
    const { root, check } = createReviewFixture(t)
    const path = join(root, file)
    renameSync(path, path + ".original")
    symlinkSync(path + ".original", path)
    for (const checker of [checkerPath, resumeChecker]) check(checker, error)
  })
}
