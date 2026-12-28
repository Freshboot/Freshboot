/** The value that so many of 100 are not over. */
function percentile(all, share) {
  const sorted = [...all].sort((a, b) => a - b);
  return sorted[Math.ceil((sorted.length * share) / 100) - 1];
}

/** Half of them, 95 of 100 and the slowest. */
export const summary = (all) => ({
  p50: Math.round(percentile(all, 50)),
  p95: Math.round(percentile(all, 95)),
  max: Math.round(Math.max(...all)),
});

export const line = (name, all) => {
  const { p50, p95, max } = summary(all);
  return `${name}: half ${p50} ms | p95 ${p95} ms | slowest ${max} ms | ${all.length} times`;
};
