/**
 * The protocol between the server and a host, version 1. ARCHITECTURE.md
 * explains it. go/internal/protocol has the same shapes, and the files in
 * protocol/examples hold both together.
 */
import { z } from "zod";
import { Code, Count, ErrorBody, Id, Message, Time } from "./common.ts";
import { MachineState } from "./machines.ts";
import { Connection, NetworkConditions, NetworkPolicy } from "./network.ts";
import { DEVICE_BUTTONS } from "./screen-protocol.ts";
import {
  MachineSize,
  ProductKey,
  SourceKind,
  System,
  SystemId,
  SystemLog,
} from "./systems.ts";

export const PROTOCOL_VERSION = 1;
/** The oldest version of a host that this server still works with. */
export const OLDEST_PROTOCOL = 1;

/** What a host can have. Each family has a handful of them. */
export const MAX_SYSTEMS = 200;

/** Largest message on the control socket, in bytes. */
export const MAX_CONTROL_MESSAGE = 4 * 1024 * 1024;
/** Largest picture of machine.look, in base64. It has to fit a message. */
export const MAX_LOOK_BASE64 = 3 * 1024 * 1024;
/** How many parts of a screen machine.elements tells about at most. */
export const MAX_ELEMENTS = 500;
/** What the parts of a screen are. Anything else is "other". */
export const ELEMENT_ROLES = [
  "window",
  "button",
  "link",
  "field",
  "text",
  "checkbox",
  "radio",
  "switch",
  "list",
  "item",
  "menu",
  "menuitem",
  "tab",
  "combobox",
  "slider",
  "image",
  "other",
] as const;

const Percent = z.number().min(0).max(100);
const Path = z.string().min(1).max(4096);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Seconds = z.int().min(1).max(31_536_000);

/** A name of one file, not a path. */
export const FileName = z
  .string()
  .min(1)
  .max(255)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^/\\\u0000-\u001f]+$/);

/** A file the host gets from the server with a plain GET. */
export const FileRef = z.object({
  name: FileName,
  size: Count,
  sha256: Sha256,
  /** Path on the server with a token that only fits this file. */
  path: z.string().max(500).startsWith("/host/v1/files/"),
});

const Folder = z.enum(["desktop", "downloads"]);

/**
 * What to do with a file:
 *
 * - quiet: install it without asking anything
 * - manual: put it on the desktop and open it there, a person goes on
 * - copy: only put it on the desktop
 */
export const InstallMode = z.enum(["quiet", "manual", "copy"]);
export type InstallMode = z.infer<typeof InstallMode>;

export const InstalledApp = z.object({
  id: z.string().max(1024),
  name: z.string().max(500),
});
export type InstalledApp = z.infer<typeof InstalledApp>;

/** What apps on a phone have to get along with. Nobody knows what is missing. */
export const PhoneSettings = z.object({
  dark: z.boolean().optional(),
  /** How large text is, 1 is normal. */
  fontScale: z.number().min(0.5).max(2).optional(),
  /** A language and a country, like de-DE. */
  locale: z
    .string()
    .max(35)
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
    .optional(),
  /** In degrees. */
  location: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
    })
    .optional(),
});
export type PhoneSettings = z.infer<typeof PhoneSettings>;

/**
 * When a host makes something without being asked. Screenshots have the first
 * five, lists of changes the last two.
 */
export const Moment = z.enum([
  "opened",
  "no_window",
  "unverified",
  "failed",
  "closing",
  "installed",
  "uninstalled",
]);

/** Something a machine left behind that the server should fetch and keep. */
export const Artifact = z.object({
  id: Id,
  machine: Id,
  run: z.int().min(1),
  kind: z.enum(["screenshot", "recording", "log", "changes"]),
  name: FileName,
  type: z.string().max(100),
  size: Count,
  sha256: Sha256,
  at: Time,
  /** Why it was made, missing when a person asked for it. */
  moment: Moment.optional(),
  /** A recording that lacks its end, after a crash, a limit or a problem. */
  incomplete: z.boolean().optional(),
});
export type Artifact = z.infer<typeof Artifact>;

/**
 * A recording that is still being written. What is there of it can be read with
 * an artifact stream, from where the last one ended.
 */
export const GrowingRecording = z.object({
  artifact: Id,
  machine: Id,
  run: z.int().min(1),
  at: Time,
});
export type GrowingRecording = z.infer<typeof GrowingRecording>;

