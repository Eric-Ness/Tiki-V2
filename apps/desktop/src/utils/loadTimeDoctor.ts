/**
 * Load-time doctor (#312): run `tiki_doctor` when a project loads and surface
 * the artifact-drift findings without the user opening Settings → Diagnostics.
 *
 * Only the classes that silently re-accumulate are surfaced here: finished
 * release defs still in the active `releases/` location, stale active plans
 * for finished issues (#301), and runtime state tracked in git (#307). The
 * full report, with its Fix buttons, stays in the Diagnostics panel; the
 * toast links there.
 *
 * Pure apart from the injected dependencies, so it is unit-tested without a
 * DOM or Tauri.
 */

import type { DiagnosticsReport } from "./diagnosticsSummary";

/** One line per drift class found, or [] when the project is clean. */
export function loadTimeFindings(report: DiagnosticsReport): string[] {
  const out: string[] = [];
  const staleDefs = report.releaseChecks.filter((c) => c.location === "active" && c.status !== "active");
  if (staleDefs.length > 0) {
    out.push(
      `${staleDefs.length} finished release def(s) still active: ${staleDefs.map((c) => c.version).join(", ")}`
    );
  }
  if (report.staleActivePlans.length > 0) {
    out.push(
      `${report.staleActivePlans.length} stale plan(s) for finished issues: ${report.staleActivePlans
        .map((p) => `#${p.issue}`)
        .join(", ")}`
    );
  }
  const tracked = report.trackedRuntimeState ?? [];
  if (tracked.length > 0) {
    out.push(`runtime state tracked in git: ${tracked.join(", ")}`);
  }
  return out;
}

/** The toast text for a report, or null when there is nothing to surface. */
export function loadTimeDoctorMessage(report: DiagnosticsReport): string | null {
  const findings = loadTimeFindings(report);
  if (findings.length === 0) return null;
  return `Tiki Doctor: ${findings.join("; ")}.`;
}

export interface LoadTimeDoctorDeps {
  runDoctor: (tikiPath: string) => Promise<DiagnosticsReport>;
  notify: (message: string, openDiagnostics: () => void) => void;
  openDiagnostics: () => void;
}

/**
 * Run the doctor for `tikiPath` and notify when it finds drift. Never throws:
 * a failing doctor must not disturb project loading. Returns the message
 * shown (or null) so callers and tests can see what happened.
 */
export async function runLoadTimeDoctor(tikiPath: string, deps: LoadTimeDoctorDeps): Promise<string | null> {
  try {
    const report = await deps.runDoctor(tikiPath);
    const message = loadTimeDoctorMessage(report);
    if (message) deps.notify(message, deps.openDiagnostics);
    return message;
  } catch (err) {
    console.warn("load-time tiki_doctor failed:", err);
    return null;
  }
}
