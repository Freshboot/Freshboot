import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button, ButtonGroup } from "@/components/button";
import { Checkbox } from "@/components/checkbox";
import { CopyLine } from "@/components/copy-line";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/dialog";
import { ErrorLine, FormRow, SectionHeading } from "@/components/form-row";
import { ShareAndroidIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { PasswordInput } from "@/components/password-input";
import { QrCode } from "@/components/qr-code";
import { AdvancedBlock } from "@/components/section-card";
import { Select } from "@/components/select";
import { SurfaceScope } from "@/components/surface/surface-scope";
import { Switch } from "@/components/switch";
import { live } from "@/data/live";
import { useLoad } from "@/data/use-load";
import { useIsMobile } from "@/hooks/use-mobile";
import { ask } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { errorText } from "@/lib/errors";
import { isOpen } from "@/lib/machines";
import { pageOf } from "@/types/api";
import type { Build } from "@/types/apps";
import {
  CreatedShare,
  Share,
  ShareRules,
  shareParts,
  type NewShare,
  type SharePart,
} from "@/types/share";
import type { Machine, Test } from "@/types/tests";
import { ShareLinks } from "./links";

/** A test with all its machines, one of them, or a build to open fresh. */
export type ShareTarget =
  { test: Test; machine?: Machine; canChange: boolean } | { build: Build };

const LASTS = [1, 24, 168, 720, 8760] as const;
/** Logs can hold private data, so nobody shares them by accident. */
const USUAL: SharePart[] = ["screenshots", "video", "changes"];

/** One thing that can be on or off, with its name beside the box. */
function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="flex min-h-control items-center gap-2 pointer-coarse:min-h-touch">
      <Checkbox checked={checked} onCheckedChange={(on) => onChange(!!on)} />
      <span className="min-w-0">{label}</span>
    </label>
  );
}

const toggled = <T,>(all: readonly T[], chosen: T[], one: T, on: boolean) =>
  all.filter((each) => (each === one ? on : chosen.includes(each)));

