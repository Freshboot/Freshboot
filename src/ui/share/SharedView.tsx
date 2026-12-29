import { useCallback, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/button";
import { ChoiceCard } from "@/components/choice-card";
import { Facts } from "@/components/facts";
import { Banner } from "@/components/frame-kit";
import { ErrorLine, FormRow } from "@/components/form-row";
import { PersonIcon, StopIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { ShortFormLayout } from "@/components/layouts/layouts";
import { Pane } from "@/components/pane";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/popover";
import { useConfirm } from "@/components/surface/surface-hooks";
import { SystemIcon } from "@/components/system-icon";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { formatDateTime } from "@/lib/format";
import { machineNames } from "@/machines/names";
import { Wall } from "@/machines/Wall";
import { FileUrl } from "@/results/file-url";
import { Page } from "@/shell/Page";
import { Shared } from "@/types/share";
import { SharedMachineCard, SharedMachineView } from "./SharedMachine";

/** The name others see next to this guest. */
function NameButton({
  shared,
  onChange,
}: {
  shared: Shared;
  onChange: (shared: Shared) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      const change = { name: name.trim() };
      onChange(await ask("PATCH", `/shared/${shared.id}/me`, change, Shared));
      setOpen(false);
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setName(shared.you.name);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-label={t("share.nameNow", { name: shared.you.name })}
        >
          <PersonIcon />
          <span className="max-w-form-label truncate">{shared.you.name}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t("share.name")}>
        <form className="flex flex-col gap-3" onSubmit={save}>
          <FormRow label={t("share.name")} hint={t("share.nameHint")}>
            <Input
              required
              autoFocus
              autoComplete="nickname"
              maxLength={40}
              value={name}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setName(event.target.value)}
            />
          </FormRow>
          {failed && <ErrorLine>{failed}</ErrorLine>}
          <Button type="submit" className="self-end" busy={busy}>
            {t("common.save")}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/** What a link opens for whoever clicks. */
function Offer({
  shared,
  offer,
  onChange,
}: {
  shared: Shared;
  offer: NonNullable<Shared["offer"]>;
  onChange: (shared: Shared) => void;
}) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState(() => offer.systems.map(({ id }) => id));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const open = async () => {
    setBusy(true);
    setFailed(null);
    try {
      onChange(
        await ask(
          "POST",
          `/shared/${shared.id}/machines`,
          { systems: chosen },
          Shared,
        ),
      );
    } catch (problem) {
      setFailed(errorText(t, problem));
      setBusy(false);
    }
  };
  return (
    <ShortFormLayout
      header={
        <div className="flex flex-col gap-1">
          <h2 className="text-title font-strong break-words">
            {[offer.app, offer.version].filter(Boolean).join(" ")}
          </h2>
          <p className="text-fg-dim">
            {t(shared.test ? "share.freshOver" : "share.freshHint")}
          </p>
        </div>
      }
    >
      <div className="flex flex-col gap-2">
        {offer.systems.map((system) => (
          <ChoiceCard
            key={system.id}
            icon={<SystemIcon system={system} />}
            title={system.name}
            checked={chosen.includes(system.id)}
            onChange={(on) =>
              setChosen(
                offer.systems
                  .map(({ id }) => id)
                  .filter((id) =>
                    id === system.id ? on : chosen.includes(id),
                  ),
              )
            }
          />
        ))}
      </div>
      <Facts
        facts={[
          {
            label: t("settings.network.mode"),
            value: t(`settings.network.${offer.network}`),
          },
          {
            label: t("share.limit.minutes"),
            value: String(offer.minutes),
          },
        ]}
      />
      {failed && <ErrorLine>{failed}</ErrorLine>}
      <Button
        variant="primary"
        busy={busy}
        disabled={!chosen.length}
        onClick={() => void open()}
      >
        {t("share.openMachines", { count: chosen.length })}
      </Button>
    </ShortFormLayout>
  );
}

/** What somebody with a link sees: the wall, a machine, or an offer. */
export function SharedView({
  shared,
  machine,
  online,
  onChange,
}: {
  shared: Shared;
  machine: string | null;
  online: boolean;
  onChange: (shared: Shared) => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [closing, setClosing] = useState(false);
  const { test, offer } = shared;
  const home = `/s/${shared.id}`;
  const urlOf = useCallback(
    (id: string) => `/api/v1/shared/${shared.id}/artifacts/${id}`,
    [shared.id],
  );

  const running = test !== null && test.endedAt === null;
  const asking = offer !== null && !running;
  const names = test ? machineNames(test.machines) : [];
  const only = test?.machines.length === 1 ? test.machines[0]! : null;
  const one = asking
    ? null
    : (test?.machines.find(({ id }) => id === machine) ?? only);
  const name = one ? names[test!.machines.indexOf(one)]! : "";

  const close = async () => {
    const yes = await confirm({
      title: t("share.closeTitle"),
      description: t("share.closeHint"),
      confirmLabel: t("common.close"),
    });
    if (!yes) return;
    setClosing(true);
    try {
      onChange(await ask("POST", `/shared/${shared.id}/close`, {}, Shared));
      navigate(home, { replace: true });
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setClosing(false);
  };

  const may =
    shared.kind === "live"
      ? t(shared.control ? "share.you.control" : "share.you.watch")
      : t(`share.you.${shared.kind}`);
  return (
    <FileUrl.Provider value={urlOf}>
      <Page
        crumbs={[
          {
            label: shared.name,
            icon: <BrandLogo />,
            path: one && !only ? home : undefined,
          },
          ...(one && !only
            ? [{ label: name, icon: <SystemIcon system={one.system} /> }]
            : []),
        ]}
        tools={
          <>
            {shared.you.guest && (
              <NameButton shared={shared} onChange={onChange} />
            )}
            {offer && running && (
              <Button busy={closing} onClick={() => void close()}>
                <StopIcon />
                {t("common.close")}
              </Button>
            )}
          </>
        }
      >
        <div role="alert" className="shrink-0 empty:hidden">
          {!online && <Banner>{t("frame.offline")}</Banner>}
        </div>
        <p
          data-slot="shared-by"
          className="shrink-0 px-3 py-2 text-fg-dim break-words"
        >
          {[
            t("share.by", { name: shared.by }),
            may,
            t("share.ends", { time: formatDateTime(shared.expiresAt) }),
          ].join(" | ")}
        </p>
        <Pane edge="top" className="flex min-h-0 flex-1 flex-col">
          {asking ? (
            <Offer shared={shared} offer={offer} onChange={onChange} />
          ) : one ? (
            <SharedMachineView
              key={one.id}
              shared={shared}
              machine={one}
              name={name}
              onClose={only ? undefined : () => navigate(home)}
            />
          ) : (
            <Wall machines={test?.machines ?? []}>
              {(each, place) => (
                <SharedMachineCard {...place} shared={shared} machine={each} />
              )}
            </Wall>
          )}
        </Pane>
      </Page>
    </FileUrl.Provider>
  );
}
