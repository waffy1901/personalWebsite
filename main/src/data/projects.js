import { hackathonPrototypeSummary as hackathonPrototype } from "./hackathonPrototypeSummary.js"
import cdcLogo from "../images/cdcLogo.png"
import cdcLogoWebp from "../images/cdcLogo.webp"
import campusDiscoveryServiceLogo from "../images/discoveryServiceLogo.png"
import campusDiscoveryServiceLogoWebp from "../images/discoveryServiceLogo.webp"
import jobSearchLogo from "../images/jobSearchLogo.png"
import jobSearchLogoWebp from "../images/jobSearchLogo.webp"
import nflDashboard from "../images/nflDashboard.webp"

const nflProjectId = "nfl-performance-analytics"

export const projectsPage = {
  title: "Practical builds for real workflows",
  description:
    "Public health reconciliation, NFL analytics, mobile apps, and an AI-assisted Jira-to-GKE delivery prototype.",
}

export const projectStats = [
  {
    id: "repos",
    icon: "branch",
    value: "4",
    label: "Repos",
  },
  {
    id: "data-apps",
    icon: "database",
    value: "3",
    label: "Data Apps",
  },
  {
    id: "mobile",
    icon: "mobile",
    value: "2",
    label: "Mobile",
  },
]

export const projects = [
  {
    id: "cdc-data-reconciliation",
    title: "CDC Data Reconciliation",
    techStack: "Python, FastAPI, SQLite, React, Tailwind CSS",
    summary:
      "Automated infectious-disease case-count reconciliation between state health departments and CDC datasets.",
    outcome: "Saved 5000+ hours of manual reconciliation annually.",
    github: "https://github.com/waffy1901/CDC-Data-Reconciliation",
    logo: cdcLogo,
    logoWebp: cdcLogoWebp,
    logoWidth: 275,
    logoHeight: 183,
  },
  {
    id: nflProjectId,
    title: "NFL Performance Analytics",
    path: `/projects/#${nflProjectId}`,
    liveUrl: "https://nfl-performance-analytics.netlify.app/",
    techStack: "Python, DuckDB, Next.js, TypeScript, GitHub Actions, Netlify",
    summary:
      "Dashboard for comparing NFL teams by regular-season results, scoring trends, and league rankings.",
    outcome: "Explore 10 completed seasons of team and player stats (2016-2025).",
    github: "https://github.com/waffy1901/nfl-performance-analytics",
    logo: nflDashboard,
    logoWidth: 640,
    logoHeight: 400,
  },
  {
    id: "job-search-aid",
    title: "Job Search Aid",
    techStack: "Kotlin, Google Firebase, Cloud Firestore, XML, Adzuna API",
    summary:
      "Android job-search support application with FAQs, resume templates, FirebaseAuth sign-in, Firestore-backed profile metadata, saved jobs, user preferences, and Adzuna job search.",
    outcome: "Fetches Adzuna jobs by preferred title, location, and search radius.",
    github: "https://github.com/waffy1901/jobSearchAid",
    logo: jobSearchLogo,
    logoWebp: jobSearchLogoWebp,
    logoWidth: 259,
    logoHeight: 194,
  },
  {
    id: "campus-discovery-service",
    title: "Campus Discovery Service",
    techStack: "Node.js, MongoDB, Java, XML",
    summary:
      "Campus event discovery and registration application for Georgia Tech students and organizers.",
    outcome: "Gives students access to event capacities, details, and waitlists.",
    github: "https://github.com/waffy1901/campusDiscoveryService",
    logo: campusDiscoveryServiceLogo,
    logoWebp: campusDiscoveryServiceLogoWebp,
    logoWidth: 300,
    logoHeight: 168,
  },
  hackathonPrototype,
]
