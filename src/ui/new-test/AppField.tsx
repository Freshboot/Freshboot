import { useState } from "react";
import { useTranslation } from "react-i18next";
import { buildLabel } from "@/apps/actions";
import { AppIcon } from "@/apps/app-icon";
import { Button } from "@/components/button";
import { DropZone } from "@/components/drop-zone";
import { ErrorLine } from "@/components/form-row";
import { UploadIcon, XIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { List, ListRow, ListRowAction } from "@/components/list";
import { Meter } from "@/components/meter";
import { live } from "@/data/live";
import { useMe } from "@/data/session";
import { useIsMobile } from "@/hooks/use-mobile";
import { pickFiles } from "@/lib/pick-files";
import type { Build } from "@/types/apps";
import { recognize } from "./recognize";
import type { ChosenBuild } from "./use-chosen-build";

const MOST_APPS = 4;

/** The field that had the focus is gone, so what took its place gets it. */
const keepFocus = (row: HTMLElement | null) => {
  if (document.activeElement === document.body) row?.focus();
};
const chosenBox = {
  ref: keepFocus,
  tabIndex: -1,
  className: "flex flex-col gap-2 outline-none",
};

/** What was chosen, with how far its download is. */
function ChosenRow({ build, onClear }: { build: Build; onClear: () => void }) {
  const { t } = useTranslation();
  const app = live.use((state) =>
    state.apps?.find((one) => one.id === build.app.id),
  );
  const { source, progress } = build;
  const from =
    build.url !== null
      ? t("newTest.found.web", { name: build.url })
      : source.repo !== null
        ? t("newTest.found.release", { name: source.repo })
        : t(
            source.kind === "link"
              ? "newTest.found.link"
              : "newTest.found.upload",
          );
  const fetching = build.state === "fetching";
  return (
    <div {...chosenBox}>
      <ListRow
        boxed
        icon={<AppIcon app={{ id: build.app.id, icon: app?.icon ?? false }} />}
        title={build.app.name}
        detail={[
          ...(build.url === null ? [buildLabel(t, build)] : []),
          from,
          ...(fetching ? [t("newTest.fetching")] : []),
        ].join(" | ")}
        actions={
          <ListRowAction
            label={t("newTest.clear", { name: build.app.name })}
            onClick={onClear}
          >
            <XIcon />
          </ListRowAction>
        }
      />
      {fetching && progress?.total && (
        <Meter
          fill="accent"
          label={t("newTest.fetching")}
          percent={(100 * progress.done) / progress.total}
        />
      )}
      {build.state === "failed" && (
        <ErrorLine>{build.error?.message ?? t("apps.state.failed")}</ErrorLine>
      )}
    </div>
  );
}

/** One field that takes a file, a link or the name of a saved app. */
export function AppField({
  chosen,
  text,
  onText,
  onEmptyEnter,
  onClear,
}: {
  chosen: ChosenBuild;
  text: string;
  onText: (text: string) => void;
  /** Enter with nothing typed opens the test. */
  onEmptyEnter: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const { links } = useMe().limits;
  const apps = live.use((state) => state.apps);
  const [asked, setAsked] = useState(false);
  const { build, adding, error, addFiles, addLink, pick } = chosen;

  const link = recognize(text);
  const typed = text.trim().toLowerCase();
  const matches = (apps ?? [])
    .filter(({ name, newest }) => newest && name.toLowerCase().includes(typed))
    .slice(0, MOST_APPS);

  const take = (found: string) => {
    onText("");
    void addLink(found);
  };
  const enter = () => {
    if (!typed) return onEmptyEnter();
    const [first] = matches;
    if (link && !links) setAsked(true);
    else if (link) take(link.link);
    else if (first?.newest) {
      onText("");
      void pick(first.newest.id, first.name);
    } else setAsked(true);
  };
  const choose = async () => {
    const files = await pickFiles();
    if (files.length) void addFiles(files);
  };

  if (build) return <ChosenRow build={build} onClear={onClear} />;
  if (adding) {
    const { name, percent } = adding;
    return (
      <div {...chosenBox}>
        <ListRow
          boxed
          title={name}
          detail={
            percent === null || percent === 100
              ? t("newTest.reading")
              : t("newTest.uploading", { percent })
          }
          actions={
            <ListRowAction
              label={t("newTest.clear", { name })}
              onClick={onClear}
            >
              <XIcon />
            </ListRowAction>
          }
        />
        {percent !== null && <Meter fill="accent" percent={percent} />}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <DropZone
        boxed
        onFiles={(files) => void addFiles(files)}
        className="flex flex-col gap-2 p-3"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Input
            autoFocus={!isMobile}
            aria-label={t("newTest.what")}
            aria-describedby="new-test-hint"
            autoComplete="off"
            spellCheck={false}
            maxLength={2048}
            className="min-w-0 flex-1"
            value={text}
            placeholder={t(
              links ? "newTest.placeholder" : "newTest.placeholderNoLinks",
            )}
            onChange={(event) => {
              setAsked(false);
              onText(event.target.value);
            }}
            onPaste={(event) => {
              const pasted = recognize(event.clipboardData.getData("text"));
              if (text || !pasted || !links) return;
              event.preventDefault();
              take(pasted.link);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) {
                return;
              }
              event.preventDefault();
              enter();
            }}
          />
          <Button onClick={() => void choose()}>
            <UploadIcon />
            {t("newTest.choose")}
          </Button>
        </div>
        <p id="new-test-hint" role="status" className="text-small text-fg-dim">
          {link && !links
            ? t("newTest.noLinks")
            : link
              ? t(`newTest.is.${link.kind}`, { name: link.name })
              : typed && !matches.length
                ? t("newTest.is.unknown")
                : t(links ? "newTest.drop" : "newTest.dropNoLinks")}
        </p>
      </DropZone>
      {(error || (asked && !link && !matches.length)) && (
        <ErrorLine>{error ?? t("newTest.is.unknown")}</ErrorLine>
      )}
      {link && links ? (
        <span>
          <Button onClick={() => take(link.link)}>{t("newTest.add")}</Button>
        </span>
      ) : (
        <List label={t(typed ? "newTest.matches" : "newTest.recent")}>
          {matches.map((app) => (
            <ListRow
              key={app.id}
              icon={<AppIcon app={app} />}
              title={app.name}
              detail={app.newest?.version ?? undefined}
              onSelect={() => {
                onText("");
                if (app.newest) void pick(app.newest.id, app.name);
              }}
            />
          ))}
        </List>
      )}
    </div>
  );
}