/** One line of a log artifact. Those are files with one JSON object per line. */
export const LogEntry = z.object({
  at: Time.optional(),
  level: z.enum(["debug", "info", "warning", "error"]),
  /** Where it is from, like "installer" or "journal". */
  source: z.string().max(100),
  text: z.string().max(65_536),
});

const Limits = z.object({
  /** From the first ready. Missing means no limit. */
  lifetimeSeconds: Seconds.optional(),
  /** Without input from a person or a command. Missing means no limit. */
  idleSeconds: Seconds.optional(),
});

export const InputEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("key"),
    /** A KeyboardEvent.code name, see keys.ts. */
    key: z.string().max(32),
    action: z.enum(["press", "down", "up"]),
  }),
  z.object({ type: z.literal("text"), text: z.string().max(10_000) }),
  z.object({
    type: z.literal("click"),
    x: Count,
    y: Count,
    button: z.enum(["left", "middle", "right"]),
    count: z.int().min(1).max(3),
    /** How long the button stays down, for a long press. */
    holdMs: z.int().min(0).max(10_000).optional(),
  }),
  z.object({ type: z.literal("move"), x: Count, y: Count }),
  /** Press at a point, move to the other one, let go. */
  z.object({
    type: z.literal("drag"),
    x: Count,
    y: Count,
    toX: Count,
    toY: Count,
    button: z.enum(["left", "middle", "right"]),
  }),
  /** A button of a phone or tablet. */
  z.object({ type: z.literal("button"), name: z.enum(DEVICE_BUTTONS) }),
  z.object({
    type: z.literal("scroll"),
    x: Count,
    y: Count,
    /** Notches of a wheel, down is positive. */
    dx: z.int().min(-100).max(100),
    dy: z.int().min(-100).max(100),
  }),
]);
export type InputEvent = z.infer<typeof InputEvent>;

const MachineOnly = z.object({ machine: Id });

/** A window on the screen, as the system in the machine tells it. */
export const ScreenWindow = z.object({
  title: z.string().max(1024),
  program: z.string().max(1024).optional(),
  width: Count,
  height: Count,
});
export type ScreenWindow = z.infer<typeof ScreenWindow>;

/** A part of the screen that can be seen, like a button or a line of text. */
export const ScreenElement = z.object({
  role: z.enum(ELEMENT_ROLES),
  name: z.string().max(200),
  /** What is in a field, or the state of a box. */
  value: z.string().max(200).optional(),
  x: Count,
  y: Count,
  width: Count,
  height: Count,
  disabled: z.boolean().optional(),
  focused: z.boolean().optional(),
});
export type ScreenElement = z.infer<typeof ScreenElement>;
const Nothing = z.object({});

/** What the control stream of a host can carry over a stream socket. */
export const StreamTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("screen"), machine: Id }),
  z.object({
    kind: z.literal("terminal"),
    machine: Id,
    as: z.enum(["user", "admin"]),
    cols: z.int().min(1).max(1000),
    rows: z.int().min(1).max(1000),
  }),
  /** Reads a file out of a machine. */
  z.object({ kind: z.literal("file"), machine: Id, path: Path }),
  /** Reads an artifact, from an offset after a break. */
  z.object({ kind: z.literal("artifact"), artifact: Id, offset: Count }),
  /**
   * The screen of a system that is being built, to watch only. It ends with the
   * step, and some steps have none.
   */
  z.object({ kind: z.literal("build"), system: SystemId }),
]);
export type StreamTarget = z.infer<typeof StreamTarget>;

