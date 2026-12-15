import { useMemo } from "react";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { WorkProgressCard } from "./WorkProgressCard";
import type { WorkContext } from "../work/WorkCard";
import { useIssuesStore, useTikiStateStore } from "../../stores";
import {
  useActiveWorkSources,
  useActiveWorkSourcesStore,
  type PlanPhaseRecord,
} from "../../hooks/useActiveWorkSources";
import { deriveWorkCardView, issueNumberOfWork, type WorkCardView } from "../../utils/workDisplay";
import "./StateSection.css";

interface StateSectionProps {
  activeWork: Record<string, WorkContext>;
  staleFlags?: Record<string, boolean>;
}

export function StateSection({ activeWork, staleFlags }: StateSectionProps) {
  const workEntries = Object.entries(activeWork);
  const activeCount = workEntries.length;

  // One derivation everywhere (#310): each card's status comes from
  // deriveDisplayStatus with history + GitHub (the fetched list, or a by-number
  // fetch for issues it lacks), and EXECUTE N/M from the plan file (#246).
  useActiveWorkSources();
  const fetchedIssues = useIssuesStore((s) => s.issues);
  const backfill = useActiveWorkSourcesStore((s) => s.issues);
  const plans = useActiveWorkSourcesStore((s) => s.plans);
  const recentIssues = useTikiStateStore((s) => s.recentIssues);
  const recentReleases = useTikiStateStore((s) => s.recentReleases);

  const views = useMemo(() => {
    const history = { recentIssues, recentReleases };
    const out: Record<string, { view: WorkCardView; planPhases?: PlanPhaseRecord[]; githubUrl?: string }> = {};
    for (const [key, work] of Object.entries(activeWork)) {
      const num = issueNumberOfWork(key, work);
      const ghIssue = num === null ? undefined : fetchedIssues.find((i) => i.number === num) ?? backfill[num];
      const planPhases = num === null ? undefined : plans[num];
      out[key] = {
        planPhases,
        githubUrl: ghIssue?.url,
        view: deriveWorkCardView({
          workId: key,
          work,
          githubIssueState: ghIssue?.state ?? null,
          history,
          stale: staleFlags?.[key] ?? false,
          planPhases: planPhases ?? null,
        }),
      };
    }
    return out;
  }, [activeWork, fetchedIssues, backfill, plans, recentIssues, recentReleases, staleFlags]);

  const stateIcon = (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M2 8H4L5.5 4L7.5 12L9.5 6L11 8H14"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );

  return (
    <CollapsibleSection
      title="Active Work"
      icon={stateIcon}
      badge={activeCount > 0 ? activeCount : undefined}
      className="state-section"
    >
      <div className="state-section-content">
        {workEntries.length === 0 ? (
          <div className="state-section-empty" />
        ) : (
          <div className="state-section-list">
            {workEntries.map(([key, work]) => (
              <WorkProgressCard
                key={key}
                workId={key}
                work={work}
                view={views[key].view}
                planPhases={views[key].planPhases}
                githubUrl={views[key].githubUrl}
                isStale={staleFlags?.[key] ?? false}
              />
            ))}
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}
