import {
  AppsIcon,
  BeakerIcon,
  ChecklistIcon,
  DeviceDesktopIcon,
} from "@/components/icons";

/** The pages in the sidebar, in order. */
export const pages = [
  { id: "tests", path: "/tests", title: "nav.tests", icon: BeakerIcon },
  { id: "apps", path: "/apps", title: "nav.apps", icon: AppsIcon },
  {
    id: "results",
    path: "/results",
    title: "nav.results",
    icon: ChecklistIcon,
  },
  {
    id: "systems",
    path: "/systems",
    title: "nav.systems",
    icon: DeviceDesktopIcon,
  },
] as const;