/** Requests the server sends to a host. */
export const hostMethods = {
  "systems.list": {
    params: Nothing,
    result: z.object({ systems: z.array(System).max(MAX_SYSTEMS) }),
  },
  /** Answers once the build has started. systems.changed tells the rest. */
  "systems.build": {
    params: z.object({
      system: SystemId,
      /** Licenses a person accepted, with who and when. */
      accepted: z
        .array(z.object({ license: Id, by: z.string().max(200), at: Time }))
        .max(10),
      /**
       * Only updates the packages of the system that is there. Without it
       * everything starts with a new download.
       */
      refresh: z.boolean().optional(),
      /**
       * Only for Windows. Without it the host asks the publisher, and takes the
       * evaluation when it is refused.
       */
      source: z
        .object({
          kind: SourceKind.optional(),
          /** A file in the folder "iso" of the data folder. */
          name: FileName.optional(),
          file: FileRef.optional(),
          key: ProductKey.optional(),
        })
        .optional(),
    }),
    result: Nothing,
  },
  "systems.cancel": {
    params: z.object({ system: SystemId }),
    result: Nothing,
  },
  "systems.delete": {
    params: z.object({ system: SystemId }),
    result: Nothing,
  },
  /** Images in the folder "iso" of the data folder, to build Windows from. */
  "systems.files": {
    params: Nothing,
    result: z.object({
      files: z.array(z.object({ name: FileName, size: Count })).max(200),
    }),
  },
  /** A part of what the last build wrote, for when it went wrong. */
  "systems.log": {
    params: z.object({ system: SystemId, from: Count }),
    result: SystemLog,
  },
  /** Answers once the machine is taken on. machine.state tells the rest. */
  "machine.open": {
    params: z.object({
      /** Made by the server. */
      machine: Id,
      system: SystemId,
      size: MachineSize,
      display: z.object({
        width: z.int().min(200).max(7680),
        height: z.int().min(200).max(7680),
      }),
      network: NetworkPolicy,
      limits: Limits,
      record: z.boolean(),
      timeZone: z.string().max(64),
      locale: z.string().max(35),
      /** Copied while the machine starts, for the install right after it. */
      file: z.object({ file: FileRef, folder: Folder }).optional(),
    }),
    result: Nothing,
  },
  /**
   * Every machine this host still has, for the server to compare with. One that
   * closed while there was no connection is listed for an hour, as "closed".
   */
  "machine.list": {
    params: Nothing,
    result: z.object({
      machines: z
        .array(
          z.object({
            system: SystemId,
            /** All states of the current run, oldest first. The last is now. */
            states: z.array(MachineState).min(1).max(1000),
          }),
        )
        .max(1000),
    }),
  },
  /** Close plus open with the same id and settings. The run goes up by one. */
  "machine.wipe": {
    params: MachineOnly,
    result: z.object({ run: z.int().min(1) }),
  },
  /** Answers once closing has started. */
  "machine.close": { params: MachineOnly, result: Nothing },
  /** Sets new limits. They count from now. */
  "machine.limits": {
    params: z.object({ machine: Id, limits: Limits }),
    result: Nothing,
  },
  /** Copies a file in. Answers when it is there and its hash was checked. */
  "machine.put_file": {
    params: z.object({
      machine: Id,
      file: FileRef,
      folder: Folder,
    }),
    result: z.object({ path: Path }),
  },
  "machine.list_files": {
    params: z.object({ machine: Id, path: Path }),
    result: z.object({
      files: z
        .array(
          z.object({
            name: z.string().max(1024),
            folder: z.boolean(),
            size: Count,
            changedAt: Time.optional(),
          }),
        )
        .max(5000),
      /** More were there than fit. */
      more: z.boolean(),
    }),
  },
  /**
   * Copies and installs a file. Answers when the installer ended. A failed
   * install is an error with the same code as the failed state.
   */
  "machine.install": {
    params: z.object({
      machine: Id,
      file: FileRef,
      /** A PackageKind and an InstallerKind, when the server found them out. */
      kind: z.string().max(32).optional(),
      installer: z.string().max(32).optional(),
      /** The name of the app, to find it among what was installed. */
      app: z.string().max(200).optional(),
      mode: InstallMode,
      arguments: z.array(z.string().max(4096)).max(100),
      timeoutSeconds: Seconds,
    }),
    result: z.object({
      exitCode: z.int().optional(),
      /** What can be opened now, best match first. */
      apps: z.array(InstalledApp).max(100),
      /** Something to know, like that a restart is needed. */
      message: Message.optional(),
    }),
  },
  /** What can be opened and was not there when the machine was new. */
  "machine.apps": {
    params: z.object({ machine: Id }),
    result: z.object({ apps: z.array(InstalledApp).max(100) }),
  },
  /** Removes an app. Only answers without an error when it is gone. */
  "machine.uninstall": {
    params: z.object({
      machine: Id,
      app: z.string().min(1).max(1024),
      timeoutSeconds: Seconds,
    }),
    result: z.object({
      exitCode: z.int().optional(),
      message: Message.optional(),
    }),
  },
  /**
   * Opens an app or a web address. Answers with what was seen after it. The
   * host keeps watching after that: a crash later on is another state.
   */
  "machine.launch": {
    params: z.object({
      machine: Id,
      target: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("app"), id: z.string().max(1024) }),
        z.object({ kind: z.literal("path"), path: Path }),
        z.object({ kind: z.literal("url"), url: z.url().max(4096) }),
      ]),
      arguments: z.array(z.string().max(4096)).max(100),
      /** How long to look for a window. */
      timeoutSeconds: Seconds,
    }),
    result: z.object({
      outcome: z.enum(["opened", "no_window", "unverified"]),
    }),
  },
  "machine.exec": {
    params: z.object({
      machine: Id,
      command: z.string().min(1).max(32_768),
      as: z.enum(["user", "admin"]),
      timeoutSeconds: Seconds,
    }),
    result: z.object({
      exitCode: z.int(),
      /** At most 256 KB each. */
      stdout: z.string().max(262_144),
      stderr: z.string().max(262_144),
      truncated: z.boolean(),
    }),
  },
  "machine.input": {
    params: z.object({
      machine: Id,
      events: z.array(InputEvent).min(1).max(1000),
    }),
    result: Nothing,
  },
  /** Sets the clipboard when there is a text. Answers with what is in it. */
  "machine.clipboard": {
    params: z.object({
      machine: Id,
      text: z.string().max(262_144).optional(),
    }),
    result: z.object({ text: z.string().max(262_144) }),
  },
  /**
   * Changes the settings of a phone that are there, and answers with all of
   * them. Only phones and tablets have it.
   */
  "machine.phone": {
    params: z.object({ machine: Id, settings: PhoneSettings }),
    result: PhoneSettings,
  },
  "machine.screenshot": {
    params: MachineOnly,
    result: z.object({ artifact: Artifact }),
  },
  /**
   * The screen as a small picture, to look at. Nothing is kept. maxEdge is the
   * longest side the picture may have.
   */
  "machine.look": {
    params: z.object({ machine: Id, maxEdge: z.int().min(200).max(4096) }),
    result: z.object({
      /** The picture in base64. */
      image: z.string().max(MAX_LOOK_BASE64),
      type: z.enum(["image/png", "image/jpeg"]),
      imageWidth: Count,
      imageHeight: Count,
      /** The size of the screen itself. */
      width: Count,
      height: Count,
    }),
  },
  /**
   * Waits until the screen stops changing, or until a window with the title is
   * there. Without a title any window that was not there before counts.
   */
  "machine.wait": {
    params: z.object({
      machine: Id,
      until: z.enum(["still", "window"]),
      title: z.string().min(1).max(200).optional(),
      timeoutSeconds: z.int().min(1).max(120),
    }),
    result: z.object({
      happened: z.boolean(),
      window: ScreenWindow.optional(),
    }),
  },
  "machine.windows": {
    params: MachineOnly,
    result: z.object({ windows: z.array(ScreenWindow).max(200) }),
  },
  /** What is on the screen as text, with where it is in pixels of the screen. */
  "machine.elements": {
    params: MachineOnly,
    result: z.object({
      /** The screen that the positions are on. */
      width: z.int().nonnegative(),
      height: z.int().nonnegative(),
      elements: z.array(ScreenElement).max(MAX_ELEMENTS),
      /** More were there than fit. */
      more: z.boolean(),
    }),
  },
  "machine.logs": {
    params: z.object({ machine: Id, since: Time.optional() }),
    result: z.object({ artifact: Artifact }),
  },
  /** Turns recording on or off. The file comes as an artifact when it ends. */
  "machine.record": {
    params: z.object({ machine: Id, on: z.boolean() }),
    result: Nothing,
  },
  "machine.network": {
    params: z.object({
      machine: Id,
      /** Missing keeps the policy as it is. */
      policy: NetworkPolicy.optional(),
      conditions: NetworkConditions.optional(),
    }),
    result: Nothing,
  },
  /** Compares the machine with the clean list of its system. */
  "machine.changes": {
    params: MachineOnly,
    result: z.object({
      artifact: Artifact,
      added: Count,
      changed: Count,
      removed: Count,
    }),
  },
  /** Asks the host to dial /host/v1/stream/<token> for this target. */
  "stream.open": {
    params: z.object({
      token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      target: StreamTarget,
    }),
    result: Nothing,
  },
  /** Artifacts the server has not fetched and deleted yet. */
  "artifact.list": {
    params: Nothing,
    result: z.object({
      artifacts: z.array(Artifact).max(10_000),
      recording: z.array(GrowingRecording).max(10_000).optional(),
    }),
  },
  /** The server has it, the host can drop its copy. */
  "artifact.delete": {
    params: z.object({ artifact: Id }),
    result: Nothing,
  },
} as const;

