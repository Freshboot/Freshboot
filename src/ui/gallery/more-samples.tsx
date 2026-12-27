import * as React from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/alert";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/dropdown-menu";
import { DropHint } from "@/components/float-line";
import { AlertIcon, InfoIcon, UploadIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { JobProgress } from "@/components/job-progress";
import { Kbd, KbdKey } from "@/components/kbd";
import { Label } from "@/components/label";
import { NoticePanel } from "@/components/notice-panel";
import { StickyFooter } from "@/components/form-row";
import { FrameRule } from "@/components/frame-kit";
import { ListBadge, ListCard, RowButton } from "@/components/list";
import { CodePreview } from "@/components/pane";
import { ToastCard } from "@/components/sonner";
import {
  InlineView,
  PanePrompt,
  SurfaceScope,
} from "@/components/surface/surface-scope";
import { PointMenu } from "@/components/point-menu";
import { Separator } from "@/components/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/sheet";
import { SkipLink } from "@/components/skip-link";
import { RefreshIcon } from "@/components/spinner";
import { ViewTabs } from "@/components/view-tabs";
import { Section } from "./component-sections";

type View = "machines" | "results" | "builds";

/** Notices, copy lines, the sheet, the point menu and other small parts. */
export function MoreSection() {
  const [view, setView] = React.useState<View>("machines");
  const [sheet, setSheet] = React.useState(false);
  const [point, setPoint] = React.useState<{ x: number; y: number } | null>(
    null,
  );
  return (
    <Section id="more" title="Notices, sheet and small parts">
      <SkipLink target="more" label="Skip to this section" />
      <ViewTabs<View>
        label="Show"
        value={view}
        onChange={setView}
        tabs={[
          { id: "machines", label: "Machines", count: 3 },
          { id: "results", label: "Results" },
          { id: "builds", label: "Builds", count: 12 },
        ]}
      />
      <div className="grid gap-3 md:grid-cols-2">
        <Alert>
          <InfoIcon />
          <AlertTitle>Saved states are per host</AlertTitle>
          <AlertDescription>Each host builds its own.</AlertDescription>
        </Alert>
        <Alert variant="destructive">
          <AlertIcon />
          <AlertTitle>The build failed</AlertTitle>
          <AlertDescription>The host ran out of disk space.</AlertDescription>
        </Alert>
        <div className="rounded-card line-box">
          <NoticePanel icon={InfoIcon} title="No systems are built yet">
            Build one to open a machine.
          </NoticePanel>
        </div>
        <div className="rounded-card line-box">
          <NoticePanel
            icon={AlertIcon}
            tone="warning"
            title="This host is slow"
          >
            It has no virtualization.
          </NoticePanel>
        </div>
      </div>
      <div className="flex max-w-form-width flex-col gap-3">
        <CopyLine value="docker run -p 8400:8400 ghcr.io/freshboot/freshboot" />
        <CopyLine
          wrap
          value="docker run -p 8400:8400 --device /dev/kvm -v freshboot:/data ghcr.io/freshboot/freshboot"
        />
        <JobProgress percent={40} label="Building Fedora 43" />
        <JobProgress percent={null} label="Waiting for a host" />
        <Separator />
        <div className="flex items-center gap-2">
          <Label htmlFor="g-label">Label</Label>
          <Input id="g-label" defaultValue="Next to its field" />
        </div>
        <div className="flex items-center gap-2">
          <Kbd>
            <KbdKey>Ctrl</KbdKey>
            <KbdKey>K</KbdKey>
          </Kbd>
          <Button>
            <RefreshIcon busy={false} />
            Refresh
          </Button>
          <Button>
            <RefreshIcon busy />
            Refreshing
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setSheet(true)}>Open a sheet</Button>
        <Sheet open={sheet} onOpenChange={setSheet}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>Machine settings</SheetTitle>
              <SheetDescription>They apply at the next open.</SheetDescription>
            </SheetHeader>
            <SheetFooter>
              <Button variant="primary">Save</Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>
        <Button
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            setPoint({ x: box.left, y: box.bottom });
          }}
        >
          Menu at a point
        </Button>
        {point && (
          <PointMenu x={point.x} y={point.y} onClose={() => setPoint(null)}>
            <DropdownMenuItem onSelect={() => toast("Pasted")}>
              Paste
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => toast("Cleared")}>
              Clear
            </DropdownMenuItem>
          </PointMenu>
        )}
      </div>
      <div className="relative h-action-row w-form-width max-w-full">
        <DropHint>
          <UploadIcon />
          Drop files to send them
        </DropHint>
      </div>
      <RowSamples />
      <SurfaceSamples />
    </Section>
  );
}

/** Card rows, a row that opens something, report text and a sidebar rule. */
function RowSamples() {
  return (
    <div className="flex max-w-form-width flex-col gap-3">
      <ListCard>
        <RowButton onClick={() => toast("Opened")}>
          <span className="min-w-0 flex-1 truncate">Windows 11</span>
          <ListBadge tone="success">ready</ListBadge>
          <ListBadge tone="warning">old</ListBadge>
          <ListBadge>12 GB</ListBadge>
        </RowButton>
        <p className="px-3 py-2 text-small text-fg-dim">
          Built yesterday on this server
        </p>
      </ListCard>
      <CodePreview>
        {"$ sudo apt install ./app.deb\nSetting up app (1.0) ..."}
      </CodePreview>
      <FrameRule />
      <div className="max-h-action-row overflow-auto rounded-card line-box">
        <p className="p-3">A long form scrolls under its buttons.</p>
        <StickyFooter>
          <Button variant="primary">Save</Button>
          <Button>Cancel</Button>
        </StickyFooter>
      </div>
      <Button onClick={() => toast.custom(() => <ToastCard>Saved</ToastCard>)}>
        Custom toast
      </Button>
    </div>
  );
}

/** A view that takes over its surface, and a small card over it. */
function SurfaceSamples() {
  const [view, setView] = React.useState(false);
  const [prompt, setPrompt] = React.useState(false);
  return (
    <div className="flex h-dialog max-w-form-width flex-col overflow-hidden rounded-card line-box bg-content">
      <SurfaceScope>
        <div className="flex gap-2 p-3">
          <Button onClick={() => setView(true)}>Open a view</Button>
          <Button onClick={() => setPrompt(true)}>Ask for a password</Button>
        </div>
        <InlineView open={view} onOpenChange={setView} title="Edit app">
          <p className="p-3">The view covers what opened it.</p>
        </InlineView>
        <PanePrompt
          open={prompt}
          title="Password"
          description="For this machine only."
          onCancel={() => setPrompt(false)}
          actions={
            <Button variant="primary" onClick={() => setPrompt(false)}>
              Continue
            </Button>
          }
        >
          <Input type="password" aria-label="Password" />
        </PanePrompt>
      </SurfaceScope>
    </div>
  );
}
