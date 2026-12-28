import {
  DeviceDesktopIcon,
  GlobeIcon,
  HubotIcon,
  KeyIcon,
  LogIcon,
  PaintbrushIcon,
  PeopleIcon,
  PersonIcon,
  ServerIcon,
  ShareAndroidIcon,
  ShieldIcon,
  SignInIcon,
  SlidersIcon,
} from "@/components/icons";
import { atLeast } from "@/data/session";
import type { Me, Role } from "@/types/accounts";

export const sectionGroups = ["you", "server"] as const;

const sections = [
  { id: "profile", group: "you", icon: PersonIcon },
  { id: "password", group: "you", icon: ShieldIcon, signedIn: true },
  { id: "sessions", group: "you", icon: DeviceDesktopIcon, signedIn: true },
  { id: "keys", group: "you", icon: KeyIcon },
  { id: "agents", group: "you", icon: HubotIcon },
  { id: "links", group: "you", icon: ShareAndroidIcon, role: "member" },
  { id: "look", group: "you", icon: PaintbrushIcon },
  { id: "people", group: "server", icon: PeopleIcon, role: "admin" },
  { id: "limits", group: "server", icon: SlidersIcon, role: "admin" },
  { id: "network", group: "server", icon: GlobeIcon, role: "admin" },
  { id: "sign-in", group: "server", icon: SignInIcon, role: "admin" },
  { id: "server", group: "server", icon: ServerIcon, role: "admin" },
  { id: "audit", group: "server", icon: LogIcon, role: "admin" },
] as const satisfies readonly {
  id: string;
  group: (typeof sectionGroups)[number];
  icon: unknown;
  role?: Role;
  /** Needs an account with a password, which development mode has not. */
  signedIn?: boolean;
}[];

/** Sections where one person or provider has a page of its own. */
export const withItems = new Set<string>(["people", "sign-in"]);

export type SectionId = (typeof sections)[number]["id"];

/** The sections this person can use. */
export const sectionsFor = (me: Me) =>
  sections.filter(
    (section) =>
      (!("role" in section) || atLeast(me.role, section.role)) &&
      (!("signedIn" in section) || me.via !== "dev"),
  );
