import { useCallback, useRef } from "react";

/**
 * Guards a fetch against late answers (project switch, filter change, double
 * refresh). Call the returned function when a fetch starts; it returns a check
 * that stays true only while that fetch is the newest one. `key` names what is
 * being loaded (the project path): a fetch started by a leftover callback for
 * an older key is never current, and does not cancel the newer one.
 */
export function useLatestRequest(key: string | null | undefined): () => () => boolean {
  const seq = useRef(0);
  const currentKey = useRef(key);
  currentKey.current = key;
  return useCallback(() => {
    if (currentKey.current !== key) return () => false;
    const mine = ++seq.current;
    return () => mine === seq.current && currentKey.current === key;
  }, [key]);
}
