export interface RateLimitBucket {
  limit: number;
  used: number;
  remaining: number;
  /** Unix epoch seconds (UTC) when this bucket resets. */
  reset: number;
}

export interface RateLimitStatus {
  core: RateLimitBucket;
  search: RateLimitBucket;
  graphql: RateLimitBucket;
  fetchedAtEpoch: number;
}

export type Severity = "healthy" | "warn" | "critical" | "unknown";

export function severityFor(remaining: number, limit: number): Severity {
  if (limit <= 0) return "unknown";
  const ratio = remaining / limit;
  if (ratio < 0.1) return "critical";
  if (ratio < 0.5) return "warn";
  return "healthy";
}
