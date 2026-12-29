import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useIsMobile } from "@/hooks/use-mobile";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import { ChecklistIcon, PinIcon } from "@/components/icons";
import { TableLayout } from "@/components/layouts/layouts";
import { SearchBox } from "@/components/search-box";
import { Select } from "@/components/select";
import { StatusDot } from "@/components/status";
import { SystemIcon } from "@/components/system-icon";
import { Table } from "@/components/table";
import { live } from "@/data/live";
import { navigate } from "@/lib/router";
import { formatDate, formatDateTime } from "@/lib/format";
import { Waiting } from "@/pages/Waiting";
import { Page } from "@/shell/Page";
import { Verdict, type Machine } from "@/types/tests";
import { appOf } from "./app-of";
import { MarkBadge } from "./Mark";
import { markTones } from "./mark-tones";
import { useResults } from "./use-tests";

const versionOf = (app: NonNullable<Machine["app"]>) =>
  app.version ?? `#${app.build}`;

function Systems({ machines }: { machines: Machine[] }) {
  const { t } = useTranslation();
  return (
    <span className="flex min-w-0 gap-3 overflow-hidden">
      {machines.map((machine) => {
        const verdict = machine.mark?.verdict ?? "unchecked";
        const failed = verdict === "unchecked" && machine.failure;
        const said = failed
          ? t("results.failed")
          : t(`mark.verdict.${verdict}`);
        return (
          <span
            key={machine.id}
            className="flex shrink-0 items-center gap-1"
            title={t("results.system", {
              name: machine.system.name,
              result: said,
            })}
          >
            <SystemIcon system={machine.system} />
            <StatusDot tone={failed ? "warn" : markTones[verdict]} />
            <span>{said}</span>
            <span className="sr-only">{machine.system.name}</span>
          </span>
        );
      })}
    </span>
  );
}

/** Every finished test, to search, open and compare. */
export function ResultsPage() {
  const { t } = useTranslation();
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [mark, setMark] = useState("all");
  const [system, setSystem] = useState("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const systems = live.use((state) => state.systems);
  const isMobile = useIsMobile();

  useEffect(() => {
    const soon = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(soon);
  }, [typed]);

  const query = new URLSearchParams({
    ...(q && { q }),
    ...(mark !== "all" && { mark }),
    ...(system !== "all" && { system }),
  }).toString();
  const { tests, more, loadMore, error } = useResults(query && `&${query}`);

  const picked = tests?.filter((test) => selected.has(test.id)) ?? [];
  const apps = picked.map((test) => appOf(test)?.id);
  const comparable =
    picked.length === 2 && apps[0] !== undefined && apps[0] === apps[1];

  const crumbs = [{ label: t("nav.results"), icon: <ChecklistIcon /> }];
  const filters = (
    <>
      <SearchBox
        className={isMobile ? "w-full" : "w-list min-w-0"}
        value={typed}
        onChange={setTyped}
        label={t("results.search")}
        placeholder={t("results.search")}
      />
      <Select
        className="w-auto shrink-0"
        aria-label={t("mark.title")}
        value={mark}
        onValueChange={setMark}
        options={[
          { value: "all", label: t("results.anyMark") },
          ...Verdict.options.map((value) => ({
            value,
            label: t(`mark.verdict.${value}`),
          })),
        ]}
      />
      <Select
        className="w-auto shrink-0"
        aria-label={t("about.system")}
        value={system}
        onValueChange={setSystem}
        options={[
          { value: "all", label: t("results.anySystem") },
          ...(systems ?? []).map((one) => ({
            value: one.id,
            label: one.name,
          })),
        ]}
      />
    </>
  );
  if (tests && !tests.length && !query && !typed) {
    return (
      <Page crumbs={crumbs} docs="results">
        <EmptyState
          icon={ChecklistIcon}
          title={t("results.empty")}
          hint={t("results.emptyHint")}
        />
      </Page>
    );
  }
  return (
    <Page crumbs={crumbs} docs="results">
      <TableLayout
        actions={
          <>
            <Button
              disabled={!comparable}
              onClick={() =>
                // The older one first.
                navigate(`/results/${picked[1]!.id}/${picked[0]!.id}`)
              }
            >
              {t("compare.action")}
            </Button>
            <span className="text-small text-fg-dim">
              {comparable ? "" : t("compare.hint")}
            </span>
          </>
        }
        // A phone has no room beside the buttons, they get a row of their own.
        end={isMobile ? undefined : filters}
        band={isMobile ? filters : undefined}
      >
        {error && <ErrorLine className="p-3">{error}</ErrorLine>}
        {!tests ? (
          !error && <Waiting error={null} />
        ) : (
          <>
            <Table
              label={t("nav.results")}
              rows={tests}
              rowKey={(test) => test.id}
              selected={selected}
              onSelectedChange={setSelected}
              openOnClick
              onRowOpen={(test) => navigate(`/tests/${test.id}`)}
              state={
                tests.length ? undefined : (
                  <p className="p-3 text-fg-dim">{t("common.noResults")}</p>
                )
              }
              columns={[
                {
                  id: "name",
                  header: t("tests.name"),
                  cell: (test) => (
                    <Button
                      variant="link"
                      className="max-w-full"
                      onClick={(event) => {
                        event.stopPropagation();
                        navigate(`/tests/${test.id}`);
                      }}
                    >
                      <span className="truncate">{test.name}</span>
                    </Button>
                  ),
                  title: (test) => test.name,
                  sortValue: (test) => test.name,
                  fill: true,
                  minWidth: 160,
                },
                {
                  id: "app",
                  header: t("about.app"),
                  cell: (test) => {
                    const app = appOf(test);
                    return app ? `${app.name} ${versionOf(app)}` : "";
                  },
                  sortValue: (test) => appOf(test)?.name,
                  width: 160,
                },
                {
                  id: "systems",
                  header: t("results.systems"),
                  cell: (test) => <Systems machines={test.machines} />,
                  width: 180,
                },
                {
                  id: "mark",
                  header: t("mark.title"),
                  cell: (test) => <MarkBadge mark={test.mark} />,
                  sortValue: (test) => test.mark?.verdict,
                  width: 130,
                },
                {
                  id: "person",
                  header: t("about.person"),
                  cell: (test) => test.ownerName ?? "",
                  sortValue: (test) => test.ownerName,
                  width: 100,
                },
                {
                  id: "time",
                  header: t("results.finished"),
                  cell: (test) =>
                    formatDateTime(test.endedAt ?? test.createdAt),
                  sortValue: (test) => test.endedAt ?? test.createdAt,
                  dim: true,
                  width: 180,
                },
                {
                  id: "kept",
                  header: t("results.kept"),
                  cell: (test) =>
                    test.pinned ? (
                      <span className="flex items-center gap-1">
                        <PinIcon />
                        {t("results.pinned")}
                      </span>
                    ) : test.keptUntil ? (
                      formatDate(test.keptUntil)
                    ) : (
                      ""
                    ),
                  sortValue: (test) =>
                    test.pinned ? "" : (test.keptUntil ?? ""),
                  dim: true,
                  width: 140,
                },
              ]}
            />
            {more && (
              <div className="flex shrink-0 justify-center p-2">
                <Button onClick={loadMore}>{t("results.more")}</Button>
              </div>
            )}
          </>
        )}
      </TableLayout>
    </Page>
  );
}
