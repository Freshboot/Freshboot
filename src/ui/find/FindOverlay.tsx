import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FindBox } from "@/components/find-box";
import { live } from "@/data/live";
import { closeFind, find, openFind } from "@/find/find-state";
import { findSources, matches } from "@/find/sources";

const MOST = 8;

/** Find anything, from Ctrl or Cmd and K. */
export function FindOverlay() {
  const open = find.use((state) => state.open);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key.toLowerCase() !== "k") return;
      // A machine's screen gets every key.
      if (
        event.target instanceof Element &&
        event.target.closest("[data-takes-keys]")
      ) {
        return;
      }
      event.preventDefault();
      openFind();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return open ? <Found /> : null;
}

function Found() {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  // Draws again when tests or systems change.
  live.use((state) => state.tests);
  live.use((state) => state.systems);
  const asked = query.trim();
  const sections = findSources()
    .filter((source) => asked || !source.onlyWhenAsked)
    .map((source) => ({
      id: source.id,
      title: source.title(t),
      items: source
        .items(t)
        .filter((item) => matches(item, asked))
        .slice(0, asked ? MOST : undefined),
    }))
    .filter((section) => section.items.length);
  return (
    <FindBox
      label={t("find.title")}
      placeholder={t("find.anything")}
      nothing={t("find.nothing")}
      query={query}
      onQuery={setQuery}
      sections={sections}
      onClose={closeFind}
    />
  );
}
