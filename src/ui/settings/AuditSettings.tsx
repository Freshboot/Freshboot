import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { Table } from "@/components/table";
import { get } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { dateTime } from "@/lib/time";
import { pageOf } from "@/types/api";
import { AuditCheck, AuditEntry, auditActions } from "@/types/audit";

const Page = pageOf(AuditEntry);

export function AuditSettings() {
  const { t } = useTranslation();
  const [action, setAction] = useState("all");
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
    const query = new URLSearchParams({ limit: "50" });
    if (action !== "all") query.set("action", action);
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
  }, [action, cursor, t]);

  const check = async () => {
    try {
      const result = await get("/audit/check", AuditCheck);
      setChecked({
        ok: result.ok,
        text: result.ok
          ? t("audit.checkOk", { count: result.checked })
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
      <Select
        aria-label={t("audit.action")}
        value={action}
        onValueChange={(value) => {
          setAction(value);
          setCursor(null);
          setRows(null);
        }}
        options={[
          { value: "all", label: t("audit.everything") },
          ...auditActions.map((name) => ({ value: name, label: name })),
        ]}
      />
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
              cell: (entry) => dateTime(entry.time),
              width: 180,
            },
            {
              id: "who",
              header: t("audit.who"),
              cell: (entry) => entry.username ?? t("audit.nobody"),
              width: 120,
            },
            {
              id: "action",
              header: t("audit.action"),
              cell: (entry) => entry.action,
              mono: true,
              width: 220,
            },
            {
              id: "target",
              header: t("audit.target"),
              cell: (entry) => entry.target?.name ?? "",
              fill: true,
            },
            {
              id: "address",
              header: t("audit.address"),
              cell: (entry) => entry.address ?? "",
              mono: true,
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
