import { useTikiSyncStatusStore, type InvalidWorkEntry, type SyncChannel } from "../../stores";
import "./TikiSyncStatus.css";

const CHANNEL_NAME: Record<SyncChannel, string> = {
  state: "state.json",
  releases: "releases",
  research: "research",
};

/** Card title for an unparseable activeWork entry. */
export function invalidWorkLabel(entry: InvalidWorkEntry): string {
  if (entry.issueNumber !== undefined) {
    return entry.title ? `#${entry.issueNumber} ${entry.title}` : `Issue #${entry.issueNumber}`;
  }
  if (entry.version) return `Release ${entry.version}`;
  return entry.key;
}

/**
 * Read-path health for the sidebar (#309): a "stale" badge while a .tiki
 * reload is failing, and an error card per activeWork entry that couldn't be
 * parsed (the other entries still render in Active Work below).
 */
export function TikiSyncStatus() {
  const failures = useTikiSyncStatusStore((s) => s.failures);
  const invalidWork = useTikiSyncStatusStore((s) => s.invalidWork);
  const failing = Object.entries(failures) as Array<[SyncChannel, string]>;

  if (failing.length === 0 && invalidWork.length === 0) return null;

  return (
    <div className="tiki-sync-status">
      {failing.length > 0 && (
        <div
          className="tiki-sync-stale"
          role="status"
          title={failing.map(([ch, err]) => `${CHANNEL_NAME[ch]}: ${err}`).join("\n")}
        >
          <span className="tiki-sync-stale-badge">Stale</span>
          <span className="tiki-sync-stale-text">
            Couldn't reload {failing.map(([ch]) => CHANNEL_NAME[ch]).join(", ")}. Showing the last data read; retrying.
          </span>
        </div>
      )}
      {invalidWork.map((entry) => (
        <div key={entry.key} className="tiki-sync-invalid-card" role="alert" data-testid="invalid-work-card">
          <div className="tiki-sync-invalid-title">
            <span className="tiki-sync-invalid-badge">Unreadable</span>
            <span>{invalidWorkLabel(entry)}</span>
          </div>
          <div className="tiki-sync-invalid-detail">
            <code>{entry.key}</code>
            {entry.status !== undefined && <> status <code>{entry.status}</code></>}
          </div>
          <div className="tiki-sync-invalid-error">{entry.error}</div>
        </div>
      ))}
    </div>
  );
}