const CheckResult = z.object({
  id: Id,
  /** "unknown" when it could not be checked. */
  status: z.enum(["ok", "warning", "error", "unknown"]),
  message: Message,
});

const HostFacts = {
  /** Of freshboot-host. */
  version: z.string().max(50),
  hostname: z.string().max(253),
  arch: z.enum(["amd64", "arm64"]),
  cpu: z.object({ model: z.string().max(200), cores: z.int().min(1) }),
  memoryMb: Count,
  diskMb: Count,
  diskFreeMb: Count,
  kvm: z.object({ ok: z.boolean(), message: Message }),
  /** Extra things this host can do. Unknown names are ignored. */
  capabilities: z.array(Id).max(100),
  checks: z.array(CheckResult).max(50),
  /** True for freshboot-host --fake. */
  fake: z.boolean(),
};

/** Requests a host sends to the server. */
export const serverMethods = {
  /**
   * Always the first message. Nothing else is answered before it. It only ever
   * gets new optional fields, so versions that don't fit can still say so.
   */
  hello: {
    params: z.object({
      /** The newest protocol version the host speaks. */
      protocol: z.int().min(1),
      /** The oldest one it still works with. */
      oldest: z.int().min(1).default(1),
      ...HostFacts,
      /** The host's clock, so the server can correct times. */
      time: Time,
      /** Ids of server requests from an earlier connection still to answer. */
      unfinished: z.array(Id).max(10_000),
    }),
    result: z.object({
      /** The version both sides use from here on. */
      protocol: z.int().min(1),
      version: z.string().max(50),
      host: z.object({ id: Id, name: z.string().max(100) }),
    }),
  },
} as const;

