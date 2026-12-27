import { useState } from "react";
import { Input } from "@/components/input";
import { Textarea } from "@/components/textarea";

/**
 * A field that saves when you leave it or press Enter. A value the server
 * turns down stays, to be fixed. Escape puts the saved one back.
 */
export function DraftField({
  value,
  onSave,
  lines = false,
  ...props
}: {
  value: string;
  /** False keeps what was typed, to be fixed. */
  onSave: (value: string) => Promise<boolean>;
  /** Several lines. Enter then makes a new one. */
  lines?: boolean;
  type?: "text" | "number" | "email" | "url";
  placeholder?: string;
  min?: number;
  max?: number;
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = async () => {
    if (draft === null || draft === value) {
      setDraft(null);
      return;
    }
    if (await onSave(draft)) setDraft(null);
  };
  const shared = {
    value: draft ?? value,
    onBlur: () => void commit(),
    onChange: (event: { target: { value: string } }) =>
      setDraft(event.target.value),
  };
  if (lines) return <Textarea rows={4} {...props} {...shared} />;
  return (
    <Input
      {...props}
      {...shared}
      onKeyDown={(event) => {
        if (event.key === "Enter") void commit();
        if (event.key === "Escape") setDraft(null);
      }}
    />
  );
}
