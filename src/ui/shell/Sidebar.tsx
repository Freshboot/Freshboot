import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BrandLogo } from "@/components/brand-logo";
import { AddButton, Button, IconButton } from "@/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/dropdown-menu";
import { FindButton, NavRow } from "@/components/frame-kit";
import {
  BellIcon,
  BookIcon,
  ChevronUpIcon,
  GearIcon,
  PaintbrushIcon,
  PersonIcon,
  SearchIcon,
  SidebarCollapseIcon,
  SidebarExpandIcon,
  SignOutIcon,
  PlusIcon,
} from "@/components/icons";
import { Pane } from "@/components/pane";
import { Popover, PopoverTrigger } from "@/components/popover";
import { BarMenu, BarMenuItem, BarMenuLabel } from "@/components/bar-menu";
import { StatusDot } from "@/components/status";
import { SystemIcon } from "@/components/system-icon";
import { Tree, type TreeGroup } from "@/components/tree";
import { live } from "@/data/live";
import { signOut, useCan, useMe } from "@/data/session";
import { findKeys, openFind } from "@/find/find-state";
import { docsUrl } from "@/lib/docs";
import { isOpen, machineText, machineTone } from "@/lib/machines";
import { navigate, routeOf, usePath } from "@/lib/router";
import { machineNames } from "@/machines/names";
import { NEW_TEST_KEYS } from "@/new-test/keys";
import { useLoad } from "@/data/use-load";
import { send } from "@/lib/api";
import { NoticeList, type Notice as News } from "@/types/follow";
import { noticesOf } from "@/shell/notices";
import { pages } from "@/shell/pages";

/** The open tests and their machines, for the tree. */
function useOpenTests(): TreeGroup[] | null {
  const { t } = useTranslation();
  const tests = live.use((state) => state.tests);
  return (
    tests &&
    tests
      .filter((test) => test.state !== "finished")
      .map((test) => {
        const names = machineNames(test.machines);
        const items = test.machines.map((machine, at) => {
          const state = machineText(t, machine);
          return {
            id: machine.id,
            name: names[at]!,
            detail: state,
            icon: <SystemIcon system={machine.system} />,
            end: <StatusDot tone={machineTone(machine)} title={state} />,
          };
        });
        return {
          id: test.id,
          name: test.name,
          items: items.filter((_, at) => isOpen(test.machines[at]!)),
        };
      })
  );
}

function TestTree() {
  const { t } = useTranslation();
  const groups = useOpenTests();
  const error = live.use((state) => state.error);
  const route = routeOf(usePath());
  if (!groups) {
    return (
      <p role="status" className="px-3 py-2 text-fg-dim">
        {error ? t("frame.treeFailed") : t("common.loading")}
      </p>
    );
  }
  if (!groups.length) {
    return (
      <div className="flex flex-col gap-1 px-3 py-2 text-fg-dim">
        <p className="text-fg">{t("frame.treeEmpty")}</p>
        <p>{t("frame.treeEmptyHint")}</p>
      </div>
    );
  }
  const open = route.page === "test" || route.page === "machine";
  return (
    <Tree
      label={t("frame.openTests")}
      groups={groups}
      selectedGroup={open ? route.test : null}
      selectedItem={route.page === "machine" ? route.machine : null}
      onOpenGroup={(test) => navigate(`/tests/${test}`)}
      onOpenItem={(test, machine) => navigate(`/tests/${test}/${machine}`)}
    />
  );
}

