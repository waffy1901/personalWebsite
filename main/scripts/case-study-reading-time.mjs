export function caseStudyReadingMinutes({
  summary, flow, sections, causalDiagram, configurationExample,
} = {}) {
  const prose = [
    summary,
    ...(flow ?? []).map((step) => step.detail),
    ...(sections ?? []).flatMap((section) => section.paragraphs),
    causalDiagram?.description,
    ...(causalDiagram?.steps ?? []).map((step) => step.detail),
    causalDiagram?.feedback,
    configurationExample?.description,
  ]
  const words = prose.join(" ").match(/\S+/g) ?? []
  return Math.ceil(words.length / 200)
}
