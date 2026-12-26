import React, { useState } from "react"
import { FaCheck } from "react-icons/fa"
import snapshot from "../data/deploymentSnapshot.json"
import { dayMs, medianDuration, releaseTime, sampleStatus, snapshotDays } from "../data/deploymentSnapshot.mjs"

const repo = "https://github.com/waffy1901/personalWebsite"
const linkStyle = "font-bold text-blue-700 underline underline-offset-2 hover:text-blue-900"
const summaryStyle = "cursor-pointer py-3 font-bold text-blue-700 hover:text-blue-900"
const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" })
const statusLabels = {
  passed: "Passed",
  failed: "Check failed",
  partial: "Partial",
  missed: "Missed",
  interrupted: "Interrupted",
  infrastructure: "Workflow error before checks",
  unavailable: "Unavailable",
}
const checkLabels = { routes: "Routes", headers: "Security headers", artifacts: "Public artifacts" }

function timestamp(iso) {
  return <time dateTime={iso}>{dateFormat.format(new Date(iso))}, {iso.slice(11, 19)} UTC</time>
}

function duration(seconds) {
  if (seconds === null) return "Unavailable"
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function RunLink({ id }) {
  return <a className={linkStyle} href={`${repo}/actions/runs/${id}`}>Run {id}</a>
}

function DailyChart({ days, labels, children }) {
  return (
    <ol role="list" className="mt-3 hidden grid-cols-7 gap-1 text-center text-xs font-bold text-slate-600 @min-[10rem]:grid sm:gap-2">
      {days.map((day, index) => (
        <li key={day}>
          <span className="sr-only">{dateFormat.format(new Date(day))} {labels[index]}</span>
          <div aria-hidden="true">
            <div className="flex h-14 flex-col items-center justify-end border-b border-slate-300">
              {children(index)}
            </div>
            <div className="mt-1">{day.slice(-2)}</div>
          </div>
        </li>
      ))}
    </ol>
  )
}

function Timing({ releases, field, label }) {
  const { count, seconds } = medianDuration(releases, field)
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <dt>{label}</dt>
      <dd className="tabular-nums">
        <strong className="text-slate-900">{duration(seconds)}</strong> ({count} of {releases.length} runs)
      </dd>
    </div>
  )
}