function PartsRow({
  shows,
  onChange,
}: {
  shows: SharePart[];
  onChange: (shows: SharePart[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <FormRow
      label={t("share.shows")}
      hint={shows.includes("logs") ? t("share.logsHint") : undefined}
    >
      <div role="group" aria-label={t("share.shows")}>
        {shareParts.map((part) => (
          <Check
            key={part}
            label={t(`share.part.${part}`)}
            checked={shows.includes(part)}
            onChange={(on) => onChange(toggled(shareParts, shows, part, on))}
          />
        ))}
      </div>
    </FormRow>
  );
}

/** The systems a build can open on. */
function useSystemsOf(target: ShareTarget) {
  const systems = live.use((state) => state.systems) ?? [];
  if (!("build" in target)) return [];
  const { build } = target;
  return systems.filter(
    ({ id }) =>
      build.url !== null ||
      build.picks.some((pick) => pick.system === id && pick.file),
  );
}

function ShareForm({
  target,
  rules,
  onMade,
}: {
  target: ShareTarget;
  rules: ShareRules;
  onMade: (link: string, copied: boolean) => void;
}) {
  const { t } = useTranslation();
  const systems = useSystemsOf(target);
  const running =
    "test" in target &&
    (target.machine
      ? isOpen(target.machine)
      : target.test.machines.some(isOpen));
  const [kind, setKind] = useState<"live" | "result">(
    running ? "live" : "result",
  );
  const [control, setControl] = useState(false);
  const [after, setAfter] = useState(false);
  const [shows, setShows] = useState(USUAL);
  const [chosen, setChosen] = useState(() =>
    systems
      .filter(({ available }) => available)
      .slice(0, 1)
      .map(({ id }) => id),
  );
  const [anyone, setAnyone] = useState(false);
  const [network, setNetwork] = useState<"internet" | "off">("internet");
  const [numbers, setNumbers] = useState({
    minutes: "60",
    atOnce: "5",
    starts: "50",
    startsPerAddress: "10",
  });
  const [hours, setHours] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const fresh = "build" in target;
  const lasts = LASTS.filter((one) => one <= rules.maxDays * 24);
  const usual = !fresh && kind === "live" ? 24 : 168;
  const lasting = hours ?? String(lasts.findLast((one) => one <= usual) ?? 1);

  const terms = (): NewShare => {
    const more = {
      hours: Number(lasting),
      ...(password && { password }),
    };
    if (fresh) {
      return {
        kind: "fresh",
        build: target.build.id,
        systems: chosen,
        network,
        minutes: Number(numbers.minutes),
        atOnce: Number(numbers.atOnce),
        starts: Number(numbers.starts),
        startsPerAddress: Number(numbers.startsPerAddress),
        anyone,
        ...more,
      };
    }
    const what = {
      test: target.test.id,
      ...(target.machine && { machine: target.machine.id }),
      ...more,
    };
    return kind === "live"
      ? { kind, control, after: after ? shows : null, ...what }
      : { kind, shows, ...what };
  };

  const make = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      const { link } = await ask("POST", "/shares", terms(), CreatedShare);
      // Without a public address in the settings the answer is only a path.
      const whole = new URL(link, location.origin).href;
      onMade(whole, await copyToClipboard(whole));
    } catch (problem) {
      setFailed(errorText(t, problem));
      setBusy(false);
    }
  };

  const number = (name: keyof typeof numbers, max: number) => (
    <FormRow
      label={t(`share.limit.${name}`)}
      hint={name === "atOnce" ? t("share.limit.atOnceHint") : undefined}
    >
      <Input
        type="number"
        required
        min={1}
        max={max}
        value={numbers[name]}
        onChange={(event) =>
          setNumbers({ ...numbers, [name]: event.target.value })
        }
      />
    </FormRow>
  );

  return (
    <form className="flex flex-col gap-3" onSubmit={make}>
      {running && (
        <FormRow label={t("share.what")}>
          <ButtonGroup
            value={kind}
            onChange={setKind}
            items={[
              { value: "live", label: t("share.kind.live") },
              { value: "result", label: t("share.kind.result") },
            ]}
          />
        </FormRow>
      )}
      {!fresh && kind === "live" && (
        <>
          {target.canChange && (
            <FormRow
              label={t("share.may")}
              hint={control ? t("share.controlHint") : undefined}
            >
              <Select
                value={control ? "control" : "watch"}
                onValueChange={(value) => setControl(value === "control")}
                options={[
                  { value: "watch", label: t("share.allows.watch") },
                  { value: "control", label: t("share.allows.control") },
                ]}
              />
            </FormRow>
          )}
          <FormRow label={t("share.after")} hint={t("share.afterHint")}>
            <Switch checked={after} onCheckedChange={setAfter} />
          </FormRow>
        </>
      )}
      {!fresh && (kind === "result" || after) && (
        <PartsRow shows={shows} onChange={setShows} />
      )}
      {fresh && (
        <>
          <FormRow
            label={t("nav.systems")}
            error={systems.length ? undefined : t("newTest.noSystems")}
          >
            <div role="group" aria-label={t("nav.systems")}>
              {systems.map(({ id, name }) => (
                <Check
                  key={id}
                  label={name}
                  checked={chosen.includes(id)}
                  onChange={(on) =>
                    setChosen(
                      toggled(
                        systems.map((one) => one.id),
                        chosen,
                        id,
                        on,
                      ),
                    )
                  }
                />
              ))}
            </div>
          </FormRow>
          {rules.freshForAnyone && (
            <FormRow label={t("share.anyone")} hint={t("share.anyoneHint")}>
              <Switch checked={anyone} onCheckedChange={setAnyone} />
            </FormRow>
          )}
        </>
      )}
      <FormRow label={t("share.lasts")}>
        <Select
          value={lasting}
          onValueChange={setHours}
          options={lasts.map((one) => ({
            value: String(one),
            label: t(`share.for.${one}`),
          }))}
        />
      </FormRow>
      <AdvancedBlock>
        <FormRow label={t("auth.password")} hint={t("share.passwordHint")}>
          <PasswordInput
            autoComplete="new-password"
            minLength={8}
            maxLength={200}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </FormRow>
        {fresh && (
          <>
            <FormRow label={t("settings.network.mode")}>
              <Select
                value={network}
                onValueChange={(value) => setNetwork(value as typeof network)}
                options={[
                  { value: "internet", label: t("settings.network.internet") },
                  { value: "off", label: t("settings.network.off") },
                ]}
              />
            </FormRow>
            {number("minutes", 43_200)}
            {number("atOnce", 100)}
            {number("starts", 10_000)}
            {number("startsPerAddress", 10_000)}
          </>
        )}
      </AdvancedBlock>
      <p className="text-small text-fg-dim">
        {t(
          (fresh ? anyone : rules.guests)
            ? "share.forAnyone"
            : "share.forAccounts",
        )}
      </p>
      {failed && <ErrorLine>{failed}</ErrorLine>}
      <DialogFooter>
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={fresh && !chosen.length}
        >
          <ShareAndroidIcon />
          {t("share.copyLink")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function ShareDialog({ target }: { target: ShareTarget }) {
  const { t } = useTranslation();
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const rules = useLoad("/share-rules", ShareRules, ["settings.changed"]);
  const of =
    "build" in target ? `build=${target.build.id}` : `test=${target.test.id}`;
  const links = useLoad(`/shares?limit=200&${of}`, pageOf(Share));
  const machine = "test" in target ? target.machine?.id : undefined;
  // The dialog of one machine leaves out links to others.
  const made = links.data?.items.filter(
    ({ terms }) =>
      machine === undefined ||
      terms.kind === "fresh" ||
      (terms.machine ?? machine) === machine,
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {t(
            link
              ? "share.made"
              : "build" in target
                ? "share.titleBuild"
                : target.machine
                  ? "share.titleMachine"
                  : "share.titleTest",
          )}
        </DialogTitle>
        <DialogDescription role="status">
          {link
            ? t(copied ? "share.copiedHint" : "share.madeHint")
            : "build" in target
              ? t("share.hintBuild")
              : t("share.hint")}
        </DialogDescription>
      </DialogHeader>
      {link ? (
        <>
          <CopyLine value={link} wrap />
          <QrCode
            value={link}
            label={t("share.qr")}
            className="w-form-label self-center"
          />
        </>
      ) : rules.data ? (
        <ShareForm
          target={target}
          rules={rules.data}
          onMade={(made, done) => {
            setLink(made);
            links.reload();
            setCopied(done);
          }}
        />
      ) : rules.error ? (
        <ErrorLine>{rules.error}</ErrorLine>
      ) : (
        <p role="status">{t("common.loading")}</p>
      )}
      {!!made?.length && (
        <div className="flex flex-col gap-2">
          <SectionHeading title={t("share.links")} />
          <ShareLinks
            label={t("share.links")}
            links={made}
            onChange={links.reload}
          />
        </div>
      )}
    </>
  );
}

/** Makes a link for others. Two clicks for the usual one. */
export function ShareButton(target: ShareTarget) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant={"build" in target ? "ghost" : undefined}
          size={isMobile ? "icon" : "normal"}
          aria-label={t("share.share")}
        >
          <ShareAndroidIcon />
          {!isMobile && t("share.share")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        {/* Its questions show on the dialog, not on the page behind it. */}
        <SurfaceScope className="-m-4 flex-none gap-4 p-4">
          <ShareDialog target={target} />
        </SurfaceScope>
      </DialogContent>
    </Dialog>
  );
}
