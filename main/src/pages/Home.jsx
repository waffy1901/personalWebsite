import React, { useSyncExternalStore } from "react";
import { Link } from "react-router";
import {
  FaArrowRight,
  FaChartLine,
  FaCogs,
  FaDownload,
  FaMapMarkerAlt,
  FaNetworkWired,
  FaRegClock,
  FaServer,
} from "react-icons/fa";
import {
  ImpactBand,
  PageContainer,
  PageShell,
  PresentationPanel,
  StackChips,
  StatusBadge,
  SystemDiagram,
} from "../components/MissionControl.jsx";
import SocialLinks from "../components/SocialLinks";
import CurrentRoleCaseStudyLinks from "../components/CurrentRoleCaseStudyLinks.jsx";
import { profile, resume } from "../data/profile";
import { currentRoleHighlights, currentRoleSummary } from "../data/currentRoleHighlights.js";
import { professionalIdentity } from "../data/siteIdentity.js";
import { homeContent } from "../data/home.js";
import { autoscalingLatencyImpact } from "../data/impactMetrics.js";
import { kubernetesAutoscalingSeo } from "../data/caseStudySeo.js";
import { trackEvent } from "../utils/analytics";
import { createRouteIntentHandlers } from "../utils/routePrefetch.js";

const focusAreas = [
  "Kubernetes automation",
  "Cloud Spanner",
  "Workload Identity",
  "Deployment automation",
  "Observability",
  "High-throughput systems",
];



const autoscalingNodes = [
  {
    label: "Traffic baseline",
    detail: "24.9M req/wk",
    tone: "blue",
    icon: FaNetworkWired,
  },
  {
    label: "Autoscaling policy",
    detail: "50-100 pods",
    tone: "orange",
    icon: FaServer,
  },
  {
    label: "Grafana",
    detail: "Latency + errors",
    tone: "green",
    icon: FaRegClock,
  },
  {
    label: "Throughput",
    detail: "34.8M req/wk",
    tone: "blue",
    icon: FaChartLine,
  },
  {
    label: "CPU pressure",
    detail: "26% lower",
    tone: "purple",
    icon: FaCogs,
  },
  {
    label: "Recovery",
    detail: "89% fewer errors",
    tone: "orange",
    icon: FaArrowRight,
  },
];

const routeCards = [
  {
    label: "Case Studies",
    to: "/case-studies/",
    title: "Production outcomes",
    detail: "Reliability, deployment recovery, and data systems with measurable results.",
  },
  {
    label: "Experience",
    to: "/experience/",
    title: "Career story",
    detail: "Platform ownership, release governance, infrastructure auth, and recovery work.",
  },
  {
    label: "Projects",
    to: "/projects/",
    title: "Build portfolio",
    detail: "Public health, NFL analytics, mobile apps, and a Jira-to-GKE hackathon prototype.",
  },
];

const autoscalingCasePath = `/case-studies/${kubernetesAutoscalingSeo.slug}/`;

// Match the hero's lg side-by-side layout before creating its only image element.
const desktopHeroQuery = "(min-width: 1024px)";
const isDesktopHero = () => {
  if (typeof window === "undefined") return false;
  return typeof window.matchMedia === "function"
    ? window.matchMedia(desktopHeroQuery).matches
    : window.innerWidth >= 1024;
};
const subscribeDesktopHero = (notify) => {
  if (typeof window === "undefined") return () => {};
  if (typeof window.matchMedia !== "function") {
    window.addEventListener("resize", notify);
    return () => window.removeEventListener("resize", notify);
  }
  const media = window.matchMedia(desktopHeroQuery);
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", notify);
    return () => media.removeEventListener("change", notify);
  }
  // Older MediaQueryList implementations use the listener pair instead.
  media.addListener?.(notify);
  return () => media.removeListener?.(notify);
};
const serverDesktopHero = () => false;