function ReleaseHistory({ releases, days }) {
  const counts = days.map(day => releases.filter(({ tag }) => releaseTime(tag).startsWith(day)).length)
  const peak = Math.max(...counts)
  return (
    <div className="@container min-w-0">
      <h3 className="text-lg font-black">
        {releases.length ? `${releases.length} deployment release${releases.length === 1 ? "" : "s"}` : "No release records available"}
      </h3>
      {releases.length > 0 && (
        <DailyChart days={days} labels={counts.map(count => `Releases ${count}`)}>
          {index => (
            <>
              {counts[index]}
              <div className="mt-1 w-3/4 rounded-t bg-blue-600" style={{ height: `${counts[index] / peak * 2}rem` }} />
            </>
          )}
        </DailyChart>
      )}
      <dl className="mt-4 space-y-1 text-sm text-slate-600">
        <Timing releases={releases} field="buildSeconds" label="Median Build step" />
        <Timing releases={releases} field="workflowSeconds" label="Median release workflow" />
      </dl>
      {releases.length > 0 && (
        <details className="mt-2 border-t border-slate-200 text-sm">
          <summary className={summaryStyle}>Release history</summary>
          <p className="mb-3 text-slate-600">
            Each tag gives the release time. The Build step runs in Verify app.
            Workflow time spans the first job start to the last job finish, including advisory browser checks.
          </p>
          <ol role="list" className="divide-y divide-slate-200">
            {releases.map(({ tag, sha, runId, buildSeconds, workflowSeconds }) => (
              <li key={tag} className="space-y-1 py-3">
                <a href={`${repo}/releases/tag/${tag}`} className={linkStyle}>
                  <span className="sr-only">Deploy tag {tag} </span>
                  {timestamp(releaseTime(tag))}
                </a>
                <p className="flex flex-wrap gap-x-4">
                  <a className={linkStyle} href={`${repo}/commit/${sha}`}>Commit {sha.slice(0, 7)}</a>
                  <RunLink id={runId} />
                </p>
                <p className="text-slate-600">Build {duration(buildSeconds)} / Workflow {duration(workflowSeconds)}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  )
}

function CheckResult({ sample }) {
  const status = sampleStatus(sample)
  if (!sample || typeof sample.checks === "string" || status === "passed") {
    return <p>{statusLabels[status]}</p>
  }
  return (
    <p>
      {statusLabels[status]}.
      {Object.entries(checkLabels).map(([key, label]) => (
        <span key={key}> {label} {sample.checks[key]}.</span>
      ))}
    </p>
  )
}

function CheckHistory({ days, health, now }) {
  const statuses = days.map((_, index) => sampleStatus(health[index]))
  const lastPass = health.findLast(sample => sampleStatus(sample) === "passed")
  const passed = statuses.filter(status => status === "passed").length
  return (
    <div className="@container min-w-0">
      <h3 className="text-lg font-black">
        {health.length ? `Production checks passed on ${passed} of ${days.length} days` : "Production checks unavailable"}
      </h3>
      {health.length > 0 && (
        <DailyChart days={days} labels={statuses.map(status => statusLabels[status])}>
          {index => statuses[index] === "passed" ? (
            <span className="mb-2 grid h-9 w-full place-items-center rounded bg-emerald-100 text-emerald-800">
              <FaCheck />
            </span>
          ) : (
            <span className="mb-2 grid h-9 w-full place-items-center rounded bg-amber-100 text-amber-900">!</span>
          )}
        </DailyChart>
      )}
      <div className="mt-4 space-y-1 text-sm text-slate-600">
        <p>Daily HTTP samples cover routes, security headers and public artifacts.</p>
        <p>
          <strong className="text-slate-900">Last pass</strong>{" "}
          {lastPass ? timestamp(lastPass.observedAt) : "Unavailable"}
          {lastPass && now - Date.parse(lastPass.observedAt) >= 7 * dayMs && " (stale)"}
        </p>
        {Object.entries(statusLabels).map(([status, label]) => {
          const count = statuses.filter(item => item === status).length
          return status !== "passed" && count > 0 && health.length > 0
            ? <p className="font-bold text-amber-900" key={status}>{label} ({count})</p>
            : null
        })}
      </div>
      {health.length > 0 && (
        <details className="mt-2 border-t border-slate-200 text-sm">
          <summary className={summaryStyle}>Production check history</summary>
          <p className="mb-3 text-slate-600">
            Each pass requires all three checks. A missed day has no scheduled run.
          </p>
          <ol role="list" className="divide-y divide-slate-200">
            {days.map((day, index) => {
              const sample = health[index]
              return (
                <li key={day} className="space-y-1 py-3">
                  <div className="flex flex-wrap justify-between gap-x-2 font-bold">
                    {sample ? timestamp(sample.observedAt) : dateFormat.format(new Date(day))}
                    {sample && <RunLink id={sample.runId} />}
                  </div>
                  <CheckResult sample={sample} />
                </li>
              )
            }).reverse()}
          </ol>
        </details>
      )}
    </div>
  )
}

export default function DeploymentSnapshot({ data = snapshot }) {
  const [now] = useState(Date.now)
  const { snapshotAt, releases, health } = data
  const days = snapshotDays(snapshotAt)
  const stale = now - Date.parse(snapshotAt) >= 7 * dayMs
  return (
    <section aria-labelledby="deployment-snapshot" className="mc-panel mt-5 min-w-0 wrap-anywhere px-[12px] py-5 sm:p-6">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-200 pb-4">
        <h2 id="deployment-snapshot" className="text-2xl font-black">Deployment snapshot</h2>
        <p className="text-sm font-bold text-slate-600">
          {dateFormat.formatRange(new Date(days[0]), new Date(days[6]))} UTC
        </p>
      </header>
      <div className="grid min-w-0 gap-5 py-5 md:grid-cols-2 md:gap-10">
        <ReleaseHistory releases={releases} days={days} />
        <CheckHistory days={days} health={health} now={now} />
      </div>
      <footer className="flex flex-wrap justify-between gap-2 border-t border-slate-200 pt-4 text-sm text-slate-600">
        <p>
          Captured {timestamp(snapshotAt)}. Refreshed manually.
          {stale && <strong className="text-amber-900"> Stale (7+ days old).</strong>}
        </p>
        <p>Checks sample production only at run time.</p>
        <p>Sources{" "}
          <a className={linkStyle} href={`${repo}/releases`}>GitHub releases</a> and{" "}
          <a className={linkStyle} href={`${repo}/actions`}>Actions runs</a>
        </p>
      </footer>
    </section>
  )
}
