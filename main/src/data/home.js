import { legacyDeploymentRecoverySeo, orderReconciliationSeo } from "./caseStudySeo.js";
import { hackathonPrototypeIdentity } from "./hackathonPrototypeIdentity.js";
import {
  autoscalingLatencyImpact,
  bookingSecurityImpact,
  orderReconciliationImpact,
  paymentTriageImpact,
} from "./impactMetrics.js";

export const homeContent = {
  impactMetrics: [
    bookingSecurityImpact,
    orderReconciliationImpact,
    paymentTriageImpact,
    autoscalingLatencyImpact,
  ],
  proofLink: "Explore recent backend and platform engineering work",
  proofPath: "/experience/",
  reliabilityHeading: "Production reliability from deployment to recovery.",
  engineeringPrinciples: [
    {
      title: "Make sure you can ship the fix.",
      detail: "Before rotating production credentials, I verify that the affected services can build and deploy.",
      linkLabel: "Legacy deployment recovery",
      to: `/case-studies/${legacyDeploymentRecoverySeo.slug}/`,
    },
    {
      title: "Give scheduled jobs their own identity.",
      detail: "I use workload identity for recurring jobs and grant each job only the access it needs.",
      linkLabel: "Production order reconciliation",
      to: `/case-studies/${orderReconciliationSeo.slug}/`,
    },
  ],
  exploreHeading: "Secure delivery, production data workflows, and practical builds.",
  secondaryEvidence: [
    {
      label: "Production incident response and recovery",
      to: "/experience/#production-recovery",
    },
    {
      label: `October hackathon: ${hackathonPrototypeIdentity.title}`,
      to: hackathonPrototypeIdentity.path,
    },
  ],
};
