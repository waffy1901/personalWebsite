import React from "react";
import { projectTechnicalNotes } from "../data/projectTechnicalNotes.js";

export default function ProjectTechnicalNotes({ id, title }) {
  return (
    <>
      <div
        role="group"
        aria-label={`${title} technical details`}
        tabIndex={0}
        className="mt-4 max-h-64 overflow-y-auto pr-2 focus:outline-hidden focus:ring-2 focus:ring-[#2563EB] focus:ring-offset-2 focus:ring-offset-[#0B1220]"
      >
        <ul className="space-y-3">
          {projectTechnicalNotes[id].map((note) => (
            <li key={note} className="flex gap-3 text-sm leading-relaxed text-slate-200">
              <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-[#20A875]" />
              <span>{note}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="mt-3 text-xs text-slate-400">Scroll for all technical notes.</p>
    </>
  );
}
