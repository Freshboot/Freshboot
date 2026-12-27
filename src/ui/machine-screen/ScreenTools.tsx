import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, IconButton } from "@/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/dropdown-menu";
import {
  CommandPaletteIcon,
  CopyIcon,
  DeviceDesktopIcon,
  MuteIcon,
  PasteIcon,
  PulseIcon,
  ScreenFullIcon,
  ScreenNormalIcon,
  TypographyIcon,
  UnmuteIcon,
  ZoomOutIcon,
} from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/popover";
import { Slider } from "@/components/slider";
import { Textarea } from "@/components/textarea";
import { useMediaQuery } from "@/hooks/use-media-query";
import { copyToClipboard } from "@/lib/clipboard";
import { LEAVE_KEYS } from "./keyboard";
import { PeopleButton } from "./PeopleButton";
import { PhoneSettings } from "./PhoneSettings";
import type { ScreenSession, ScreenState } from "./session";

/** Keys the browser or this computer would keep for itself. */
const CHORDS = [
  { name: "Ctrl+Alt+Del", keys: ["ControlLeft", "AltLeft", "Delete"] },
  { name: "Alt+Tab", keys: ["AltLeft", "Tab"] },
  { name: "Alt+F4", keys: ["AltLeft", "F4"] },
] as const;

const SIZES = [
  "1024x768",
  "1280x720",
  "1366x768",
  "1920x1080",
  "2560x1440",
] as const;

export interface ToolsProps {
  machine: string;
  session: ScreenSession;
  state: ScreenState;
  isPhone: boolean;
  /** Opened with a shared link, which is only for the screen. */
  isShared: boolean;
  typing: boolean;
  onTyping: (typing: boolean) => void;
  size: string;
  onSize: (size: string) => void;
  zoomed: boolean;
  onUnzoom: () => void;
  stats: boolean;
  onStats: (stats: boolean) => void;
  isFull: boolean;
  /** Missing where the browser has no full screen. */
  onFull?: () => void;
  /** Gives the keyboard back to the machine. */
  onDone: () => void;
  actions?: ReactNode;
}

/** Every button for a machine's screen. */
export function ScreenTools(props: ToolsProps) {
  const { t } = useTranslation();
  const { state, isPhone, onDone } = props;
  const hasTouch = useMediaQuery("(any-pointer: coarse)");
  return (
    <>
      {!isPhone && <KeysMenu {...props} />}
      {hasTouch && (
        <IconButton
          label={t("screen.keyboard")}
          aria-pressed={props.typing}
          disabled={!state.control}
          onClick={() => props.onTyping(!props.typing)}
        >
          <TypographyIcon />
        </IconButton>
      )}
      <ClipboardButton {...props} />
      <SoundButton {...props} />
      {!isPhone && <SizeMenu {...props} />}
      {isPhone && !props.isShared && (
        <PhoneSettings
          machine={props.machine}
          disabled={!state.control}
          onClosed={backToMachine(onDone)}
        />
      )}
      <PeopleButton {...props} />
      {props.zoomed && (
        <IconButton label={t("screen.wholeView")} onClick={props.onUnzoom}>
          <ZoomOutIcon />
        </IconButton>
      )}
      <IconButton
        label={t("screen.stats")}
        aria-pressed={props.stats}
        onClick={() => {
          props.onStats(!props.stats);
          onDone();
        }}
      >
        <PulseIcon />
      </IconButton>
      {props.onFull && (
        <IconButton
          label={
            props.isFull ? t("screen.leaveFullScreen") : t("screen.fullScreen")
          }
          onClick={props.onFull}
        >
          {props.isFull ? <ScreenNormalIcon /> : <ScreenFullIcon />}
        </IconButton>
      )}
      {props.actions}
    </>
  );
}

/** Closing a menu gives the keyboard to the machine, not to the button. */
function backToMachine(onDone: () => void) {
  return (event: Event) => {
    event.preventDefault();
    onDone();
  };
}

