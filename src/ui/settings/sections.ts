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
import type { DocsPage } from "@/lib/docs";
import type { Me, Role } from "@/types/accounts";

export const sectionGroups = ["you", "server"] as const;

const sections = [
  { id: "profile", group: "you", icon: PersonIcon },
  {
    id: "password",
    group: "you",
    icon: ShieldIcon,
    signedIn: true,
    docs: "people",
  },
  {
    id: "sessions",
    group: "you",
    icon: DeviceDesktopIcon,
    signedIn: true,
    docs: "people",
  },
  { id: "keys", group: "you", icon: KeyIcon, docs: "api" },
  { id: "agents", group: "you", icon: HubotIcon, docs: "aiAgents" },
  {
    id: "links",
    group: "you",
    icon: ShareAndroidIcon,
    role: "member",
    docs: "sharing",
  },
  { id: "look", group: "you", icon: PaintbrushIcon },
  {
    id: "people",
    group: "server",
    icon: PeopleIcon,
    role: "admin",
    docs: "people",
  },
  {
    id: "limits",
    group: "server",
    icon: SlidersIcon,
    role: "admin",
    docs: "limits",
  },
  {
    id: "network",
    group: "server",
    icon: GlobeIcon,
    role: "admin",
    docs: "network",
  },
  {
    id: "sign-in",
    group: "server",
    icon: SignInIcon,
    role: "admin",
    docs: "sso",
  },
  {
    id: "server",
    group: "server",
    icon: ServerIcon,
    role: "admin",
    docs: "updating",
  },
  {
    id: "audit",
    group: "server",
    icon: LogIcon,
    role: "admin",
    docs: "security",
  },
] as const satisfies readonly {
  id: string;
  group: (typeof sectionGroups)[number];
  icon: unknown;
  role?: Role;
  docs?: DocsPage;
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
