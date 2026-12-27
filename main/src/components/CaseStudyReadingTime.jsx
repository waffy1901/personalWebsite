import React from "react";
import readingMinutes from "../data/caseStudyReadingMinutes.json";

export default function CaseStudyReadingTime({ slug }) {
  const minutes = readingMinutes[slug];
  if (!minutes) return null;

  return (
    <p className="mt-1 text-sm text-slate-300">
      About {minutes} {minutes === 1 ? "minute" : "minutes"} to read
    </p>
  );
}
