import { Button, IconButton } from "@/components/button";
import {
  BarMenu,
  BarMenuEntry,
  BarMenuFacts,
  BarMenuItem,
  BarMenuLabel,
  BarMenuLine,
} from "@/components/bar-menu";
import { BarButton, BarTab, ToolTab } from "@/components/frame-kit";
import {
  CopyIcon,
  DashboardIcon,
  DeviceDesktopIcon,
  HistoryIcon,
  KebabHorizontalIcon,
  PackageIcon,
  SearchIcon,
  StopIcon,
  SyncIcon,
  TerminalIcon,
  XIcon,
} from "@/components/icons";
import { kit } from "@/components/kit-looks";
import { Pane, StatusBar } from "@/components/pane";
import { Popover, PopoverTrigger } from "@/components/popover";
import { cn } from "@/lib/utils";
import type { GalleryOpen } from "./component-sections";
import { Section } from "./component-sections";

const noop = () => {};

/** The tab bar below the page: tabs hang from the line, the mark at the foot. */
function BottomTabsSample() {
  return (
    <div className="overflow-hidden rounded-card line-box">
      <div className="h-tool-row" />
      <div
        role="tablist"
        aria-label="Window tabs below"
        className={cn("flex h-touch items-stretch", kit.frame, kit.lineTop)}
      >
        <div className="flex min-w-0 flex-1 items-stretch gap-1 overlap-t px-1">
          <BarTab icon={<DashboardIcon />} aria-label="Home" bottom />
          <BarTab
            icon={<TerminalIcon />}
            label="Windows 11"
            active
            bottom
            onClose={noop}
            closeLabel="Close"
          />
          <BarTab
            icon={<PackageIcon />}
            label="Apps"
            bottom
            onClose={noop}
            closeLabel="Close"
          />
        </div>
      </div>
    </div>
  );
}

/** Tools as a list beside the page. */
function StackedToolsSample() {
  return (
    <div className="flex h-list overflow-hidden rounded-card line-box">
      <Pane className="flex w-list shrink-0 flex-col gap-1 overflow-y-auto p-2">
        <div
          role="tablist"
          aria-orientation="vertical"
          aria-label="Tools"
          className="flex flex-col gap-1"
        >
          <ToolTab icon={<DashboardIcon />} stacked>
            Overview
          </ToolTab>
          <ToolTab icon={<DeviceDesktopIcon />} active stacked>
            Screen
          </ToolTab>
          <ToolTab
            icon={<TerminalIcon />}
            stacked
            onClose={noop}
            closeLabel="Close"
          >
            Log
          </ToolTab>
          <ToolTab icon={<SearchIcon />} stacked>
            Files
          </ToolTab>
        </div>
        <Button variant="ghost" className="w-full justify-start gap-2 px-3">
          <KebabHorizontalIcon />
          More tools
        </Button>
      </Pane>
      <Pane edge="start" className="flex-1" />
    </div>
  );
}

/** The bottom bar and its menus: facts, items and longer entries. */
function BarMenusSample({ open }: { open: GalleryOpen }) {
  return (
    <div className="overflow-hidden rounded-card line-box">
      <div className="h-list" />
      <StatusBar className="gap-1">
        <Popover defaultOpen={open === "menu"}>
          <PopoverTrigger asChild>
            <BarButton>Windows 11 open, 3 ms</BarButton>
          </PopoverTrigger>
          <BarMenu label="Windows 11">
            <BarMenuFacts
              facts={[
                { label: "Size", value: "Medium" },
                { label: "Open since", value: "3:22 PM" },
                { label: "Delay", value: "3 ms" },
              ]}
            />
            <BarMenuLine />
            <BarMenuItem icon={<CopyIcon />} label="Copy name" onClick={noop} />
            <BarMenuItem icon={<SyncIcon />} label="Restart" onClick={noop} />
            <BarMenuItem
              icon={<StopIcon />}
              label="Close machine"
              danger
              onClick={noop}
            />
          </BarMenu>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <BarButton>1 job</BarButton>
          </PopoverTrigger>
          <BarMenu label="Jobs" wide>
            <BarMenuLabel>Jobs</BarMenuLabel>
            <BarMenuEntry
              title="Upload app-1.4.0.msi"
              detail="Running, 40 of 120 MB"
              actions={<Button variant="ghost">Stop</Button>}
            />
            <BarMenuEntry title="Build Fedora 43" detail="Done" />
          </BarMenu>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <BarButton className="ms-auto">2 open machines</BarButton>
          </PopoverTrigger>
          <BarMenu label="Open machines" align="end">
            <BarMenuItem
              icon={<TerminalIcon />}
              label="Windows 11"
              onClick={noop}
              end={
                <IconButton label="Close">
                  <XIcon />
                </IconButton>
              }
            />
            <BarMenuItem
              icon={<HistoryIcon />}
              label="Ubuntu 24.04 (still open)"
              onClick={noop}
            />
            <BarMenuLine />
            <BarMenuItem icon={<StopIcon />} label="Close all" onClick={noop} />
          </BarMenu>
        </Popover>
      </StatusBar>
    </div>
  );
}

export function BarSection({ open }: { open: GalleryOpen }) {
  return (
    <Section id="bar" title="Tabs below, tool list and bottom bar">
      <BottomTabsSample />
      <StackedToolsSample />
      <BarMenusSample open={open} />
    </Section>
  );
}