/** News a host sends without being asked. Nobody answers an event. */
export const hostEvents = {
  /** One system as it is now, also for each bit of build progress. */
  "systems.changed": z.object({ system: System }),
  "machine.state": MachineState,
  /** How far copying or installing is. At most 4 a second for a machine. */
  "machine.progress": z.object({
    machine: Id,
    run: z.int().min(1),
    step: z.enum(["copying", "installing"]),
    percent: Percent.optional(),
    message: Message.optional(),
  }),
  /** New and changed connections since the last one of these. */
  "machine.connections": z.object({
    machine: Id,
    run: z.int().min(1),
    connections: z.array(Connection).min(1).max(500),
  }),
  /** The host will close the machine at this time if nothing changes. */
  "machine.closing_soon": z.object({
    machine: Id,
    run: z.int().min(1),
    reason: z.enum(["idle", "lifetime"]),
    closesAt: Time,
  }),
  "artifact.ready": z.object({ artifact: Artifact }),
  /** A recording began. It ends with artifact.ready or artifact.dropped. */
  "recording.started": GrowingRecording,
  /** Nothing came of it, like a recording of a screen that never showed. */
  "artifact.dropped": z.object({ artifact: Id }),
  /** Every 10 seconds. */
  "host.health": z.object({
    /** What new machines may use, without what running ones may still take. */
    memoryFreeMb: Count,
    diskFreeMb: Count,
    /** Of all cores together. */
    cpuPercent: Percent,
    machines: Count,
    /** There when something runs low, so new machines have to wait. */
    problem: Message.optional(),
  }),
} as const;

/** What travels on the control socket, one JSON object per text message. */
export const Envelope = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("request"),
    /** Unique per sender, also across connections. */
    id: Id,
    method: Code.or(z.string().regex(/^[a-z_]{1,32}\.[a-z_]{1,32}$/)),
    params: z.unknown(),
  }),
  z.object({
    type: z.literal("response"),
    id: Id,
    result: z.unknown().optional(),
    error: ErrorBody.optional(),
  }),
  z.object({
    type: z.literal("event"),
    event: z.string().regex(/^[a-z_]{1,32}\.[a-z_]{1,32}$/),
    data: z.unknown(),
  }),
]);
export type Envelope = z.infer<typeof Envelope>;

export type HostMethod = keyof typeof hostMethods;
export type HostParams<M extends HostMethod> = z.input<
  (typeof hostMethods)[M]["params"]
>;
export type HostResult<M extends HostMethod> = z.output<
  (typeof hostMethods)[M]["result"]
>;
export type HostEvent = keyof typeof hostEvents;
export type HostEventData<E extends HostEvent> = z.output<
  (typeof hostEvents)[E]
>;
export type Hello = z.output<typeof serverMethods.hello.params>;
export type HelloResult = z.input<typeof serverMethods.hello.result>;
