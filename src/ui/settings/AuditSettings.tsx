import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine, FormRow } from "@/components/form-row";
import { DownloadIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { Table } from "@/components/table";
import { useLoad } from "@/data/use-load";
import { get } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { download } from "@/machines/use-machine-actions";
import { Loading, NumberRow } from "@/settings/SettingRows";
import { useSettings } from "@/settings/use-settings";
import { User } from "@/types/accounts";
import { pageOf } from "@/types/api";
import { AuditCheck, AuditEntry, auditActions } from "@/types/audit";

const Page = pageOf(AuditEntry);

/** Stands for no value, which a Select can't have. */
const ALL = "all";
const noFilter = { user: ALL, action: ALL, from: "", to: "" };

/** Days are those of this browser, the last one with all its hours. */
function queryOf({ user, action, from, to }: typeof noFilter) {
  const query = new URLSearchParams();
  if (user !== ALL) query.set("user", user);
  if (action !== ALL) query.set("action", action);
  if (from) query.set("from", new Date(`${from}T00:00`).toISOString());
  if (to) query.set("to", new Date(`${to}T23:59:59.999`).toISOString());
  return query;
}

function KeepCard() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
  return (
    <SectionCard title={t("audit.keepTitle")}>
      <NumberRow
        settings={settings}
        save={save}
        min={30}
        name="audit.keepDays"
        label={t("audit.keepDays")}
        hint={t("audit.keepHint")}
      />
    </SectionCard>
  );
}

function AuditLog() {
  const { t } = useTranslation();
  const [filter, setFilter] = useState(noFilter);
  const people = useLoad("/users?limit=200", pageOf(User));
  const [cursor, setCursor] = useState<string | null>(null);
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  useEffect(() => {
    const load = new AbortController();
    const query = queryOf(filter);
    query.set("limit", "50");
    if (cursor) query.set("cursor", cursor);
    get(`/audit?${query}`, Page, load.signal).then(
      (page) => {
        setRows((old) =>
          cursor ? [...(old ?? []), ...page.items] : page.items,
        );
        setNext(page.next);
        setError(null);
      },
      (problem) => {
        if (!load.signal.aborted) setError(errorText(t, problem));
      },
    );
    return () => load.abort();
  }, [filter, cursor, t]);

  const change = (more: Partial<typeof noFilter>) => {
    setFilter((old) => ({ ...old, ...more }));
    setCursor(null);
    setRows(null);
  };
  const save = (format: "csv" | "jsonl") => {
    const query = queryOf(filter);
    query.set("format", format);
    download(`/api/v1/audit/export?${query}`);
  };

  const check = async () => {
    try {
      const result = await get("/audit/check", AuditCheck);
      setChecked({
        ok: result.ok,
        text: result.ok
          ? [
              t("audit.checkOk", { count: result.checked }),
              ...(result.from > 1 ? [t("audit.checkFrom")] : []),
            ].join(". ")
          : t("audit.checkBroken", { id: result.brokenAt }),
      });
    } catch (problem) {
      setChecked({ ok: false, text: errorText(t, problem) });
    }
  };

  return (
    <SectionCard
      title={t("settings.sections.audit")}
      actions={<Button onClick={() => void check()}>{t("audit.check")}</Button>}
    >
      <div role="status" className="empty:hidden">
        {checked && (
          <p className={checked.ok ? "text-ok" : "text-error"}>
            {checked.text}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-3">
        <FormRow label={t("audit.who")}>
          <Select
            value={filter.user}
            onValueChange={(user) => change({ user })}
            options={[
              { value: ALL, label: t("audit.everyone") },
              ...(people.data?.items ?? []).map(({ id, username }) => ({
                value: id,
                label: username,
              })),
            ]}
          />
        </FormRow>
        <FormRow label={t("audit.action")}>
          <Select
            value={filter.action}
            onValueChange={(action) => change({ action })}
            options={[
              { value: ALL, label: t("audit.everything") },
              ...auditActions.map((name) => ({ value: name, label: name })),
            ]}
          />
        </FormRow>
        {(["from", "to"] as const).map((name) => (
          <FormRow key={name} label={t(`audit.${name}`)}>
            <Input
              type="date"
              value={filter[name]}
              onChange={(event) => change({ [name]: event.target.value })}
            />
          </FormRow>
        ))}
        <FormRow label={t("audit.export")} hint={t("audit.exportHint")}>
          <div role="group" className="flex flex-wrap gap-2">
            {(["csv", "jsonl"] as const).map((format) => (
              <Button key={format} onClick={() => save(format)}>
                <DownloadIcon />
                {t(`audit.formats.${format}`)}
              </Button>
            ))}
          </div>
        </FormRow>
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
      {!rows && !error && <p role="status">{t("common.loading")}</p>}
      {rows && (
        <Table
          label={t("settings.sections.audit")}
          rows={rows}
          rowKey={(entry) => String(entry.id)}
          state={
            rows.length ? undefined : (
              <p className="p-3 text-fg-dim">{t("audit.none")}</p>
            )
          }
          columns={[
            {
              id: "time",
              header: t("audit.time"),
              cell: (entry) => formatDateTime(entry.time),
              width: 190,
            },
            {
              id: "who",
              header: t("audit.who"),
              cell: (entry) => entry.username ?? t("audit.nobody"),
              width: 90,
            },
            {
              id: "action",
              header: t("audit.action"),
              cell: (entry) => entry.action,
              mono: true,
              width: 190,
            },
            {
              id: "target",
              header: t("audit.target"),
              cell: (entry) => entry.target?.name ?? "",
              fill: true,
              minWidth: 120,
            },
            {
              id: "address",
              header: t("audit.address"),
              cell: (entry) => entry.address ?? "",
              mono: true,
              width: 140,
            },
            {
              id: "result",
              header: t("audit.result"),
              cell: (entry) =>
                entry.ok ? (
                  t("audit.worked")
                ) : (
                  <span className="text-error">{t("audit.failed")}</span>
                ),
              width: 90,
            },
          ]}
        />
      )}
      {next && (
        <Button className="self-start" onClick={() => setCursor(next)}>
          {t("audit.more")}
        </Button>
      )}
    </SectionCard>
  );
}

export function AuditSettings() {
  return (
    <>
      <AuditLog />
      <KeepCard />
    </>
  );
}
