// First: it lets libraries add styles under the content security policy.
import "@/lib/strict-csp";
import "@/lib/strict-zod";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { ErrorPage } from "./ErrorPage";
import { Toaster } from "@/components/sonner";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/tooltip";
import "./index.css";
import "./lib/i18n";

// Every part of the UI in each state, at /?gallery. Never in a normal build,
// only in the one for the browser tests.
const Gallery =
  (import.meta.env.DEV || import.meta.env.MODE === "gallery") &&
  new URLSearchParams(location.search).has("gallery")
    ? lazy(() => import("./gallery/Gallery"))
    : null;

const root = document.getElementById("root");
if (!root) throw new Error("the page has no root");
createRoot(root).render(
  <StrictMode>
    <ThemeProvider>
      <TooltipProvider>
        {Gallery ? (
          <Suspense>
            <Gallery />
          </Suspense>
        ) : (
          <ErrorBoundary fallback={<ErrorPage />}>
            <App />
          </ErrorBoundary>
        )}
        <Toaster position="bottom-right" />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>,
);
