import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// Types matching Rust backend events
export interface TerminalOutputEvent {
  id: string;
  data: string;
}

export interface TerminalExitEvent {
  id: string;
  exitCode: number | null;
}

export interface UseTerminalOptions {
  /** Names the shell in the backend; fixed for the life of the component. */
  id: string;
  onOutput: (data: string) => void;
  onExit: (exitCode: number | null) => void;
  shell?: string;
  cwd?: string;
}

export type ShellState = "connecting" | "connected" | "exited" | "failed";

export interface UseTerminalReturn {
  shellState: ShellState;
  /** Start the shell. Resolves to false when it could not start, or is no longer wanted. */
  createTerminal: () => Promise<boolean>;
  writeTerminal: (data: string) => Promise<void>;
  resizeTerminal: (rows: number, cols: number) => Promise<void>;
}

// Single process-wide terminal-output/terminal-exit listeners (#264). Each
// useTerminal registers its callbacks in this map keyed by terminal id; the two
// global listeners dispatch each event to the one matching terminal. Replaces the
// previous per-terminal `listen()` pair, so one PTY output event wakes ONE
// callback instead of all N open terminals' listeners.
interface TerminalCallbacks {
  onOutput: (data: string) => void;
  onExit: (exitCode: number | null) => void;
}
const terminalCallbacks = new Map<string, TerminalCallbacks>();
let globalListeners: Promise<void> | null = null;

function ensureGlobalTerminalListeners(): Promise<void> {
  if (!globalListeners) {
    globalListeners = (async () => {
      await listen<TerminalOutputEvent>("terminal-output", (event) => {
        terminalCallbacks.get(event.payload.id)?.onOutput(event.payload.data);
      });
      await listen<TerminalExitEvent>("terminal-exit", (event) => {
        terminalCallbacks.get(event.payload.id)?.onExit(event.payload.exitCode);
      });
    })();
  }
  return globalListeners;
}

export function useTerminal({ id, onOutput, onExit, shell, cwd }: UseTerminalOptions): UseTerminalReturn {
  const [shellState, setShellState] = useState<ShellState>("connecting");

  // Store callbacks in refs to avoid re-subscribing on every render
  const onOutputRef = useRef(onOutput);
  const onExitRef = useRef(onExit);
  onOutputRef.current = onOutput;
  onExitRef.current = onExit;

  // True from createTerminal until unmount.
  const aliveRef = useRef(false);

  const createTerminal = useCallback(async () => {
    aliveRef.current = true;
    try {
      // Register this terminal's callbacks with the shared listener before
      // creating the session (#264). The wrappers read the refs so callbacks
      // stay live without re-registering.
      await ensureGlobalTerminalListeners();
      if (!aliveRef.current) return false; // unmounted meanwhile: nothing would end this shell
      terminalCallbacks.set(id, {
        onOutput: (data) => onOutputRef.current(data),
        onExit: (exitCode) => {
          setShellState("exited");
          onExitRef.current(exitCode);
        },
      });

      await invoke("create_terminal", {
        id,
        shell: shell ?? null,
        cwd: cwd ?? null,
      });

      setShellState("connected");
      return true;
    } catch (err) {
      console.error("Failed to start terminal:", err);
      terminalCallbacks.delete(id);
      setShellState("failed");
      return false;
    }
  }, [id, shell, cwd]);

  const writeTerminal = useCallback(async (data: string) => {
    if (!aliveRef.current) return;
    try {
      await invoke("write_terminal", { id, data });
    } catch (err) {
      console.warn("Failed to write to terminal:", err);
    }
  }, [id]);

  const resizeTerminal = useCallback(async (rows: number, cols: number) => {
    try {
      await invoke("resize_terminal", { id, rows, cols });
    } catch (err) {
      // Resize errors are non-critical, just log them
      console.warn("Failed to resize terminal:", err);
    }
  }, [id]);

  // End the shell on unmount
  useEffect(() => {
    return () => {
      if (!aliveRef.current) return;
      aliveRef.current = false;
      terminalCallbacks.delete(id);
      invoke("destroy_terminal", { id }).catch(() => {
        // It may already be gone
      });
    };
  }, [id]);

  return { shellState, createTerminal, writeTerminal, resizeTerminal };
}
