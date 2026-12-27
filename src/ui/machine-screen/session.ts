import { createListeners } from "@/lib/listeners";
import { get, RequestFailed } from "@/lib/api";
import type { MachineLook } from "@/lib/machines";
import { Shared } from "@/types/share";
import { Machine } from "@/types/tests";
import {
  readFrame,
  writeFrame,
  type ScreenControl,
  type ScreenFrame,
  type ViewerControl,
  type ViewerFrame,
} from "@/types/screen-protocol";
import { Keyboard } from "./keyboard";
import { Painter } from "./painter";
import type { Point } from "./pointer";
import { canPlaySound, Sound } from "./sound";
import { canShowVideo } from "./video";

export type Watcher = Extract<
  ScreenControl,
  { type: "people" }
>["people"][number];
type SizeFrame = Extract<ScreenFrame, { type: "size" }>;
type CursorFrame = Extract<ScreenFrame, { type: "cursor" }>;

/**
 * - `connecting`: the socket opens.
 * - `waiting`: it is open, but no picture came yet.
 * - `live`: the picture is what the machine shows now.
 * - `silent`: the machine did not answer for a moment. The picture may be old.
 * - `lost`: the connection broke. It comes back by itself for a while.
 * - `closed`: the machine is gone or may not be seen any more.
 */
type Phase = "connecting" | "waiting" | "live" | "silent" | "lost" | "closed";

export interface ScreenState {
  phase: Phase;
  /** Why it is lost or closed, as the server said it. */
  reason: { code: string; message: string } | null;
  /** How often it was tried again, and when the next time is. */
  attempt: number;
  retryAt: number | null;
  size: SizeFrame | null;
  mode: "tiles" | "video" | null;
  /** This browser is in control of the machine. */
  control: boolean;
  mayControl: boolean;
  /** Who else is in control. */
  by: string | null;
  /** Control has to be asked for while somebody else has it. */
  mustAsk: boolean;
  /** Everyone who looks at the machine. */
  people: Watcher[];
  /** That person took over from this browser. */
  taken: boolean;
  sound: "off" | "on" | "unavailable";
  /** The last text the machine copied. */
  clipboard: string | null;
  /** The pointer of the machine, once it is known. */
  pointer: CursorFrame | null;
}

export interface ScreenStats {
  mode: "tiles" | "video" | null;
  fps: number;
  kbps: number;
  /** There and back to the machine's host. */
  delayMs: number | null;
  /** From the arrival of a picture to the canvas. */
  drawMs: number;
  /** Only while sound is on. */
  sound: { bufferedMs: number; gaps: number; peak: number } | null;
}

export interface ScreenOptions {
  /** The id of the machine. */
  machine: string;
  /** The shared link it is watched with, by somebody who may do no more. */
  share?: string;
  /** For the wall: a small picture a few times a second, only to look at. */
  small?: { width: number; fps: number };
  /** Take control at the start when nobody else has it. */
  control?: boolean;
  /**
   * The socket of a screen that is not the one of a machine, to watch only,
   * like the one of a build. Then `machine` only names it.
   */
  path?: string;
  /** The machine is still starting, so there is nothing to connect to yet. */
  starting?: boolean;
}

const PING_MS = 2000;
/** No sign of life for this long, so the picture may be old. */
const SILENT_MS = 2500;
/** No sign of life for this long, so a new connection is better. */
const DEAD_MS = 8000;
export const MOST_ATTEMPTS = 20;
const FIRST_RETRY_MS = 500;
const MOST_RETRY_MS = 5000;
/** At most one request for a whole picture in this time. */
const REPAIR_MS = 500;
/** With this much on its way out, pointer moves are left out. */
const CROWDED = 32 * 1024;
const FULL_FPS = 60;
/** The largest text the machine takes, in bytes. */
const MAX_CLIPBOARD = 256 * 1024;

const START: ScreenState = {
  phase: "connecting",
  reason: null,
  attempt: 0,
  retryAt: null,
  size: null,
  mode: null,
  control: false,
  mayControl: false,
  by: null,
  mustAsk: false,
  people: [],
  taken: false,
  sound: "off",
  clipboard: null,
  pointer: null,
};

/**
 * The connection to the screen of one machine: what it shows, how it is
 * doing, and the way for input. It knows nothing about React, and its canvas
 * may move from one place on the page to another.
 */
export class ScreenSession {
  readonly options: ScreenOptions;
  readonly painter: Painter;
  readonly keyboard = new Keyboard((frame) => this.input(frame));
  /** Where the machine says its pointer is, for those who only watch. */
  readonly pointerMoves = createListeners<[Point]>();
  /** Text the machine just copied. */
  readonly copies = createListeners<[string]>();
  /** Input is over, so whoever collects fingers and buttons forgets them. */
  readonly releases = createListeners();

