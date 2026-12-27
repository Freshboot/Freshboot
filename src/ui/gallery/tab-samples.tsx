import { IconButton } from "@/components/button";
import { BarTab, RowEndButton, ToolTab } from "@/components/frame-kit";
import {
  CodeSquareIcon,
  DashboardIcon,
  DeviceDesktopIcon,
  FileIcon,
  KebabHorizontalIcon,
  PackageIcon,
  PencilIcon,
  SearchIcon,
  SyncIcon,
  TerminalIcon,
} from "@/components/icons";
import { kit } from "@/components/kit-looks";
import { ToolRow } from "@/components/pane";
import { moveBetweenTabs } from "@/components/tab-keys";
import { cn } from "@/lib/utils";

const noop = () => {};

/**
 * The window tab bar and the tool row: tabs in front and behind, tabs with a
 * close button, and the row's buttons.
 */
export function WindowTabsSample() {
  return (
    <div className="line-box">
      <div
        role="tablist"
        onKeyDown={moveBetweenTabs}
        aria-label="Window tabs"
        className={cn("flex h-touch items-stretch", kit.frame, kit.lineBottom)}
      >
        <div className="flex min-w-0 flex-1 items-stretch gap-1 overlap-b px-1">
          <BarTab icon={<DashboardIcon />} aria-label="Home" />
          <BarTab
            icon={<DeviceDesktopIcon />}
            label="Windows 11"
            title="Windows 11"
            active
            tools={
              <RowEndButton always label="Refresh">
                <SyncIcon />
              </RowEndButton>
            }
            onClose={noop}
            closeLabel="Close"
          />
          <BarTab
            icon={<PackageIcon />}
            label="Apps"
            onClose={noop}
            closeLabel="Close"
          />
          <BarTab
            icon={<DeviceDesktopIcon />}
            label="A long machine name that is cut off"
            labelStyle={{ maxWidth: 120 }}
            title="A long machine name that is cut off"
            onClose={noop}
            closeLabel="Close"
          />
        </div>
      </div>
      <ToolRow>
        <div
          role="tablist"
          onKeyDown={moveBetweenTabs}
          aria-label="Tools"
          className="flex shrink-0 items-center gap-1"
        >
          <ToolTab icon={<DashboardIcon />}>Overview</ToolTab>
          <ToolTab icon={<DeviceDesktopIcon />} active>
            Screen
          </ToolTab>
          <ToolTab icon={<TerminalIcon />} onClose={noop} closeLabel="Close">
            Log
          </ToolTab>
          <ToolTab icon={<SearchIcon />}>Files</ToolTab>
          <ToolTab icon={<FileIcon />} active onClose={noop} closeLabel="Close">
            notes.txt
          </ToolTab>
        </div>
        <IconButton label="More tools">
          <KebabHorizontalIcon />
        </IconButton>
        <div className="ms-auto flex items-center gap-1 ps-2">
          <IconButton label="Commands">
            <CodeSquareIcon />
          </IconButton>
          <IconButton label="Rename">
            <PencilIcon />
          </IconButton>
        </div>
      </ToolRow>
    </div>
  );
}
