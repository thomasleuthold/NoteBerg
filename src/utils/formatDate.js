/** A date as note cards and lists show it, e.g. "Dec 17, 2026". */
export function formatDate(timestamp) {
  return new Date(timestamp).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}
