import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BrandLogo } from "@/components/brand-logo";
import { IconButton } from "@/components/button";
import { Banner } from "@/components/frame-kit";
import { PlusIcon, SearchIcon, ThreeBarsIcon } from "@/components/icons";
import { Pane } from "@/components/pane";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/sheet";
import { SplitHandle } from "@/components/split-handle";
import { SurfaceScope } from "@/components/surface/surface-scope";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { openFind } from "@/find/find-state";
import { FindOverlay } from "@/find/FindOverlay";
import { useIsMobile } from "@/hooks/use-mobile";
import { navigate, usePath } from "@/lib/router";
import { BottomBar } from "@/shell/BottomBar";
import { Rail, Sidebar } from "@/shell/Sidebar";
import {
  clampWidth,
  readHidden,
  readWidth,
  saveHidden,
  saveWidth,
} from "@/shell/sidebar-size";

/** A short gap in the connection is not worth a banner. */
const BANNER_AFTER_MS = 1500;

function OfflineBanner() {
  const { t } = useTranslation();
  const online = live.use((state) => state.online);
  const error = live.use((state) => state.error);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (online) return;
    const timer = setTimeout(() => setLate(true), BANNER_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [online]);
  const text =
    !online && late
      ? t("frame.offline")
      : online && error
        ? t("frame.loadFailed", { message: error })
        : null;
  return (
    <div role="alert" className="shrink-0 empty:hidden">
      {text && <Banner>{text}</Banner>}
    </div>
  );
}

/** The page area. It takes the focus when the page changes. */
function Main({ children }: { children: ReactNode }) {
  const path = usePath();
  const main = useRef<HTMLElement>(null);
  const first = useRef(path);
  useEffect(() => {
    if (first.current === path) return;
    first.current = "";
    const active = document.activeElement;
    // Whoever is in the frame or a list keeps their place.
    if (!active || active === document.body) main.current?.focus();
  }, [path]);
  return (
    <SurfaceScope kind="tab" className="flex-1">
      <main
        ref={main}
        tabIndex={-1}
        className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
      >
        {children}
      </main>
    </SurfaceScope>
  );
}

function PhoneShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const member = useCan("member");
  const [menu, setMenu] = useState(false);
  const path = usePath();
  useEffect(() => setMenu(false), [path]);
  return (
    <div className="flex h-full flex-col">
      <Pane
        area="frame"
        as="header"
        className="flex h-touch shrink-0 items-center gap-1 px-2"
      >
        <IconButton label={t("frame.menu")} onClick={() => setMenu(true)}>
          <ThreeBarsIcon />
        </IconButton>
        <span aria-hidden className="flex">
          <BrandLogo />
        </span>
        <span className="min-w-0 flex-1 truncate font-strong">
          {t("app.name")}
        </span>
        <IconButton label={t("find.anything")} onClick={openFind}>
          <SearchIcon />
        </IconButton>
        {member && (
          <IconButton
            label={t("nav.newTest")}
            onClick={() => navigate("/tests/new")}
          >
            <PlusIcon />
          </IconButton>
        )}
      </Pane>
      <Pane edge="top" className="flex min-h-0 flex-1 flex-col">
        <OfflineBanner />
        <Main>{children}</Main>
      </Pane>
      <BottomBar />
      <Sheet open={menu} onOpenChange={setMenu}>
        <SheetContent
          side="left"
          showCloseButton={false}
          data-area="frame"
          className="text-normal shadow-none"
        >
          <SheetTitle className="sr-only">{t("frame.menu")}</SheetTitle>
          <SheetDescription className="sr-only">
            {t("nav.pages")}
          </SheetDescription>
          <Sidebar />
        </SheetContent>
      </Sheet>
    </div>
  );
}

function DesktopShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [hidden, setHidden] = useState(readHidden);
  const [width, setWidth] = useState(readWidth);
  const sidebar = useRef<HTMLElement>(null);
  const hide = (value: boolean) => {
    setHidden(value);
    saveHidden(value);
  };
  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1">
        {hidden ? (
          <Rail onShow={() => hide(false)} />
        ) : (
          <Pane
            as="aside"
            area="frame"
            ref={sidebar}
            aria-label={t("frame.sidebar")}
            className="flex w-sidebar shrink-0 flex-col"
            style={width ? { width } : undefined}
          >
            <Sidebar onHide={() => hide(true)} />
          </Pane>
        )}
        <Pane edge="start" className="relative flex min-w-0 flex-1 flex-col">
          {!hidden && (
            <SplitHandle
              label={t("frame.resizeSidebar")}
              onResize={(delta) => {
                const now = sidebar.current?.getBoundingClientRect().width;
                if (now === undefined) return;
                const next = clampWidth(now + delta);
                setWidth(next);
                saveWidth(next);
              }}
              onDoubleClick={() => {
                setWidth(null);
                saveWidth(null);
              }}
            />
          )}
          <OfflineBanner />
          <Main>{children}</Main>
        </Pane>
      </div>
      <BottomBar />
    </div>
  );
}

/** The frame around every page: sidebar, page, bottom bar. */
export function AppShell({ children }: { children: ReactNode }) {
  const Shell = useIsMobile() ? PhoneShell : DesktopShell;
  return (
    <>
      <Shell>{children}</Shell>
      <FindOverlay />
    </>
  );
}
