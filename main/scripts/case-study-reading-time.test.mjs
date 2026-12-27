import { expect, it } from "vitest"
import { caseStudyReadingMinutes } from "./case-study-reading-time.mjs"

it("omits an estimate when prose is missing or blank", () => {
  expect(caseStudyReadingMinutes()).toBe(0)
  expect(caseStudyReadingMinutes({ summary: " \n\t " })).toBe(0)
})

it("rounds nonempty prose up at 200 words per minute", () => {
  expect(caseStudyReadingMinutes({ summary: "Short" })).toBe(1)
  expect(caseStudyReadingMinutes({ summary: "word ".repeat(200) })).toBe(1)
  expect(caseStudyReadingMinutes({ summary: "word ".repeat(201) })).toBe(2)
  expect(caseStudyReadingMinutes({ summary: "word ".repeat(801) })).toBe(5)
})

it("counts narrative fields across the study and excludes headings, references, code and metrics", () => {
  const excluded = "ignored ".repeat(200)
  const study = {
    title: excluded,
    flow: [{ title: excluded, detail: "path" }],
    sections: [{ heading: excluded, paragraphs: ["one", "two"], sources: [{ label: excluded }] }],
    causalDiagram: {
      description: "caption",
      steps: [{ title: excluded, detail: "step", relationship: excluded }],
      feedback: "feedback",
    },
    configurationExample: { description: "configuration", examples: [{ code: excluded }] },
    metrics: [{ detail: excluded }],
  }
  expect(caseStudyReadingMinutes(study)).toBe(1)
  // The seven narrative words cross the minute boundary only if every field counts.
  expect(caseStudyReadingMinutes({ ...study, summary: "word ".repeat(194) })).toBe(2)
})
