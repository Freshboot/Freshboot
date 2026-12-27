import * as React from "react";
import { toast } from "sonner";
import {
  AlertIcon,
  CopyIcon,
  DashboardIcon,
  DeviceDesktopIcon,
  FileDirectoryIcon,
  FileIcon,
  GearIcon,
  PackageIcon,
  PencilIcon,
  PlusIcon,
  ServerIcon,
  SyncIcon,
  TerminalIcon,
  TrashIcon,
} from "@/components/icons";
import { Badge } from "@/components/badge";
import { Button, ButtonGroup, IconButton } from "@/components/button";
import { Checkbox } from "@/components/checkbox";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogClose,
} from "@/components/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/dropdown-menu";
import { EmptyState } from "@/components/empty-state";
import {
  ErrorLine,
  FormFooter,
  FormRow,
  SectionHeading,
} from "@/components/form-row";
import { Input } from "@/components/input";
import { FormPageSample } from "./form-page-sample";
import { KeyHint } from "@/components/kbd";
import { List, ListGroup, ListRow } from "@/components/list";
import {
  AdvancedBlock,
  SectionCard,
  SectionColumns,
} from "@/components/section-card";
import { SubPage } from "@/components/sub-page";
import { LoadingState } from "@/components/loading-state";
import { Meter } from "@/components/meter";
import { Pane, StatusBar, StatusBarItem, ToolRow } from "@/components/pane";
import type { RowAction } from "@/components/row-actions";
import { SearchBox } from "@/components/search-box";
import { Select } from "@/components/select";
import { ProgressBar, Spinner } from "@/components/spinner";
import { SplitHandle } from "@/components/split-handle";
import { Switch } from "@/components/switch";
import { Table, type TableColumn } from "@/components/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/tabs";
import { Textarea } from "@/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/tooltip";
import { useConfirm } from "@/components/surface/surface-hooks";
import { NavRow } from "@/components/frame-kit";
import { WindowTabsSample } from "./tab-samples";
import {
  LONG_TEXT,
  SYSTEMS,
  sampleMachines,
  type SampleMachine,
} from "./sample-data";

/** What the gallery opens on load, so a picture or a check can see it. */
export type GalleryOpen =
  | "menu"
  | "dialog"
  | "confirm"
  | "select"
  | "tooltip"
  | "toast"
  | "side"
  | "edit"
  | null;

export function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Pane
      as="section"
      id={id}
      edge="between"
      className="flex flex-col gap-3 p-4"
    >
      <SectionHeading title={title} />
      {children}
    </Pane>
  );
}