  private state = START;
  private readonly listeners = createListeners();
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private wantsControl: boolean;
  private videoWorks = true;
  private heardAt = 0;
  private pinged: { id: number; at: number } | null = null;
  private pings = 0;
  private repairedAt = -Infinity;
  private paused = false;
  private visible = true;
  private starting: boolean;
  private sound: Sound | null = null;
  private volume = 1;
  private bytes = 0;
  private delayMs: number | null = null;
  private measured = { at: 0, bytes: 0, pictures: 0 };

  constructor(options: ScreenOptions) {
    this.options = options;
    this.wantsControl = options.control ?? false;
    this.starting = options.starting ?? false;
    this.painter = new Painter({
      onDrawn: (sequence) => this.drawn(sequence),
      onHole: () => this.repair(),
      onVideoFailed: () => {
        this.videoWorks = false;
        void this.begin();
      },
    });
    if (!canPlaySound()) this.state = { ...START, sound: "unavailable" };
  }

  readonly subscribe = this.listeners.subscribe;
  readonly getState = () => this.state;

  /** Opens the screen. Call the result to end it. */
  open(): () => void {
    if (this.starting) this.wait({ code: "starting", message: "" }, false);
    else this.connect();
    this.timer = setInterval(() => this.check(), PING_MS / 4);
    const onVisible = () => this.look();
    const onOnline = () => this.again();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      clearInterval(this.timer);
      this.releaseAll();
      this.leave();
      this.painter.reset();
      this.sound?.close();
      this.sound = null;
      this.set({
        ...START,
        sound: this.state.sound === "on" ? "off" : this.state.sound,
      });
    };
  }

  /** A picture that is scrolled away needs nothing new. */
  setVisible(visible: boolean) {
    this.visible = visible;
    this.look();
  }

  /** Tries at once instead of waiting, also after it gave up. */
  again() {
    const { phase } = this.state;
    if (phase !== "lost") return;
    clearTimeout(this.retry);
    this.set({ attempt: 0, retryAt: null });
    void this.reconnect();
  }

  /** The machine is up, so the screen is there now. */
  ready() {
    if (!this.starting) return;
    this.starting = false;
    const { phase, reason } = this.state;
    if (phase !== "lost" || reason?.code !== "starting") return;
    clearTimeout(this.retry);
    this.set({ retryAt: null });
    this.connect();
  }

  takeControl() {
    this.wantsControl = true;
    this.say({ type: "wantControl", take: true });
  }

  giveControl() {
    this.wantsControl = false;
    this.releaseAll();
    this.say({ type: "wantControl", take: false });
  }

  /** Gives control to somebody who asked for it, or says no. */
  answer(person: number, give: boolean) {
    this.say({ type: "answer", person, give });
  }

  /** Sends input of the person. Dropped unless this browser is in control. */
  input(frame: ViewerFrame) {
    if (!this.state.control) return;
    const crowded = (this.socket?.bufferedAmount ?? 0) > CROWDED;
    if (crowded && frame.type === "pointer" && frame.buttons === this.buttons) {
      return;
    }
    if (frame.type === "pointer") this.buttons = frame.buttons;
    this.say(frame);
  }
  private buttons = 0;

  /** Lets go of every key, button and finger. */
  releaseAll() {
    this.keyboard.forget();
    this.buttons = 0;
    this.input({ type: "release" });
    this.releases.emit();
  }

  /** False when the text is too long for the machine. */
  setClipboard(text: string): boolean {
    if (new Blob([text]).size > MAX_CLIPBOARD) return false;
    this.input({ type: "setClipboard", text });
    return true;
  }

  /** Has to be called from a click, or the browser stays silent. */
  setSound(on: boolean) {
    if (this.state.sound === "unavailable") return;
    this.sound?.close();
    this.sound = null;
    if (on) {
      const sound = (this.sound = new Sound(this.volume));
      sound.start().catch(() => {
        if (this.sound !== sound) return;
        sound.close();
        this.sound = null;
        this.set({ sound: "unavailable" });
      });
    }
    this.set({ sound: on ? "on" : "off" });
    void this.begin();
  }

  /** From 0 to 1. */
  setVolume(volume: number) {
    this.volume = volume;
    this.sound?.setVolume(volume);
  }

  /** What happened since the last call. */
  stats(): ScreenStats {
    const now = performance.now();
    const seconds = Math.max(0.001, (now - this.measured.at) / 1000);
    const { pictures } = this.painter;
    const stats: ScreenStats = {
      mode: this.state.mode,
      fps: (pictures - this.measured.pictures) / seconds,
      kbps: ((this.bytes - this.measured.bytes) * 8) / 1000 / seconds,
      delayMs: this.delayMs,
      drawMs: this.painter.drawMs,
      sound: this.sound?.report ?? null,
    };
    this.measured = { at: now, bytes: this.bytes, pictures };
    return stats;
  }

  private set(change: Partial<ScreenState>) {
    const next = { ...this.state, ...change };
    const same = (Object.keys(change) as (keyof ScreenState)[]).every(
      (key) => next[key] === this.state[key],
    );
    if (same) return;
    this.state = next;
    this.listeners.emit();
  }

  private connect() {
    const { machine, share } = this.options;
    const from = share === undefined ? "" : `shared/${share}/`;
    const path =
      this.options.path ?? `/ws/v1/${from}machines/${machine}/screen`;
    const url = new URL(path, location.href);
    url.protocol = url.protocol.replace("http", "ws");
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.heardAt = performance.now();
    this.pinged = null;
    this.paused = false;
    let ended: ScreenState["reason"] = null;
    this.set({ phase: "connecting", retryAt: null });
    socket.onopen = () => {
      this.heardAt = performance.now();
      this.set({ phase: "waiting" });
      this.look();
      if (!this.paused) void this.begin();
    };
    socket.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      this.heardAt = performance.now();
      this.bytes += data.byteLength;
      try {
        const frame = readFrame(new Uint8Array(data));
        if (frame?.type === "control" && frame.control.type === "ended") {
          ended = frame.control;
        } else if (frame) {
          this.take(frame);
        }
      } catch {
        ended = { code: "broken", message: "" };
        socket.close();
      }
    };
    socket.onclose = ({ code, reason }) => {
      if (this.socket !== socket) return;
      if (code === 1008)
        return this.end({ code: "no_access", message: reason });
      // What is not a machine does not come back once it ended.
      if (this.options.path && ended) return this.end(ended);
      this.lost(ended);
    };
  }

  /** Lets go of the socket. Nothing it still says is heard. */
  private leave() {
    clearTimeout(this.retry);
    const { socket } = this;
    this.socket = null;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
  }

  private take(frame: ScreenFrame) {
    switch (frame.type) {
      case "tiles":
        return this.painter.tiles(frame);
      case "video":
        return this.painter.videoPicture(frame);
      case "audio":
        return this.sound?.play(frame.time, frame.data);
      case "size":
        this.painter.size(frame);
        return this.set({ size: frame });
      case "cursor":
        if (frame.kind === "moved") return this.pointerMoves.emit(frame);
        return this.set({ pointer: frame });
      case "clipboard":
        this.set({ clipboard: frame.text });
        return this.copies.emit(frame.text);
      case "control":
        return this.control(frame.control);
    }
  }

  private control(said: ScreenControl) {
    switch (said.type) {
      case "mode":
        this.painter.mode(said.mode === "video" ? (said.codec ?? "") : null);
        return this.set({ mode: said.mode });
      case "pong":
        if (this.pinged?.id !== said.id) return;
        this.delayMs = performance.now() - this.pinged.at;
        this.pinged = null;
        return;
      case "access": {
        const { control, by = null, mayControl = false } = said;
        const { mustAsk = false } = said;
        const had = this.state.control;
        const taken = by !== null && (had || this.state.taken);
        if (had && !control) {
          this.wantsControl = false;
          this.keyboard.forget();
          this.releases.emit();
        }
        this.set({ control, by, mayControl, mustAsk, taken });
        if (this.wantsControl && !control && !by && mayControl) {
          this.takeControl();
        }
        return;
      }
      case "people":
        return this.set({ people: said.people });
    }
  }

  private say(frame: ViewerFrame) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(writeFrame(frame));
    }
  }

  private tell(control: ViewerControl) {
    this.say({ type: "viewer", control });
  }

  /** Asks for pictures, the first time or because something changed. */
  private async begin() {
    const { small } = this.options;
    const { socket } = this;
    const video = !small && this.videoWorks && (await canShowVideo());
    if (this.socket !== socket || this.paused) return;
    this.painter.reset();
    this.tell({
      type: "start",
      modes: video ? ["video", "tiles"] : ["tiles"],
      audio: this.sound !== null,
      maxFps: small?.fps ?? FULL_FPS,
      ...(small && { maxWidth: small.width }),
    });
  }

  private repair() {
    const now = performance.now();
    if (now - this.repairedAt < REPAIR_MS) return;
    this.repairedAt = now;
    this.tell({ type: "key_frame" });
  }

  private drawn(sequence: number) {
    this.tell({ type: "seen", sequence });
    if (this.state.phase === "waiting") {
      this.set({ phase: "live", attempt: 0, reason: null });
    }
  }

  /** Nobody sees a hidden tab, so nothing is sent to it unless it is heard. */
  private look() {
    const pause = !this.visible || (document.hidden && this.sound === null);
    if (document.hidden) this.releaseAll();
    if (pause === this.paused || this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.paused = pause;
    if (pause) return this.tell({ type: "pause" });
    // What is on the canvas is old until the first new picture.
    this.heardAt = performance.now();
    this.pinged = null;
    this.set({ phase: "waiting" });
    void this.begin();
  }

  /** Finds out if the other side is still there. */
  private check() {
    if (this.socket?.readyState !== WebSocket.OPEN || this.paused) return;
    const now = performance.now();
    const quiet = now - this.heardAt;
    const { phase } = this.state;
    if (this.pinged && quiet > DEAD_MS) return this.lost(null);
    if (phase === "live" && this.pinged && quiet > SILENT_MS) {
      this.set({ phase: "silent" });
    } else if (phase === "silent" && quiet < SILENT_MS) {
      this.set({ phase: "live" });
    }
    if (!this.pinged || now - this.pinged.at > DEAD_MS) {
      if (this.pinged || now - this.pingAt >= PING_MS) {
        this.pingAt = now;
        this.pinged = { id: ++this.pings, at: now };
        this.tell({ type: "ping", id: this.pings });
      }
    }
  }
  private pingAt = -Infinity;

  private lost(reason: ScreenState["reason"]) {
    this.leave();
    this.keyboard.forget();
    this.releases.emit();
    this.painter.reset();
    // It may have been in control. Whoever has it now is news.
    if (this.state.control) this.wantsControl = true;
    this.set({ control: false, by: null, taken: false, people: [] });
    this.wait(reason ?? { code: "connection_lost", message: "" });
  }

  private wait(reason: ScreenState["reason"], counts = true) {
    const attempt = this.state.attempt + (counts ? 1 : 0);
    if (attempt > MOST_ATTEMPTS) {
      return this.set({ phase: "lost", reason, retryAt: null });
    }
    const wait = Math.min(
      FIRST_RETRY_MS * 2 ** Math.max(0, attempt - 1),
      MOST_RETRY_MS,
    );
    this.set({ phase: "lost", reason, attempt, retryAt: Date.now() + wait });
    clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.reconnect(), wait);
  }

  private async findMachine(): Promise<MachineLook> {
    const { machine: id, share } = this.options;
    if (share === undefined) return get(`/machines/${id}`, Machine);
    const { test } = await get(`/shared/${share}`, Shared);
    const found = test?.machines.find((machine) => machine.id === id);
    if (found) return found;
    throw new RequestFailed("not_found", "", 404, null);
  }

  /** The socket can't say why it did not open, so the machine is asked. */
  private async reconnect() {
    this.set({ retryAt: null });
    // Nothing to ask about, the socket is all there is.
    if (this.options.path) return this.connect();
    let machine: MachineLook;
    try {
      machine = await this.findMachine();
    } catch (error) {
      if (this.state.phase !== "lost") return;
      const known = error instanceof RequestFailed;
      if (known && gone.has(error.code)) return this.end(error);
      return this.wait({
        code: known ? error.code : "server_unreachable",
        message: known ? error.message : "",
      });
    }
    // Closed or tried again in the meantime.
    if (this.state.phase !== "lost" || this.socket) return;
    const { state } = machine.state;
    if (state === "closing" || state === "closed") {
      return this.end({
        code: "closed",
        message: machine.failure?.message ?? "",
      });
    }
    if (machine.lost) return this.wait({ code: "host_lost", message: "" });
    // A machine that starts, or starts again after a wipe, takes its time.
    if (state === "queued" || state === "starting") {
      return this.wait({ code: "starting", message: "" }, false);
    }
    this.connect();
  }

  private end({ code, message }: { code: string; message: string }) {
    this.leave();
    this.keyboard.forget();
    this.releases.emit();
    this.painter.reset();
    this.set({
      phase: "closed",
      reason: { code, message },
      control: false,
      by: null,
      taken: false,
      people: [],
      retryAt: null,
    });
  }
}

/** Answers after which trying again makes no sense. */
const gone = new Set(["not_found", "unauthorized", "forbidden"]);