function KeysMenu({ session, state, onDone }: ToolsProps) {
  const { t } = useTranslation();
  const press = (keys: readonly string[]) => () => session.keyboard.chord(keys);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" disabled={!state.control}>
          <CommandPaletteIcon />
          {t("screen.keys")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent onCloseAutoFocus={backToMachine(onDone)}>
        {CHORDS.map(({ name, keys }) => (
          <DropdownMenuItem key={name} onSelect={press(keys)}>
            {name}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem onSelect={press(["MetaLeft"])}>
          {t("screen.windowsKey")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={press(["PrintScreen"])}>
          {t("screen.printScreen")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>
          {t("screen.leave")}
          <DropdownMenuShortcut>{LEAVE_KEYS.join("+")}</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ClipboardButton({ session, state, onDone }: ToolsProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [tooLong, setTooLong] = useState(false);
  const { clipboard } = state;
  const send = () => {
    if (!session.setClipboard(text)) return setTooLong(true);
    setText("");
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("screen.clipboard")}
          title={t("screen.clipboard")}
        >
          <PasteIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={t("screen.clipboard")}
        className="flex flex-col gap-3"
        onCloseAutoFocus={backToMachine(onDone)}
      >
        <form
          className="flex flex-col items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <Textarea
            aria-label={t("screen.paste")}
            placeholder={t("screen.paste")}
            rows={3}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setTooLong(false);
            }}
          />
          {tooLong && (
            <p role="alert" className="text-small text-error">
              {t("screen.tooLong")}
            </p>
          )}
          <Button type="submit" disabled={!state.control || !text}>
            <PasteIcon />
            {t("screen.send")}
          </Button>
        </form>
        <div className="flex flex-col items-start gap-2">
          {clipboard ? (
            <>
              <Textarea
                aria-label={t("screen.copied")}
                readOnly
                rows={3}
                value={clipboard}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button onClick={() => void copyToClipboard(clipboard)}>
                <CopyIcon />
                {t("screen.copy")}
              </Button>
            </>
          ) : (
            <p className="text-small text-fg-dim">
              {t("screen.nothingCopied")}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function SoundButton({ session, state, onDone }: ToolsProps) {
  const { t } = useTranslation();
  const [volume, setVolume] = useState(100);
  if (state.sound !== "on") {
    const canPlay = state.sound === "off";
    const label = canPlay
      ? t("screen.soundOn")
      : window.isSecureContext
        ? t("screen.noSound")
        : t("screen.needsHttps");
    return (
      <IconButton
        label={label}
        // Not really disabled, or nobody could read why.
        aria-disabled={!canPlay}
        onClick={() => {
          session.setSound(true);
          onDone();
        }}
      >
        <MuteIcon />
      </IconButton>
    );
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("screen.sound")}
          title={t("screen.sound")}
        >
          <UnmuteIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={t("screen.sound")}
        className="flex flex-col items-start gap-2"
        onCloseAutoFocus={backToMachine(onDone)}
      >
        <Slider
          aria-label={t("screen.volume")}
          value={[volume]}
          valueText={`${volume}%`}
          onValueChange={([next = 0]) => {
            setVolume(next);
            session.setVolume(next / 100);
          }}
        />
        <Button onClick={() => session.setSound(false)}>
          <MuteIcon />
          {t("screen.soundOff")}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

function SizeMenu({ state, size, onSize, onDone }: ToolsProps) {
  const { t } = useTranslation();
  const isDense = useMediaQuery("(min-resolution: 1.75dppx)");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("screen.size")}
          title={t("screen.size")}
          disabled={!state.control}
        >
          <DeviceDesktopIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent onCloseAutoFocus={backToMachine(onDone)}>
        <DropdownMenuRadioGroup value={size} onValueChange={onSize}>
          <DropdownMenuRadioItem value="fit">
            {t("screen.fit")}
          </DropdownMenuRadioItem>
          {isDense && (
            <DropdownMenuRadioItem value="fine">
              {t("screen.fine")}
            </DropdownMenuRadioItem>
          )}
          <DropdownMenuSeparator />
          {SIZES.map((one) => (
            <DropdownMenuRadioItem key={one} value={one}>
              {one.replace("x", " x ")}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