function Row({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

function rowActions(name: string): RowAction[] {
  return [
    {
      id: "open",
      label: "Open",
      icon: <TerminalIcon />,
      onSelect: () => toast(`Open ${name}`),
    },
    {
      id: "edit",
      label: "Edit",
      icon: <PencilIcon />,
      onSelect: () => toast(`Edit ${name}`),
    },
    {
      id: "copy",
      label: "Copy name",
      icon: <CopyIcon />,
      onSelect: () => toast("Copied"),
    },
    {
      id: "delete",
      label: "Delete",
      icon: <TrashIcon />,
      danger: true,
      separator: true,
      onSelect: () => toast.error(`Deleted ${name}`),
    },
  ];
}

export function ButtonSection() {
  const [busy, setBusy] = React.useState(false);
  return (
    <Section id="buttons" title="Buttons">
      <Row>
        <Button variant="primary">
          <PlusIcon />
          Open a machine
        </Button>
        <Button>Import</Button>
        <Button variant="danger">
          <TrashIcon />
          Delete
        </Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="link">A link button</Button>
      </Row>
      <Row>
        <Button variant="primary" disabled>
          Primary off
        </Button>
        <Button disabled>Normal off</Button>
        <Button variant="danger" disabled>
          Danger off
        </Button>
        <Button
          busy={busy}
          onClick={() => {
            setBusy(true);
            setTimeout(() => setBusy(false), 2000);
          }}
        >
          <SyncIcon />
          Busy for 2 s
        </Button>
        <Button variant="primary" busy>
          Always busy
        </Button>
      </Row>
      <Row>
        <IconButton label="Settings">
          <GearIcon />
        </IconButton>
        <IconButton label="Refresh">
          <SyncIcon />
        </IconButton>
        <IconButton label="Delete" disabled>
          <TrashIcon />
        </IconButton>
        <KeyHint label="Command palette" keys={["Ctrl", "Shift", "P"]} />
      </Row>
    </Section>
  );
}

export function FieldSection({ open }: { open: GalleryOpen }) {
  const [text, setText] = React.useState("");
  const [search, setSearch] = React.useState("win");
  const [checked, setChecked] = React.useState(true);
  const [on, setOn] = React.useState(true);
  return (
    <Section id="fields" title="Fields">
      <div className="flex max-w-form-width flex-col gap-3">
        <FormRow label="Name" htmlFor="g-name" hint="Shown in the sidebar">
          <Input
            id="g-name"
            value={text}
            placeholder="My app"
            onChange={(event) => setText(event.target.value)}
          />
        </FormRow>
        <FormRow
          label="Memory"
          htmlFor="g-memory"
          error="Use a number from 2 to 64"
        >
          <Input id="g-memory" type="number" defaultValue={900} aria-invalid />
        </FormRow>
        <FormRow label="Off" htmlFor="g-off">
          <Input id="g-off" defaultValue="Can't change this" disabled />
        </FormRow>
        <FormRow label="Notes" htmlFor="g-notes">
          <Textarea id="g-notes" defaultValue={"Two lines of text\nin a box"} />
        </FormRow>
        <FormRow label="Size">
          <Select
            aria-label="Size"
            defaultValue="medium"
            defaultOpen={open === "select"}
            options={[
              { value: "small", label: "Small" },
              { value: "medium", label: "Medium" },
              { value: "large", label: "Large" },
              { value: "off", label: "Not here", disabled: true },
            ]}
          />
        </FormRow>
        <FormRow label="Search">
          <SearchBox
            value={search}
            onChange={setSearch}
            placeholder="Search machines"
          />
        </FormRow>
        <FormRow label="Options">
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2">
              <Checkbox
                checked={checked}
                onCheckedChange={(next) => setChecked(next === true)}
              />
              Keep open
            </label>
            <label className="flex items-center gap-2">
              <Checkbox checked="indeterminate" />
              Some of them
            </label>
            <label className="flex items-center gap-2 text-fg-dim">
              <Checkbox disabled />
              Off
            </label>
          </div>
        </FormRow>
        <FormRow label="Switches">
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2">
              <Switch checked={on} onCheckedChange={setOn} />
              Open the app after install
            </label>
            <label className="flex items-center gap-2 text-fg-dim">
              <Switch disabled />
              Off
            </label>
          </div>
        </FormRow>
      </div>
      <ErrorLine>Could not reach the host: connection refused</ErrorLine>
    </Section>
  );
}

export function MenuSection({ open }: { open: GalleryOpen }) {
  const [wrap, setWrap] = React.useState(true);
  const [net, setNet] = React.useState("internet");
  return (
    <Section id="menus" title="Menus">
      <Row>
        <DropdownMenu defaultOpen={open === "menu"} modal={false}>
          <DropdownMenuTrigger asChild>
            <Button>Menu</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>Machine</DropdownMenuLabel>
            <DropdownMenuItem>
              <DeviceDesktopIcon />
              Open screen
              <DropdownMenuShortcut>Enter</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem>
              <PencilIcon />
              Edit
            </DropdownMenuItem>
            <DropdownMenuCheckboxItem checked={wrap} onCheckedChange={setWrap}>
              Wrap lines
            </DropdownMenuCheckboxItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Network</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={net} onValueChange={setNet}>
                  <DropdownMenuRadioItem value="internet">
                    Internet
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="off">Off</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem disabled>Not now</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="danger">
              <TrashIcon />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tooltip defaultOpen={open === "tooltip"}>
          <TooltipTrigger asChild>
            <Button>Tooltip</Button>
          </TooltipTrigger>
          <TooltipContent>Shows after a short wait</TooltipContent>
        </Tooltip>
      </Row>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            data-gallery="context-target"
            className="flex h-action-row items-center justify-center rounded-control line-box text-fg-dim"
          >
            Right click here
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuLabel>Machine</ContextMenuLabel>
          <ContextMenuItem>
            <CopyIcon />
            Copy
            <ContextMenuShortcut>Ctrl C</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem>Paste</ContextMenuItem>
          <ContextMenuCheckboxItem checked={wrap} onCheckedChange={setWrap}>
            Wrap lines
          </ContextMenuCheckboxItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger>Send keys</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Ctrl Alt Del</ContextMenuItem>
              <ContextMenuItem>Alt Tab</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuSeparator />
          <ContextMenuItem variant="danger">Remove</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </Section>
  );
}

export function DialogSection({ open }: { open: GalleryOpen }) {
  const confirm = useConfirm();
  const asked = React.useRef(false);
  const ask = React.useCallback(async () => {
    const ok = await confirm({
      title: "Delete My app?",
      description: "Its builds and results go too. This can't be undone.",
      confirmLabel: "Delete",
    });
    toast(ok ? "Deleted" : "Kept");
  }, [confirm]);
  React.useEffect(() => {
    if (open === "confirm" && !asked.current) {
      asked.current = true;
      void ask();
    }
    if (open === "toast") {
      toast("Saved");
      toast.error("Could not open Windows 11");
    }
  }, [open, ask]);
  return (
    <Section id="dialogs" title="Dialogs, confirm and toasts">
      <Row>
        <Dialog defaultOpen={open === "dialog"}>
          <DialogTrigger asChild>
            <Button>Small dialog</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Rename folder</DialogTitle>
              <DialogDescription>
                Apps in it stay as they are.
              </DialogDescription>
            </DialogHeader>
            <Input aria-label="Folder name" defaultValue="Releases" />
            <DialogFooter>
              <DialogClose asChild>
                <Button>Cancel</Button>
              </DialogClose>
              <DialogClose asChild>
                <Button variant="primary">Rename</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Button variant="danger" onClick={() => void ask()}>
          Confirm
        </Button>
        <Button onClick={() => toast("Saved")}>Toast</Button>
        <Button onClick={() => toast.error("Could not open Windows 11")}>
          Error toast
        </Button>
      </Row>
    </Section>
  );
}

export function TabsSection() {
  return (
    <Section id="tabs" title="Tabs and tool row">
      <WindowTabsSample />
      <div className="line-box">
        <ToolRow>
          <IconButton label="New">
            <PlusIcon />
          </IconButton>
          <IconButton label="Refresh">
            <SyncIcon />
          </IconButton>
          <span className="ms-auto text-small text-fg-dim">3 selected</span>
        </ToolRow>
        <Tabs defaultValue="general">
          <TabsList className="line-t">
            <TabsTrigger value="general">General</TabsTrigger>
            <TabsTrigger value="install">Install</TabsTrigger>
            <TabsTrigger value="network">Network</TabsTrigger>
            <TabsTrigger value="off" disabled>
              Off
            </TabsTrigger>
          </TabsList>
          <TabsContent value="general" className="p-3">
            General settings go here.
          </TabsContent>
          <TabsContent value="install" className="p-3">
            Install settings go here.
          </TabsContent>
          <TabsContent value="network" className="p-3">
            Network settings go here.
          </TabsContent>
        </Tabs>
        <StatusBar>
          <StatusBarItem>
            <ServerIcon />
            This server
          </StatusBarItem>
          <StatusBarItem>UTF-8</StatusBarItem>
          <StatusBarItem className="ms-auto">Connected</StatusBarItem>
        </StatusBar>
      </div>
    </Section>
  );
}

export function StatusSection() {
  return (
    <Section id="status" title="Badges, meters and busy">
      <Row>
        <Badge>neutral</Badge>
        <Badge variant="accent">accent</Badge>
        <Badge variant="ok">online</Badge>
        <Badge variant="warn">slow</Badge>
        <Badge variant="error">offline</Badge>
      </Row>
      <div className="grid max-w-form-width gap-3">
        <Meter percent={12} label="CPU" />
        <Meter percent={72} label="Memory" value="5.8 of 8 GB" />
        <Meter percent={96} label="Disk" />
        <Meter percent={null} label="Swap" value="Unknown" />
        <ProgressBar value={40} label="Upload" />
        <ProgressBar label="Waiting for size" />
        <ProgressBar value={70} tone="error" label="Failed upload" />
      </div>
      <Row>
        <Spinner label="Connecting" />
        <span className="text-fg-dim">Connecting</span>
      </Row>
    </Section>
  );
}

const MACHINE_COLUMNS: TableColumn<SampleMachine>[] = [
  {
    id: "name",
    header: "Name",
    cell: (row) => row.name,
    sortValue: (row) => row.name,
    width: 160,
  },
  {
    id: "system",
    header: "System",
    cell: (row) => row.system,
    sortValue: (row) => row.system,
    width: 140,
  },
  {
    id: "build",
    header: "Build",
    cell: (row) => row.build,
    mono: true,
    dim: true,
    width: 100,
  },
  {
    id: "status",
    header: "Status",
    cell: (row) => (
      <Badge
        variant={
          row.status === "open"
            ? "ok"
            : row.status === "failed"
              ? "error"
              : "neutral"
        }
      >
        {row.status}
      </Badge>
    ),
    sortValue: (row) => row.status,
    width: 110,
  },
  {
    id: "memory",
    header: "Memory",
    cell: (row) => `${row.memory}%`,
    sortValue: (row) => row.memory,
    align: "end",
    width: 90,
  },
  { id: "size", header: "Size", cell: (row) => row.size, dim: true },
];

export function MachineTable({
  count,
  state,
  className,
  tall,
}: {
  count: number;
  state?: React.ReactNode;
  className?: string;
  tall?: boolean;
}) {
  const rows = React.useMemo(() => sampleMachines(count), [count]);
  const [selected, setSelected] = React.useState<Set<string>>(
    () => new Set(["machine-2"]),
  );
  return (
    <Table
      label="Machines"
      columns={MACHINE_COLUMNS}
      rows={state ? [] : rows}
      rowKey={(row) => row.id}
      selected={selected}
      onSelectedChange={setSelected}
      rowActions={(row) => rowActions(row.name)}
      onRowOpen={(row) => toast(`Open ${row.name}`)}
      state={state}
      className={className}
      tall={tall}
    />
  );
}

export function TableSection() {
  return (
    <Section id="table" title="Table">
      <p className="text-fg-dim">
        1,200 rows, only the ones in view are drawn. Sort by a head, drag a head
        edge to resize, right click a row.
      </p>
      <div className="flex h-side-list flex-col line-box">
        <MachineTable count={1200} />
      </div>
    </Section>
  );
}

const TREE_GROUPS = [
  {
    id: "releases",
    label: "Releases",
    apps: ["My app", "Other app", LONG_TEXT],
  },
  { id: "nightly", label: "Nightly", apps: ["Next app"] },
];

/** A folder list like the side lists, on the shared List parts. */
export function TreeSample() {
  const [open, setOpen] = React.useState<Set<string>>(
    () => new Set(["releases"]),
  );
  const [selected, setSelected] = React.useState("My app");
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <List label="Apps" fill>
      {TREE_GROUPS.map((group) => (
        <ListGroup
          key={group.id}
          title={group.label}
          icon={<FileDirectoryIcon />}
          count={group.apps.length}
          open={open.has(group.id)}
          onToggle={() => toggle(group.id)}
        >
          {group.apps.map((name) => (
            <ListRow
              key={name}
              icon={<PackageIcon />}
              title={name}
              selected={selected === name}
              menu={rowActions(name)}
              onSelect={() => setSelected(name)}
              onOpen={() => toast(`Open ${name}`)}
            />
          ))}
        </ListGroup>
      ))}
      <ListRow
        icon={<FileIcon />}
        title="readme.md"
        selected={selected === "notes"}
        onSelect={() => setSelected("notes")}
      />
    </List>
  );
}

export function ListSection() {
  const [selected, setSelected] = React.useState("Windows 11");
  const [open, setOpen] = React.useState(true);
  const rows = SYSTEMS.slice(0, 3);
  return (
    <Section id="lists" title="Tree and list rows">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="overflow-hidden rounded-card line-box">
          <TreeSample />
        </div>
        <Pane
          area="frame"
          className="overflow-hidden rounded-card line-box py-1"
        >
          <TreeSample />
        </Pane>
        <List label="Machines">
          {rows.map((name) => (
            <ListRow
              key={name}
              icon={<DeviceDesktopIcon />}
              title={name}
              detail="Medium"
              end={<Badge variant="ok">open</Badge>}
              selected={selected === name}
              menu={rowActions(name)}
              onSelect={() => setSelected(name)}
            />
          ))}
          <ListRow
            icon={<AlertIcon />}
            title={LONG_TEXT}
            detail={LONG_TEXT}
            menu={rowActions("long")}
          />
        </List>
        <List label="Commands">
          <ListGroup
            title="Setup"
            count={2}
            open={open}
            onToggle={() => setOpen(!open)}
          >
            <ListRow title="Install the app" menu={rowActions("install")} />
            <ListRow title="Open the app" menu={rowActions("open")} />
          </ListGroup>
          <ListRow title="Read the log" menu={rowActions("log")} />
        </List>
      </div>
    </Section>
  );
}

export function FormSection() {
  const [kind, setKind] = React.useState<"small" | "medium" | "large">(
    "medium",
  );
  return (
    <Section id="forms" title="Form sections and sub page">
      <div className="flex flex-col gap-4">
        <div className="flex h-dialog flex-col overflow-hidden rounded-card line-box">
          <SubPage
            onBack={() => toast("Back")}
            title="Add rule"
            history={false}
            actions={<Button variant="primary">Save and test</Button>}
            footer={
              <FormFooter
                onCancel={() => toast("Cancel")}
                onSave={() => toast("Save")}
                dirty
              />
            }
          >
            <div className="p-3">
              <SectionColumns
                side={
                  <SectionCard title="Extras">
                    <FormRow label="Keep a record">
                      <Switch aria-label="Keep a record" />
                    </FormRow>
                    <AdvancedBlock>
                      <FormRow label="Run first">
                        <Input placeholder="app --version" />
                      </FormRow>
                    </AdvancedBlock>
                  </SectionCard>
                }
              >
                <SectionCard
                  title="Where it may go"
                  actions={<Button variant="ghost">Test</Button>}
                  help={{ href: "https://docs.freshboot.site" }}
                >
                  <FormRow label="Address" hint="A name or an IP">
                    <Input placeholder="example.com" />
                  </FormRow>
                  <FormRow label="Size">
                    <ButtonGroup<"small" | "medium" | "large">
                      label="Size"
                      value={kind}
                      onChange={setKind}
                      items={[
                        { value: "small", label: "Small" },
                        { value: "medium", label: "Medium" },
                        { value: "large", label: "Large" },
                      ]}
                    />
                  </FormRow>
                  <FormRow label="Port" error="Use a number from 1 to 65535">
                    <Input defaultValue="0" />
                  </FormRow>
                </SectionCard>
                <SectionCard title="Sign in">
                  <FormRow label="Username">
                    <Input placeholder="tester" />
                  </FormRow>
                </SectionCard>
              </SectionColumns>
            </div>
          </SubPage>
        </div>
        <FormPageSample />
      </div>
    </Section>
  );
}

export function StateSection() {
  return (
    <Section id="states" title="Empty, loading and error">
      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-card line-box">
          <EmptyState icon={PackageIcon} title="No apps yet" />
        </div>
        <div className="rounded-card line-box">
          <LoadingState />
        </div>
        <div className="flex flex-col gap-2 rounded-card p-3 line-box">
          <ErrorLine>Could not load apps: the server said 500</ErrorLine>
          <div>
            <Button>
              <SyncIcon />
              Try again
            </Button>
          </div>
        </div>
      </div>
    </Section>
  );
}

const PAGES = [
  { id: "home", label: "Home", icon: <DashboardIcon /> },
  { id: "apps", label: "Apps", icon: <PackageIcon /> },
  { id: "systems", label: "Systems", icon: <DeviceDesktopIcon /> },
  { id: "hosts", label: "Hosts", icon: <ServerIcon /> },
];

/** The sidebar parts: pinned rows and the drag line. */
export function SidebarSection() {
  const [active, setActive] = React.useState("home");
  const [height, setHeight] = React.useState(96);
  return (
    <Section id="sidebar" title="Sidebar">
      <div className="flex flex-wrap items-start gap-4">
        <Pane
          area="frame"
          className="flex h-list w-sidebar shrink-0 flex-col overflow-hidden rounded-card line-box"
        >
          <div
            className="shrink-0 overflow-y-auto"
            style={{ maxHeight: height }}
          >
            {PAGES.map((page) => (
              <NavRow
                key={page.id}
                icon={page.icon}
                label={page.label}
                selected={active === page.id}
                onClick={() => setActive(page.id)}
              />
            ))}
          </div>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <SplitHandle
              orientation="horizontal"
              label="Resize pinned pages"
              onResize={(delta) =>
                setHeight((h) => Math.max(32, Math.min(200, h + delta)))
              }
            />
            <TreeSample />
          </div>
        </Pane>
      </div>
    </Section>
  );
}
