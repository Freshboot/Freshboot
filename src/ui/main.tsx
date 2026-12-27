// First: it lets libraries add styles under the content security policy.
import "@/lib/strict-csp";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Toaster } from "@/components/sonner";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/tooltip";
import "./index.css";
import "./lib/i18n";

// Every part of the UI in each state, at /?gallery. Never in a build.
const Gallery =
  import.meta.env.DEV && new URLSearchParams(location.search).has("gallery")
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
          <App />
        )}
        <Toaster position="bottom-right" />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>,
);