function Home() {
  const desktopHero = useSyncExternalStore(subscribeDesktopHero, isDesktopHero, serverDesktopHero);

  return (
    <PageShell>
      <section className="mc-dark-field px-3 py-4 text-white sm:px-5 sm:py-7">
        <PageContainer className="max-w-7xl py-0 sm:py-0">
          <PresentationPanel className="p-4 sm:p-6 lg:p-8">
            <div className="relative z-10 grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(20rem,0.85fr)] lg:items-center">
              <div className="mc-rise">
                <p className="text-xs font-black uppercase tracking-[0.18em] text-[#FFB077]">
                  {professionalIdentity.headline}
                </p>
                <div className="mc-line-reveal mt-3 h-px w-40 bg-[#F96302]" aria-hidden="true" />

                <h1 className="mt-5 max-w-4xl break-words text-5xl font-black leading-none sm:text-7xl">
                  {profile.name}
                </h1>
                <p className="mt-4 max-w-3xl break-words text-2xl font-black leading-tight text-white sm:text-3xl">
                  I build production systems that stay reliable under pressure.
                </p>
                <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-300 sm:text-lg">
                  {currentRoleSummary}
                </p>
                <div className="mt-5 flex flex-wrap gap-3">
                  <a
                    href={resume.pdf}
                    download
                    onClick={() =>
                      trackEvent("resume_download", {
                        placement: "home_header",
                      })
                    }
                    className="mc-button-primary"
                  >
                    <FaDownload className="mr-2" aria-hidden="true" />
                    Download Resume
                  </a>
                  <Link to="/contact/" className="mc-button-secondary">
                    Contact
                    <FaArrowRight className="ml-2" aria-hidden="true" />
                  </Link>
                </div>

                <Link
                  to={homeContent.proofPath}
                  {...createRouteIntentHandlers(homeContent.proofPath)}
                  className="mt-4 inline-flex max-w-full scroll-mt-48 items-center gap-2 rounded-sm text-sm font-bold leading-relaxed text-[#FFB077] underline underline-offset-4 hover:text-white focus:outline-hidden focus:ring-2 focus:ring-[#F96302] focus:ring-offset-2 focus:ring-offset-[#0B1220]"
                >
                  <span className="min-w-0 break-words">{homeContent.proofLink}</span>
                  <FaArrowRight className="shrink-0" aria-hidden="true" />
                </Link>

                <ul aria-label="Recent engineering outcomes" className="mt-5 max-w-2xl space-y-3 text-sm leading-relaxed text-slate-200 sm:text-base">
                  {currentRoleHighlights.map((highlight) => (
                    <li key={highlight} className="flex gap-3">
                      <span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-[#F96302]" aria-hidden="true" />
                      <span className="min-w-0 break-words">{highlight}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-4 flex items-center gap-2 text-sm text-slate-400">
                  <FaMapMarkerAlt className="h-3 w-3 text-[#F96302]" aria-hidden="true" />
                  Atlanta, GA
                </p>
                <StackChips items={focusAreas} className="mt-5" />
              </div>

              <aside className="relative mx-auto w-full max-w-[14rem] sm:max-w-[18rem] lg:mr-0 lg:max-w-[22rem]">
                <div className="absolute -right-3 -top-3 h-28 w-28 border-r-4 border-t-4 border-[#B3A369]" aria-hidden="true" />
                <div className="absolute -bottom-3 -left-3 h-28 w-28 border-b-4 border-l-4 border-[#F96302]" aria-hidden="true" />

                <div className="relative overflow-hidden rounded-3xl border border-white/15 bg-white/5 p-2 shadow-[0_26px_80px_rgba(0,0,0,0.36)]">
                  <picture>
                    <source
                      type="image/webp"
                      srcSet={profile.profilePictureSources.webp}
                      sizes="(min-width: 1024px) 20.875rem, (min-width: 640px) 16.875rem, 12.875rem"
                    />
                    <img
                      src={profile.profilePicture}
                      alt={profile.name}
                      width="675"
                      height="900"
                      loading={desktopHero ? "eager" : "lazy"}
                      fetchPriority={desktopHero ? "high" : "auto"}
                      decoding="async"
                      className="h-64 w-full rounded-2xl object-cover object-center sm:h-80 lg:h-[26rem]"
                    />
                  </picture>
                </div>


              </aside>
            </div>


          </PresentationPanel>
        </PageContainer>
      </section>

      <section className="bg-[#F4F1EA]">
        <PageContainer className="space-y-8">
          <div className="mc-home-impact">
            <ImpactBand items={homeContent.impactMetrics} className="mc-home-impact-band" />
          </div>

          <CurrentRoleCaseStudyLinks />

          <div className="grid gap-6 lg:grid-cols-[0.85fr_1.15fr] lg:items-center">
            <div>
              <p className="mc-eyebrow">Platform engineering</p>
              <h2 className="break-words text-4xl font-black leading-tight text-[#0B1220]">
                {homeContent.reliabilityHeading}
              </h2>
            </div>
            <p className="text-lg leading-relaxed text-slate-600">
              {profile.intro}
            </p>
            <div className="border-t border-slate-300 pt-5 lg:col-span-2">
              <h3 className="text-lg font-black text-[#0B1220]">How I build</h3>
              <ul role="list" className="mt-3 grid gap-4 sm:grid-cols-2">
                {homeContent.engineeringPrinciples.map(({ title, detail, linkLabel, to }) => (
                  <li key={to} className="min-w-0">
                    <p className="font-bold text-[#0B1220]">{title}</p>
                    <p className="mt-1 text-sm leading-relaxed text-slate-600">{detail}</p>
                    <Link
                      to={to}
                      {...createRouteIntentHandlers(to)}
                      className="mt-2 inline-block max-w-full rounded-sm text-sm font-bold text-[#1D4ED8] underline underline-offset-4 wrap-break-word focus:outline-hidden focus:ring-2 focus:ring-[#2563EB] focus:ring-offset-2"
                    >
                      {linkLabel}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </PageContainer>
      </section>

      <section className="mc-blue-section text-white">
        <PageContainer className="grid gap-8 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] lg:items-center">
          <div>
            <StatusBadge tone="orange" surface="dark">Production reliability case study</StatusBadge>
            <h2 className="mt-5 text-4xl font-black leading-tight sm:text-5xl">
              Kubernetes autoscaling for transaction-critical services.
            </h2>
            <p className="mt-5 text-lg leading-relaxed text-[#DCE8FF]">
              A core service moved from fixed static capacity to validated dynamic
              scaling, improving latency, errors, throughput, and CPU efficiency
              under production traffic.
            </p>
            <Link
              to={autoscalingCasePath}
              {...createRouteIntentHandlers(autoscalingCasePath)}
              className="mc-button-primary mt-7"
            >
              Read the Kubernetes autoscaling case study
              <FaArrowRight className="ml-2" aria-hidden="true" />
            </Link>
          </div>

          <div className="rounded-[1.75rem] border border-white/10 bg-white/[0.075] p-4 shadow-[0_24px_70px_rgba(0,0,0,0.22)] sm:p-5">
            <SystemDiagram
              centerLabel="Autoscaling rollout"
              centerDetail="Production reliability"
              nodes={autoscalingNodes}
              caption="The rollout connected traffic baselines, Kubernetes scaling behavior, and observability signals before declaring the outcome."
            />
            <ImpactBand
              label="Kubernetes autoscaling metrics"
              surface="dark"
              className="mc-impact-band-compact mt-5 lg:grid-cols-4"
              items={[
                { value: autoscalingLatencyImpact.value, label: autoscalingLatencyImpact.label },
                { value: "89%", label: "fewer errors", tone: "orange" },
                { value: "26%", label: "lower CPU" },
                { value: "50-100", label: "dynamic pods" },
              ]}
            />
          </div>
        </PageContainer>
      </section>

      <section className="bg-[#E8EDF2]">
        <PageContainer className="space-y-8">
          <div>
            <p className="mc-eyebrow">Explore</p>
            <h2 className="max-w-3xl break-words text-4xl font-black leading-tight text-[#0B1220]">
              {homeContent.exploreHeading}
            </h2>
          </div>

          <div className="grid gap-4 lg:grid-cols-3" aria-label="Portfolio routes">
            {routeCards.map((card) => (
              <Link
                key={card.to}
                to={card.to}
                className="mc-panel group block p-5 transition hover:-translate-y-1 hover:border-[#2563EB]/40 focus:outline-hidden focus:ring-2 focus:ring-[#2563EB] focus:ring-offset-2 motion-reduce:hover:translate-y-0"
              >
                <p className="text-xs font-black uppercase text-[#2563EB]">{card.label}</p>
                <h3 className="mt-3 text-2xl font-black text-[#0B1220]">{card.title}</h3>
                <p className="mt-3 text-sm leading-relaxed text-slate-600">{card.detail}</p>
                <span className="mt-5 inline-flex items-center text-sm font-black text-[#0B1220]">
                  Open
                  <FaArrowRight
                    className="ml-2 text-[#F96302] transition group-hover:translate-x-1 motion-reduce:group-hover:translate-x-0"
                    aria-hidden="true"
                  />
                </span>
              </Link>
            ))}
          </div>

          <nav aria-label="More recent engineering evidence" className="mc-panel p-5">
            <p className="text-sm font-black uppercase text-slate-500">More recent evidence</p>
            <ul className="mt-4 space-y-3">
              {homeContent.secondaryEvidence.map((item) => (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    {...createRouteIntentHandlers(item.to)}
                    className="inline-flex max-w-full items-center gap-2 rounded-sm font-bold text-[#1D4ED8] underline underline-offset-4 focus:outline-hidden focus:ring-2 focus:ring-[#2563EB] focus:ring-offset-2"
                  >
                    <span className="min-w-0 break-words">{item.label}</span>
                    <FaArrowRight className="shrink-0" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          <div className="mc-panel p-5">
            <p className="text-sm font-black uppercase text-slate-500">Connect</p>
            <SocialLinks placement="home" className="mt-4 flex flex-wrap gap-2" />
          </div>
        </PageContainer>
      </section>
    </PageShell>
  );
}

export default Home;
