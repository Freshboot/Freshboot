import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/status";
import { Table } from "@/components/table";
import { testTones } from "@/lib/machines";
import { navigate } from "@/lib/router";
import { formatDateTime } from "@/lib/format";
import type { Test } from "@/types/tests";

export function TestsTable({ tests, label }: { tests: Test[]; label: string }) {
  const { t } = useTranslation();
  return (
    <Table
      label={label}
      rows={tests}
      rowKey={(test) => test.id}
      openOnClick
      onRowOpen={(test) => navigate(`/tests/${test.id}`)}
      columns={[
        {
          id: "name",
          header: t("tests.name"),
          cell: (test) => test.name,
          sortValue: (test) => test.name,
          fill: true,
          minWidth: 140,
        },
        {
          id: "state",
          header: t("tests.state.title"),
          cell: (test) => (
            <StatusBadge tone={testTones[test.state]}>
              {t(`tests.state.${test.state}`)}
            </StatusBadge>
          ),
          sortValue: (test) => test.state,
          width: 120,
        },
        {
          id: "machines",
          header: t("tests.machines"),
          cell: (test) => test.machines.length,
          sortValue: (test) => test.machines.length,
          align: "end",
          width: 100,
        },
        {
          id: "owner",
          header: t("tests.owner"),
          cell: (test) => test.owner?.name ?? "",
          sortValue: (test) => test.owner?.name,
          width: 140,
        },
        {
          id: "created",
          header: t("tests.created"),
          cell: (test) => formatDateTime(test.createdAt),
          sortValue: (test) => test.createdAt,
          dim: true,
          width: 190,
        },
      ]}
    />
  );
}
