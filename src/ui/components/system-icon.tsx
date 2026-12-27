import { DeviceDesktopIcon, DeviceMobileIcon } from "@/components/icons";
import { OsLogo } from "@/components/os-logo";
import { osOf } from "@/lib/os";

/** A system's logo, or what kind of device it is when there is none. */
export function SystemIcon({
  system,
}: {
  system: { id: string; form: "desktop" | "phone" | "tablet" };
}) {
  const os = osOf(system.id);
  if (os) return <OsLogo id={os} />;
  const Icon = system.form === "desktop" ? DeviceDesktopIcon : DeviceMobileIcon;
  return <Icon className="size-icon shrink-0" />;
}
