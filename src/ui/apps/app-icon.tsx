import { useState } from "react";
import { PackageIcon } from "@/components/icons";
import type { App } from "@/types/apps";

/** The picture of an app, or a plain package when it has none. */
export function AppIcon({ app }: { app: Pick<App, "id" | "icon"> }) {
  const [broken, setBroken] = useState(false);
  if (!app.icon || broken) {
    return <PackageIcon className="size-icon shrink-0 text-fg-dim" />;
  }
  return (
    <img
      src={`/api/v1/apps/${app.id}/icon`}
      alt=""
      className="size-icon shrink-0 object-contain"
      onError={() => setBroken(true)}
    />
  );
}
