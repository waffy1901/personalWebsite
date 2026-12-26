export const dayMs = 86_400_000

// Seven complete UTC dates, independent of the viewer's timezone or the build date.
export function snapshotDays(snapshotAt) {
  const end = Date.parse(snapshotAt.slice(0, 10))
  return Array.from({ length: 7 }, (_, index) =>
    new Date(end - (7 - index) * dayMs).toISOString().slice(0, 10)
  )
}

export function releaseTime(tag) {
  const match = tag.match(/^deploy-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[a-f0-9]{7}$/)
  if (!match) return null
  const [, year, month, day, hour, minute, second] = match
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`
}

export function sampleStatus(sample) {
  if (sample === null) return "missed"
  if (!sample) return "unavailable"
  const { checks } = sample
  if (typeof checks === "string") return checks
  const results = Object.values(checks)
  if (results.includes("failure")) return "failed"
  if (results.includes("interrupted")) return "interrupted"
  return results.every(result => result === "success") ? "passed" : "partial"
}

export function medianDuration(releases, field) {
  const values = releases.map(release => release[field]).filter(value => value !== null)
    .sort((a, b) => a - b)
  const count = values.length
  const middle = Math.floor(count / 2)
  if (!count) return { count, seconds: null }
  const seconds = count % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
  return { count, seconds }
}
