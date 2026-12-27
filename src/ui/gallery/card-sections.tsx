import * as React from "react";
import { HomeIcon, ServerIcon, SyncIcon } from "@/components/icons";
import { Button, IconButton } from "@/components/button";
import { Card } from "@/components/card";
import { ChoiceCard } from "@/components/choice-card";
import { EmptyState } from "@/components/empty-state";
import { CardsLayout } from "@/components/layouts/layouts";
import { LoadingState } from "@/components/loading-state";
import { Meter } from "@/components/meter";
import { Facts, StatStrip } from "@/components/facts";
import { StatusDot } from "@/components/status";
import { SearchBox } from "@/components/search-box";
import { Table, type TableColumn } from "@/components/table";

type State = "full" | "empty" | "loading" | "error";

interface SampleRow {
  build: string;
  seconds: number;
  file: string;
}

const ROWS: SampleRow[] = [
  { build: "1.4.0", seconds: 42.4, file: "app-1.4.0-windows-x64-setup.msi" },
  { build: "1.3.2", seconds: 39.1, file: "app_1.3.2_amd64.deb" },
  { build: "1.3.1", seconds: 40.2, file: "app-1.3.1.x86_64.rpm" },
  { build: "1.3.0", seconds: 12, file: "app-1.3.0-arm64-v8a-release.apk" },
];

const COLUMNS: TableColumn<SampleRow>[] = [
  {
    id: "build",
    header: "Build",
    cell: (r) => r.build,
    sortValue: (r) => r.build,
    width: 80,
    mono: true,
  },
  {
    id: "seconds",
    header: "Seconds",
    cell: (r) => r.seconds.toFixed(1),
    sortValue: (r) => r.seconds,
    width: 96,
    align: "end",
    mono: true,
  },
  {
    id: "file",
    header: "File",
    cell: (r) => r.file,
    sortValue: (r) => r.file,
    mono: true,
  },
];

function TableCard() {
  const [query, setQuery] = React.useState("");
  const rows = ROWS.filter((r) => r.file.includes(query));
  return (
    <Card
      className="h-list md:col-span-2"
      title="Builds"
      toolbar={
        <SearchBox
          value={query}
          onChange={setQuery}
          placeholder="Search builds"
          className="min-w-0 flex-1"
        />
      }
      flush
      scroll={false}
    >
      <Table
        label="Builds"
        columns={COLUMNS}
        rows={rows}
        rowKey={(r) => r.build}
        rowActions={() => [
          { id: "copy", label: "Copy file name", onSelect: () => {} },
        ]}
        state={<div className="p-6 text-center text-fg-dim">No match</div>}
      />
    </Card>
  );
}

const METERS = [
  { title: "CPU", percent: 23 },
  { title: "Memory", percent: 71 },
  { title: "Disk", percent: 94 },
];

/** Layout d: cards in a grid, in every card state. */
export function CardsSample({ state }: { state: State }) {
  return (
    <CardsLayout
      actions={
        <Button>
          <SyncIcon />
          Refresh
        </Button>
      }
    >
      {state === "loading" ? (
        <LoadingState />
      ) : state === "empty" ? (
        <EmptyState icon={HomeIcon} title="No cards yet" />
      ) : state === "error" ? (
        <div role="alert" className="p-6 text-error">
          Could not load the cards
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-3">
          {METERS.map((meter) => (
            <Card
              key={meter.title}
              title={meter.title}
              icon={<ServerIcon />}
              actions={
                <IconButton label="Refresh">
                  <SyncIcon />
                </IconButton>
              }
            >
              <div className="flex flex-col gap-2">
                <span className="text-title">{meter.percent}%</span>
                <Meter percent={meter.percent} label={meter.title} />
              </div>
            </Card>
          ))}
          <ChoiceCard
            icon={<ServerIcon />}
            title="Picked"
            detail="app-1.4.0.deb"
            checked
            onChange={() => {}}
          />
          <ChoiceCard
            icon={<ServerIcon />}
            title="Can't be picked"
            reason="No file for it"
            checked={false}
            onChange={() => {}}
          />
          <Card bodyClassName="flex flex-col gap-3">
            <strong className="text-heading">This server</strong>
            <StatStrip
              stats={[
                {
                  key: "status",
                  label: "Status",
                  value: (
                    <span className="flex items-center gap-2">
                      <StatusDot tone="ok" />
                      Connected
                    </span>
                  ),
                },
                { key: "open", label: "Open machines", value: "3" },
                { key: "systems", label: "Systems", value: "8" },
              ]}
            />
          </Card>
          <Card flush title="Details">
            <Facts
              facts={[
                { label: "Processor", value: "8 cores", mono: true },
                { label: "Memory", value: "20 GB", mono: true },
                { label: "Systems", value: "Windows, Linux, Android" },
              ]}
            />
          </Card>
          <Card
            title="Alerts"
            actions={
              <>
                <Button variant="ghost">Mark all read</Button>
                <Button variant="ghost">Open alerts</Button>
              </>
            }
          >
            <span>The disk on This server is 94% full</span>
          </Card>
          <Card title="Loading card" loading />
          <Card title="Empty card" empty="No data yet" />
          <Card title="Error card" error="Could not reach the host" />
          <TableCard />
        </div>
      )}
    </CardsLayout>
  );
}
