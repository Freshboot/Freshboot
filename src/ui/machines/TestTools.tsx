import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/dropdown-menu";
import { ErrorLine, FormRow } from "@/components/form-row";
import {
  BroadcastIcon,
  KebabHorizontalIcon,
  PencilIcon,
  PlusIcon,
  StopIcon,
  SyncIcon,
  TrashIcon,
} from "@/components/icons";
import { Input } from "@/components/input";
import { useConfirm } from "@/components/surface/surface-hooks";
import { SystemIcon } from "@/components/system-icon";
import { live, showTest } from "@/data/live";
import { useCan } from "@/data/session";
import { useIsMobile } from "@/hooks/use-mobile";
import { ask, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { choiceOf, type Network } from "@/network/conditions";
import { NetworkMenu } from "@/network/NetworkMenu";
import { navigate } from "@/lib/router";
import { ShareButton } from "@/share/ShareButton";
import { Test } from "@/types/tests";

function AddSystem({ test }: { test: Test }) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [busy, setBusy] = useState(false);
  const systems = live.use((state) => state.systems);
  const offers = (systems ?? []).filter(({ available }) => available);
  const add = async (system: string) => {
    setBusy(true);
    try {
      await send("POST", `/tests/${test.id}/machines`, { system });
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setBusy(false);
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          busy={busy}
          size={isMobile ? "icon" : "normal"}
          aria-label={t("tests.addSystem")}
        >
          <PlusIcon />
          {!isMobile && t("tests.addSystem")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {offers.map((system) => (
          <DropdownMenuItem
            key={system.id}
            onSelect={() => void add(system.id)}
          >
            <SystemIcon system={system} />
            {system.name}
          </DropdownMenuItem>
        ))}
        {!offers.length && (
          <DropdownMenuItem disabled>{t("newTest.noSystems")}</DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RenameForm({ test, onClose }: { test: Test; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(test.name);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await send("PATCH", `/tests/${test.id}`, { name: name.trim() });
      onClose();
    } catch (problem) {
      setFailed(errorText(t, problem));
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <FormRow label={t("tests.name")}>
        <Input
          autoFocus
          maxLength={100}
          value={name}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setName(event.target.value)}
        />
      </FormRow>
      {failed && <ErrorLine>{failed}</ErrorLine>}
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!name.trim()}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** The network that every open machine has, null when they differ. */
function sharedNetwork(test: Test): Network | null {
  const [first, ...others] = test.machines
    .filter(({ endedAt }) => endedAt === null)
    .map(({ network }) => network);
  if (!first) return null;
  const same = others.every(
    (other) =>
      choiceOf(other) === choiceOf(first) &&
      JSON.stringify(other.conditions) === JSON.stringify(first.conditions),
  );
  return same ? first : null;
}

/** What can be done with a whole test, for the tool row of its wall. */
export function TestTools({
  test,
  canChange,
}: {
  test: Test;
  canChange: boolean;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const member = useCan("member");
  const isMobile = useIsMobile();
  const [renaming, setRenaming] = useState(false);
  const [doing, setDoing] = useState<"again" | "end" | null>(null);
  const isOpen = test.endedAt === null;

  const again = async () => {
    setDoing("again");
    try {
      const made = await ask("POST", `/tests/${test.id}/run-again`, {}, Test);
      showTest(made);
      navigate(`/tests/${made.id}`);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setDoing(null);
  };
  const end = async () => {
    const yes = await confirm({
      title: t("tests.endTitle", { name: test.name }),
      description: t("tests.endHint"),
      confirmLabel: t("tests.end"),
    });
    if (!yes) return;
    setDoing("end");
    try {
      await send("POST", `/tests/${test.id}/close`);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
    setDoing(null);
  };

  const remove = async () => {
    const yes = await confirm({
      title: t("results.deleteTitle", { name: test.name }),
      description: t("results.deleteHint"),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    try {
      await send("DELETE", `/tests/${test.id}`);
      navigate("/results", { replace: true });
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
  };

  if (!member) return null;
  return (
    <>
      <ShareButton test={test} canChange={canChange} />
      {canChange && isOpen && (
        <NetworkMenu
          path={`/tests/${test.id}`}
          network={sharedNetwork(test)}
          title={t("network.menuAll")}
        >
          <IconButton label={t("network.menuAll")}>
            <BroadcastIcon />
          </IconButton>
        </NetworkMenu>
      )}
      {canChange && isOpen && <AddSystem test={test} />}
      {!isOpen && (
        <Button
          busy={doing === "again"}
          size={isMobile ? "icon" : "normal"}
          aria-label={t("tests.again")}
          onClick={() => void again()}
        >
          <SyncIcon />
          {!isMobile && t("tests.again")}
        </Button>
      )}
      {canChange && isOpen && !isMobile && (
        <Button busy={doing === "end"} onClick={() => void end()}>
          <StopIcon />
          {t("tests.end")}
        </Button>
      )}
      {(canChange || isOpen) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label={t("common.moreActions")}>
              <KebabHorizontalIcon />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {isOpen && (
              <DropdownMenuItem onSelect={() => void again()}>
                <SyncIcon />
                {t("tests.again")}
              </DropdownMenuItem>
            )}
            {canChange && (
              <DropdownMenuItem onSelect={() => setRenaming(true)}>
                <PencilIcon />
                {t("tests.rename")}
              </DropdownMenuItem>
            )}
            {canChange && isOpen && isMobile && (
              <DropdownMenuItem onSelect={() => void end()}>
                <StopIcon />
                {t("tests.end")}
              </DropdownMenuItem>
            )}
            {canChange && !isOpen && (
              <DropdownMenuItem variant="danger" onSelect={() => void remove()}>
                <TrashIcon />
                {t("results.delete")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Dialog open={renaming} onOpenChange={setRenaming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("tests.rename")}</DialogTitle>
            <DialogDescription>{t("tests.renameHint")}</DialogDescription>
          </DialogHeader>
          <RenameForm test={test} onClose={() => setRenaming(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
