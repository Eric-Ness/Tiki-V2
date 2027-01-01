import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DiagnosticsReport } from "../diagnosticsSummary";
import { diagnosticsSummary } from "../diagnosticsSummary";
import { loadTimeDoctorMessage, loadTimeFindings, runLoadTimeDoctor } from "../loadTimeDoctor";

function report(overrides: Partial<DiagnosticsReport> = {}): DiagnosticsReport {
  return {
    frameworkVersion: "1.0.0",
    stateValid: true,
    schemaVersion: 1,
    activeWorkCount: 0,
    releaseChecks: [{ version: "v1.0.0", location: "active", status: "active", archivedButActive: false }],
    recentReleasesMissingJson: [],
    reconcilerHookInstalled: true,
    unresolvedScriptPaths: [],
    copyInstallDetected: true,
    unverifiedShippedCriteria: [],
    staleActivePlans: [],
    trackedRuntimeState: [],
    legacyArtifacts: { legacyCommandFiles: [], orphanedStateView: false },
    workflowFindings: { total: 0, byKind: {}, recent: [] },
    ...overrides,
  };
}

const STALE_DEF = { version: "v0.9.0", location: "active" as const, status: "shipped", archivedButActive: false };
const STALE_PLAN = { issue: 42, planPath: "plans/issue-42.json", newestTimestamp: null };

describe("loadTimeDoctor (#312)", () => {
  it("is silent for a clean project", () => {
    expect(loadTimeFindings(report())).toEqual([]);
    expect(loadTimeDoctorMessage(report())).toBeNull();
  });

  it("surfaces stale defs, stale plans and tracked runtime state", () => {
    const msg = loadTimeDoctorMessage(
      report({
        releaseChecks: [STALE_DEF],
        staleActivePlans: [STALE_PLAN],
        trackedRuntimeState: [".tiki/state.json"],
      })
    );
    expect(msg).toContain("v0.9.0");
    expect(msg).toContain("#42");
    expect(msg).toContain(".tiki/state.json");
  });

  it("ignores the benign archivedButActive residue", () => {
    expect(
      loadTimeFindings(
        report({ releaseChecks: [{ version: "v0.8.0", location: "archive", status: "active", archivedButActive: true }] })
      )
    ).toEqual([]);
  });

  it("runs the doctor on load and notifies with a link to Diagnostics, without opening it", async () => {
    const runDoctor = vi.fn(async () => report({ releaseChecks: [STALE_DEF] }));
    const notify = vi.fn();
    const openDiagnostics = vi.fn();
    const msg = await runLoadTimeDoctor("/p/.tiki", { runDoctor, notify, openDiagnostics });
    expect(runDoctor).toHaveBeenCalledWith("/p/.tiki");
    expect(msg).toContain("v0.9.0");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(openDiagnostics).not.toHaveBeenCalled();
    // The toast action opens Diagnostics.
    notify.mock.calls[0][1]();
    expect(openDiagnostics).toHaveBeenCalledTimes(1);
  });

  it("does not notify for a clean project, and never throws when the doctor fails", async () => {
    const notify = vi.fn();
    expect(await runLoadTimeDoctor("/p/.tiki", { runDoctor: async () => report(), notify, openDiagnostics: vi.fn() })).toBeNull();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await runLoadTimeDoctor("/p/.tiki", {
        runDoctor: async () => {
          throw new Error("no tauri");
        },
        notify,
        openDiagnostics: vi.fn(),
      })
    ).toBeNull();
    warn.mockRestore();
    expect(notify).not.toHaveBeenCalled();
  });

  it("App wires the load-time doctor to the project's tiki path", () => {
    const app = readFileSync(join(__dirname, "..", "..", "App.tsx"), "utf-8");
    expect(app).toMatch(/useLoadTimeDoctor\(tikiPath\)/);
  });
});

describe("diagnosticsSummary: tracked runtime state (#307)", () => {
  it("warns when state.json is tracked in git", () => {
    const s = diagnosticsSummary(report({ trackedRuntimeState: [".tiki/state.json", ".tiki/journal.ndjson"] }));
    expect(s.status).toBe("warnings");
    expect(s.findings.some((f) => f.level === "warn" && f.message.includes(".tiki/state.json"))).toBe(true);
  });

  it("stays healthy when nothing is tracked", () => {
    expect(diagnosticsSummary(report()).status).toBe("healthy");
  });
});

it("accepts a report from an older backend that lacks trackedRuntimeState", () => {
  expect(loadTimeFindings(report({ trackedRuntimeState: undefined }))).toEqual([]);
});
