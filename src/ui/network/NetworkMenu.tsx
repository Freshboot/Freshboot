import { useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/button";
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
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/dropdown-menu";
import { ErrorLine } from "@/components/form-row";
import { send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import {
  choiceOf,
  networkOf,
  ownValuesOf,
  parseOwn,
  presets,
  type Network,
} from "./conditions";
import { ConditionFields } from "./ConditionFields";

function OwnForm({
  network,
  onApply,
  onClose,
}: {
  network: Network | null;
  onApply: (network: Network) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [values, setValues] = useState(() =>
    ownValuesOf(network?.conditions ?? {}),
  );
  const [bad, setBad] = useState(false);
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const conditions = parseOwn(values);
    if (!conditions) return setBad(true);
    onApply({ mode: "internet", conditions });
    onClose();
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={apply}>
      <ConditionFields values={values} onChange={setValues} />
      {bad && <ErrorLine>{t("network.badValues")}</ErrorLine>}
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary">
          {t("network.apply")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * The quick way to change a connection. It takes effect at once, on the
 * machine or on every machine of the test, as `path` says.
 */
export function NetworkMenu({
  path,
  network,
  title,
  children,
}: {
  /** Like /machines/m_1 or /tests/t_1. */
  path: string;
  /** Null when the machines differ. */
  network: Network | null;
  /** Says what the menu changes. */
  title: string;
  /** The button that opens it. */
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [own, setOwn] = useState(false);
  const apply = async (next: Network) => {
    try {
      await send("PUT", `${path}/network`, next);
    } catch (problem) {
      toast.error(errorText(t, problem));
    }
  };
  const choice = network ? choiceOf(network) : "";
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>{title}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={choice}
            onValueChange={(next) =>
              void apply(networkOf(next as "normal" | (typeof presets)[number]))
            }
          >
            {(["normal", ...presets] as const).map((name) => (
              <DropdownMenuRadioItem key={name} value={name}>
                {t(`network.choices.${name}`)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setOwn(true)}>
            {t("network.own")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={own} onOpenChange={setOwn}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("network.choices.own")}</DialogTitle>
            <DialogDescription>{t("network.ownHint")}</DialogDescription>
          </DialogHeader>
          <OwnForm
            network={network}
            onApply={(next) => void apply(next)}
            onClose={() => setOwn(false)}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
