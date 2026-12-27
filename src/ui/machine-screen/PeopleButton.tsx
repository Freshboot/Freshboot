import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { Button } from "@/components/button";
import { PeopleIcon } from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/popover";
import type { ToolsProps } from "./ScreenTools";
import type { Watcher } from "./session";

/** Who looks at this machine and who uses it. */
export function PeopleButton({
  session,
  state,
  onDone,
}: Pick<ToolsProps, "session" | "state" | "onDone">) {
  const { t } = useTranslation();
  const { people, control } = state;
  if (people.length < 2 && !people.some(({ guest }) => guest)) return null;
  const doing = (person: Watcher) =>
    person.control
      ? t("screen.people.controls")
      : person.asks
        ? t("screen.people.asks")
        : t("screen.people.watches");
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-label={t("screen.people.here", { count: people.length })}
          title={t("screen.people.here", { count: people.length })}
        >
          <PeopleIcon />
          <span className="tabular-nums">{people.length}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={t("screen.people.title")}
        className="flex flex-col gap-3"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onDone();
        }}
      >
        <ul className="flex max-h-side-list flex-col gap-2 overflow-y-auto">
          {people.map((person) => (
            <li key={person.id} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate">
                {person.you
                  ? t("screen.people.you", { name: person.name })
                  : person.name}
              </span>
              {person.guest && <Badge>{t("screen.people.guest")}</Badge>}
              <span className="ms-auto shrink-0 text-small text-fg-dim">
                {doing(person)}
              </span>
            </li>
          ))}
        </ul>
        {control && (
          <Button className="self-start" onClick={() => session.giveControl()}>
            {t("screen.giveBack")}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}
