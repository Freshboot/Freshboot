import { ProgressBar } from "@/components/spinner";

/** How far a job is. Null moves, since nobody knows. */
export function JobProgress({
  percent,
  label,
}: {
  percent: number | null;
  label: string;
}) {
  return <ProgressBar value={percent ?? undefined} label={label} />;
}
