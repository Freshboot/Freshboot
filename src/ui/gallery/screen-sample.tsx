import { useState } from "react";
import { z } from "zod";
import { Button } from "@/components/button";
import { DeviceFrame } from "@/components/device-frame";
import { MachineScreen } from "@/machine-screen/MachineScreen";
import { MachineThumbnail } from "@/machine-screen/MachineThumbnail";
import { Section } from "./component-sections";

const SYSTEMS = ["windows-11", "debian-13", "android-17-phone"];
const Opened = z.object({ machines: z.array(z.object({ id: z.string() })) });

const params = () => new URLSearchParams(location.search);

/** Machines need a server, so the long page only shows the way there. */
export function ScreenSection() {
  return (
    <Section id="screen" title="Machine screen">
      <Button asChild className="w-fit">
        <a href="?gallery&only=screen">Open a machine of the fake host</a>
      </Button>
      <div className="flex h-dialog">
        <DeviceFrame width={9} height={20}>
          {null}
        </DeviceFrame>
      </div>
    </Section>
  );
}

/**
 * One machine that fills the window, `?gallery&only=screen`. `machine` and
 * `form` in the address pick one, or a button opens a new one. With `small`
 * it is drawn like on the wall.
 */
export function ScreenPage() {
  const [machine, setMachine] = useState(() => params().get("machine"));
  const [form, setForm] = useState(() => params().get("form") ?? "desktop");
  const [files, setFiles] = useState<string[]>([]);
  if (!machine) {
    const open = async (system: string) => {
      const response = await fetch("/api/v1/tests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Sample", systems: [{ system }] }),
      });
      const { machines } = Opened.parse(await response.json());
      setForm(system.startsWith("android") ? "phone" : "desktop");
      setMachine(machines[0]?.id ?? null);
    };
    return (
      <div className="flex gap-2 p-3">
        {SYSTEMS.map((system) => (
          <Button key={system} onClick={() => void open(system)}>
            {system}
          </Button>
        ))}
      </div>
    );
  }
  if (params().has("small")) {
    return <MachineThumbnail key={machine} machine={machine} name="Sample" />;
  }
  return (
    <>
      <MachineScreen
        key={machine}
        machine={{
          id: machine,
          system: { form: form === "phone" ? "phone" : "desktop" },
        }}
        name="Sample"
        control={!params().has("watch")}
        onFiles={(all) => setFiles(all.map(({ name }) => name))}
      />
      {files.length > 0 && <p data-files="">{files.join()}</p>}
    </>
  );
}
