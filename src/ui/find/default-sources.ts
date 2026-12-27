import { createElement } from "react";
import {
  AppsIcon,
  BeakerIcon,
  GearIcon,
  PaintbrushIcon,
  PlusIcon,
  SignOutIcon,
} from "@/components/icons";
import { SystemIcon } from "@/components/system-icon";
import { live } from "@/data/live";
import { atLeast, session, signOut } from "@/data/session";
import { registerFindSource } from "@/find/sources";
import { navigate } from "@/lib/router";
import { sectionsFor } from "@/settings/sections";
import { pages } from "@/shell/pages";

const me = () => session.get().me;

registerFindSource({
  id: "pages",
  order: 10,
  title: (t) => t("find.pages"),
  items: (t) =>
    pages.map(({ id, path, title, icon }) => ({
      id: `page:${id}`,
      title: t(title),
      icon: createElement(icon),
      run: () => navigate(path),
    })),
});

registerFindSource({
  id: "tests",
  order: 20,
  onlyWhenAsked: true,
  title: (t) => t("nav.tests"),
  items: (t) =>
    (live.get().tests ?? []).map((test) => ({
      id: `test:${test.id}`,
      title: test.name,
      hint: t(`tests.state.${test.state}`),
      keywords: test.machines.map(({ system }) => system.name).join(" "),
      icon: createElement(BeakerIcon),
      run: () => navigate(`/tests/${test.id}`),
    })),
});

registerFindSource({
  id: "apps",
  order: 30,
  onlyWhenAsked: true,
  title: (t) => t("nav.apps"),
  items: () =>
    (live.get().apps ?? []).map((app) => ({
      id: `app:${app.id}`,
      title: app.name,
      hint: app.newest?.version ?? undefined,
      icon: createElement(AppsIcon),
      run: () => navigate(`/apps/${app.id}`),
    })),
});

registerFindSource({
  id: "systems",
  order: 40,
  onlyWhenAsked: true,
  title: (t) => t("nav.systems"),
  items: () =>
    (live.get().systems ?? []).map((system) => ({
      id: `system:${system.id}`,
      title: system.name,
      icon: createElement(SystemIcon, { system }),
      run: () => navigate("/systems"),
    })),
});

registerFindSource({
  id: "settings",
  order: 50,
  onlyWhenAsked: true,
  title: (t) => t("settings.title"),
  items: (t) => {
    const who = me();
    if (!who) return [];
    return sectionsFor(who).map((section) => ({
      id: `settings:${section.id}`,
      title: t(`settings.sections.${section.id}`),
      keywords: t("settings.title"),
      icon: createElement(section.icon),
      run: () => navigate(`/settings/${section.id}`),
    }));
  },
});

registerFindSource({
  id: "actions",
  order: 60,
  title: (t) => t("find.actions"),
  items: (t) => {
    const who = me();
    if (!who) return [];
    return [
      ...(atLeast(who.role, "member")
        ? [
            {
              id: "action:new-test",
              title: t("nav.newTest"),
              icon: createElement(PlusIcon),
              run: () => navigate("/tests/new"),
            },
          ]
        : []),
      {
        id: "action:look",
        title: t("find.changeLook"),
        keywords: t("find.lookWords"),
        icon: createElement(PaintbrushIcon),
        run: () => navigate("/settings/look"),
      },
      {
        id: "action:settings",
        title: t("settings.title"),
        icon: createElement(GearIcon),
        run: () => navigate("/settings"),
      },
      ...(who.via !== "dev"
        ? [
            {
              id: "action:sign-out",
              title: t("auth.signOut"),
              icon: createElement(SignOutIcon),
              run: () => void signOut(),
            },
          ]
        : []),
    ];
  },
});
