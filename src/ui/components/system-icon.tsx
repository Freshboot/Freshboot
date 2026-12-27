import { DeviceDesktopIcon, DeviceMobileIcon } from "@/components/icons";
import { OsLogo } from "@/components/os-logo";
import { osOf } from "@/lib/os";
import { cn } from "@/lib/utils";

/** A system's logo, or what kind of device it is when there is none. */
export function SystemIcon({
  system,
  className,
}: {
  system: { id: string; form: "desktop" | "phone" | "tablet" };
  /** For another size. */
  className?: string;
}) {
  const os = osOf(system.id);
  if (os) return <OsLogo id={os} className={className} />;
  const Icon = system.form === "desktop" ? DeviceDesktopIcon : DeviceMobileIcon;
  return <Icon className={cn("size-icon shrink-0", className)} />;
}
