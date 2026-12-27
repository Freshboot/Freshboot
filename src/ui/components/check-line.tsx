import { Checkbox } from "@/components/checkbox";

/** A checkbox with its text beside it. */
export function CheckLine({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex min-h-control cursor-pointer items-center gap-2 pointer-coarse:min-h-touch">
      <Checkbox
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
      />
      <span className="min-w-0">{label}</span>
    </label>
  );
}
