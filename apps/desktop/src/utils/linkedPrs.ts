/**
 * True when a pull request belongs to an issue: a closing keyword in the body
 * ("Fixes #12") or the issue number in the branch name ("feat/12-login").
 * Numbers must match whole: #1 is not #12, and "release-1.2" names no issue.
 */
export function isPrLinkedToIssue(
  pr: { body?: string | null; headRefName: string },
  issueNumber: number,
): boolean {
  const keyword = new RegExp(`\\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?):?\\s+#${issueNumber}\\b`, "i");
  // No lookbehind: WebKit before Safari 16.4 (older macOS) cannot parse it.
  const branch = new RegExp(`(?:^|[^\\d.])${issueNumber}(?![\\d.])`);
  return keyword.test(pr.body ?? "") || branch.test(pr.headRefName);
}
