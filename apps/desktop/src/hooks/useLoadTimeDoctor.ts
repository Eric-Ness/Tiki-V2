import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useToastStore } from "../stores/toastStore";
import { useLayoutStore } from "../stores/layoutStore";
import type { DiagnosticsReport } from "../utils/diagnosticsSummary";
import { runLoadTimeDoctor } from "../utils/loadTimeDoctor";

/** How long the load-time doctor toast stays up (ms). */
const DOCTOR_TOAST_MS = 15000;

/**
 * Run `tiki_doctor` once per loaded project (#312) and show a warning toast
 * with an "Open Diagnostics" action when release defs, plans or runtime state
 * have drifted. Re-runs only when the project's `.tiki` path changes.
 */
export function useLoadTimeDoctor(tikiPath: string): void {
  const checked = useRef<string | null>(null);
  useEffect(() => {
    if (!tikiPath || checked.current === tikiPath) return;
    checked.current = tikiPath;
    void runLoadTimeDoctor(tikiPath, {
      runDoctor: (p) => invoke<DiagnosticsReport>("tiki_doctor", { tikiPath: p }),
      notify: (message, open) =>
        useToastStore.getState().addToast(message, "warning", DOCTOR_TOAST_MS, {
          label: "Open Diagnostics",
          onClick: open,
        }),
      openDiagnostics: () => useLayoutStore.getState().setActiveView("settings"),
    });
  }, [tikiPath]);
}
