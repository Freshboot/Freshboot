import { lazy, Suspense, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ApprovePage } from "@/auth/ApprovePage";
import { AuthFrame } from "@/auth/AuthFrame";
import { ExpiredPage } from "@/auth/ExpiredPage";
import { FirstAccountPage } from "@/auth/FirstAccountPage";
import { LinkPage } from "@/auth/LinkPage";
import { SignInPage } from "@/auth/SignInPage";
import { Button } from "@/components/button";
import { startLive } from "@/data/live";
import { refreshSession, session, useMe } from "@/data/session";
import { ErrorBoundary } from "@/ErrorBoundary";
import { ErrorPage } from "@/ErrorPage";
import "@/find/default-sources";
import { routeOf, usePath, type Route } from "@/lib/router";
import { AddHostPage } from "@/hosts/AddHostPage";
import { AppPage } from "@/pages/AppPage";
import { AppsPage } from "@/pages/AppsPage";
import { DownloadsPage } from "@/pages/DownloadsPage";
import { MissingPage } from "@/pages/MissingPage";
import { NewTestPage } from "@/new-test/NewTestPage";
import { useNewTestKeys } from "@/new-test/keys";
import { SystemsPage } from "@/pages/SystemsPage";
import { FirstRunPage } from "@/first-run/FirstRunPage";
import { SystemPage } from "@/systems/SystemPage";
import { TestsPage } from "@/pages/TestListPages";
import { MachinePage, StartPage, TestPage } from "@/pages/TestPages";
import { ComparePage } from "@/results/ComparePage";
import { ResultsPage } from "@/results/ResultsPage";
import { AppShell } from "@/shell/AppShell";

const RETRY_MS = 3000;

// The theme editor and the tables behind settings load when first opened.
const SettingsPage = lazy(() => import("@/settings/SettingsPage"));
const GuestPage = lazy(() => import("@/share/GuestPage"));

function pageFor(route: Route) {
  switch (route.page) {
    case "tests":
      return <TestsPage />;
    case "new-test":
      return <NewTestPage />;
    case "test":
      return <TestPage id={route.test} />;
    case "machine":
      return <MachinePage id={route.test} machine={route.machine} />;
    case "apps":
      return <AppsPage />;
    case "app":
      return <AppPage key={route.app} id={route.app} />;
    case "results":
      return <ResultsPage />;
    case "compare":
      return (
        <ComparePage key={`${route.a}:${route.b}`} a={route.a} b={route.b} />
      );
    case "systems":
      return <SystemsPage />;
    case "add-host":
      return <AddHostPage />;
    case "system":
      return <SystemPage key={route.system} id={route.system} />;
    case "settings":
      return <SettingsPage section={route.section} item={route.item} />;
    case "missing":
      return <MissingPage />;
  }
}

function SignedIn() {
  const { user, role } = useMe();
  const path = usePath();
  const admin = role === "admin";
  const member = role !== "viewer";
  useEffect(() => startLive(admin), [user.id, admin]);
  useNewTestKeys(member);
  // The first run has a screen of its own, without the frame around it.
  if (path === "/welcome" && admin) return <FirstRunPage />;
  if (path === "/approve") return <ApprovePage />;
  return (
    <AppShell>
      <ErrorBoundary key={path} fallback={<ErrorPage />}>
        <Suspense>
          {path === "/" ? (
            <StartPage member={member} />
          ) : (
            pageFor(routeOf(path))
          )}
        </Suspense>
      </ErrorBoundary>
    </AppShell>
  );
}

function Unreachable() {
  const { t } = useTranslation();
  useEffect(() => {
    const timer = setInterval(() => void refreshSession(), RETRY_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <AuthFrame title={t("frame.offlineTitle")} hint={t("frame.offline")}>
      <Button onClick={() => void refreshSession()}>
        {t("connection.retry")}
      </Button>
    </AuthFrame>
  );
}

export function App() {
  const { t } = useTranslation();
  const status = session.use((state) => state.status);
  const path = usePath();
  useEffect(() => void refreshSession(), []);

  // These links work whether or not somebody is signed in here.
  if (path === "/invite" || path === "/reset") return <LinkPage key={path} />;
  if (path === "/downloads") return <DownloadsPage />;
  if (path === "/s" || path.startsWith("/s/")) {
    return (
      <Suspense>
        <GuestPage />
      </Suspense>
    );
  }
  switch (status) {
    case "loading":
      return (
        <p role="status" className="p-3 text-fg-dim">
          {t("common.loading")}
        </p>
      );
    case "unreachable":
      return <Unreachable />;
    case "setup":
      return <FirstAccountPage />;
    case "signed_out":
      return <SignInPage />;
    case "expired":
      return <ExpiredPage />;
    case "signed_in":
      return <SignedIn />;
  }
}