function UserMenu() {
  const { t } = useTranslation();
  const { user, via } = useMe();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="min-w-0 px-2">
          <PersonIcon />
          <span className="truncate">{user.username}</span>
          <ChevronUpIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top">
        <DropdownMenuItem onSelect={() => navigate("/settings/profile")}>
          <PersonIcon />
          {t("settings.sections.profile")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate("/settings/look")}>
          <PaintbrushIcon />
          {t("settings.sections.look")}
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={docsUrl()} target="_blank" rel="noreferrer">
            <BookIcon />
            {t("common.docs")}
          </a>
        </DropdownMenuItem>
        {via !== "dev" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void signOut()}>
              <SignOutIcon />
              {t("auth.signOut")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A line in the menu. News goes once it was looked at. */
type Shown = ReturnType<typeof noticesOf>[number] & {
  tone?: "info" | "warn";
  seen?: () => void;
};

/** News that is good to hear. */
const GOOD: News["kind"][] = ["new_build", "test_ready", "system_built"];

function Notices() {
  const { t } = useTranslation();
  const tests = live.use((state) => state.tests);
  const systems = live.use((state) => state.systems);
  const hosts = live.use((state) => state.hosts);
  const news = useLoad("/notices?limit=200", NoticeList, ["notices.changed"]);
  const wrong = noticesOf(t, { tests, systems, hosts });
  const notices: Shown[] = [
    ...(news.data?.items ?? []).map(fromNews),
    ...wrong,
  ];
  function fromNews({ id, kind, data, path }: News): Shown {
    return {
      id,
      path,
      text: t(`notices.news.${kind}`, data),
      tone: GOOD.includes(kind) ? "info" : "warn",
      /** Looked at, so it goes. */
      seen: () => void send("DELETE", `/notices/${id}`).catch(() => {}),
    };
  }
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          className="min-w-0 px-2"
          aria-label={t("notices.count", { count: notices.length })}
        >
          <BellIcon />
          {notices.length > 0 && (
            <span aria-hidden className="text-small text-warn">
              {notices.length}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <BarMenu label={t("notices.title")} wide>
        <BarMenuLabel>{t("notices.title")}</BarMenuLabel>
        {notices.map((notice) => (
          <BarMenuItem
            key={notice.id}
            icon={<StatusDot tone={notice.tone ?? "warn"} />}
            label={notice.text}
            title={notice.text}
            onClick={() => {
              setOpen(false);
              notice.seen?.();
              navigate(notice.path);
            }}
          />
        ))}
        {!notices.length && (
          <p className="px-2 py-1 text-fg-dim">{t("notices.none")}</p>
        )}
      </BarMenu>
    </Popover>
  );
}

function usePage() {
  const route = routeOf(usePath());
  if (route.page === "settings") return "settings";
  if (route.page === "test" || route.page === "machine") return null;
  if (route.page === "compare") return "results";
  if (route.page === "system" || route.page === "add-host") return "systems";
  return route.page === "new-test" ? "tests" : route.page;
}

export function Sidebar({ onHide }: { onHide?: () => void }) {
  const { t } = useTranslation();
  const member = useCan("member");
  const page = usePage();
  return (
    <>
      <div className="flex h-tool-row shrink-0 items-center gap-2 px-2 pointer-coarse:h-auto pointer-coarse:py-1">
        <IconButton label={t("nav.home")} onClick={() => navigate("/tests")}>
          <span aria-hidden className="flex">
            <BrandLogo />
          </span>
        </IconButton>
        <FindButton
          label={t("find.anything")}
          title={findKeys()}
          aria-keyshortcuts="Control+K Meta+K"
          onClick={openFind}
        />
        {member && (
          <AddButton
            compact
            label={t("nav.newTest")}
            aria-keyshortcuts={NEW_TEST_KEYS}
            onClick={() => navigate("/tests/new")}
          />
        )}
      </div>
      <Pane
        area="frame"
        edge="top"
        as="nav"
        aria-label={t("nav.pages")}
        className="shrink-0 py-1"
      >
        {pages.map(({ id, path, title, icon: Icon }) => (
          <NavRow
            key={id}
            icon={<Icon />}
            label={t(title)}
            selected={page === id}
            onClick={() => navigate(path)}
          />
        ))}
      </Pane>
      <Pane
        area="frame"
        edge="top"
        className="min-h-0 flex-1 overflow-y-auto thin-scrollbar"
      >
        <TestTree />
      </Pane>
      <Pane
        area="frame"
        edge="top"
        className="flex min-h-action-row shrink-0 items-center gap-1 px-2"
      >
        <UserMenu />
        <span className="ms-auto flex shrink-0 items-center">
          <Notices />
          <IconButton
            label={t("settings.title")}
            aria-current={page === "settings" ? "page" : undefined}
            onClick={() => navigate("/settings")}
          >
            <GearIcon />
          </IconButton>
          {onHide && (
            <IconButton label={t("frame.hideSidebar")} onClick={onHide}>
              <SidebarExpandIcon />
            </IconButton>
          )}
        </span>
      </Pane>
    </>
  );
}

/** What is left of the sidebar while it is hidden. */
export function Rail({ onShow }: { onShow: () => void }) {
  const { t } = useTranslation();
  const member = useCan("member");
  const page = usePage();
  return (
    <Pane
      as="nav"
      area="frame"
      aria-label={t("nav.pages")}
      className="flex w-touch shrink-0 flex-col items-center gap-1 overflow-y-auto py-1"
    >
      <IconButton label={t("frame.showSidebar")} side="right" onClick={onShow}>
        <SidebarCollapseIcon />
      </IconButton>
      <IconButton label={t("find.anything")} side="right" onClick={openFind}>
        <SearchIcon />
      </IconButton>
      {member && (
        <IconButton
          label={t("nav.newTest")}
          side="right"
          onClick={() => navigate("/tests/new")}
        >
          <PlusIcon />
        </IconButton>
      )}
      {pages.map(({ id, path, title, icon: Icon }) => (
        <IconButton
          key={id}
          label={t(title)}
          side="right"
          aria-current={page === id ? "page" : undefined}
          onClick={() => navigate(path)}
        >
          <Icon />
        </IconButton>
      ))}
      <span className="mt-auto">
        <IconButton
          label={t("settings.title")}
          side="right"
          aria-current={page === "settings" ? "page" : undefined}
          onClick={() => navigate("/settings")}
        >
          <GearIcon />
        </IconButton>
      </span>
    </Pane>
  );
}
