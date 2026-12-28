import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { buttonVariants } from "@/components/button-variants";
import { CopyLine } from "@/components/copy-line";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { DownloadIcon } from "@/components/icons";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { atLeast, useMe } from "@/data/session";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import {
  agentClients,
  agentSetup,
  agentWays,
  type AgentClient,
  type AgentWay,
} from "@/settings/agent-setup";
import { CreatedApiKey, roles, type Role } from "@/types/accounts";

const DAY_MS = 86_400_000;
const LASTS = ["0", "30", "90", "365"] as const;
const PLACEHOLDER = "YOUR_KEY";

export function AgentSettings() {
  const { t } = useTranslation();
  const me = useMe();
  const [client, setClient] = useState<AgentClient>("claude");
  const [way, setWay] = useState<AgentWay>("web");
  const [role, setRole] = useState<Role>(
    atLeast(me.role, "member") ? "member" : me.role,
  );
  const [days, setDays] = useState<(typeof LASTS)[number]>("90");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [made, setMade] = useState<{ secret: string; role: Role } | null>(null);
  const setup = agentSetup(
    client,
    way,
    window.location.origin,
    made?.secret ?? PLACEHOLDER,
  );
  const name = t(`settings.agents.clients.${client}`);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      const answer = await ask(
        "POST",
        "/keys",
        {
          name,
          role,
          expiresAt:
            days === "0"
              ? null
              : new Date(Date.now() + Number(days) * DAY_MS).toISOString(),
          addresses: [],
        },
        CreatedApiKey,
      );
      setMade({ secret: answer.secret, role });
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  };

  return (
    <>
      <SectionCard title={t("settings.agents.connect")}>
        <p className="text-fg-dim">{t("settings.agents.about")}</p>
        <form className="flex flex-col gap-3" onSubmit={create}>
          <FormRow label={t("settings.agents.client")}>
            <Select
              value={client}
              onValueChange={(value) => setClient(value as AgentClient)}
              options={agentClients.map((value) => ({
                value,
                label: t(`settings.agents.clients.${value}`),
              }))}
            />
          </FormRow>
          <FormRow
            label={t("settings.agents.way")}
            hint={t(`settings.agents.wayHint.${way}`)}
          >
            <Select
              value={way}
              onValueChange={(value) => setWay(value as AgentWay)}
              options={agentWays.map((value) => ({
                value,
                label: t(`settings.agents.ways.${value}`),
              }))}
            />
          </FormRow>
          {way === "web" && (
            <>
              <FormRow label={t("people.role")} hint={t(`roles.hint.${role}`)}>
                <Select
                  value={role}
                  onValueChange={(value) => setRole(value as Role)}
                  options={roles
                    .filter((one) => atLeast(me.role, one))
                    .map((one) => ({
                      value: one,
                      label: t(`roles.name.${one}`),
                    }))}
                />
              </FormRow>
              <FormRow label={t("settings.keys.lasts")}>
                <Select
                  value={days}
                  onValueChange={(value) =>
                    setDays(value as (typeof LASTS)[number])
                  }
                  options={LASTS.map((value) => ({
                    value,
                    label: t(`settings.keys.for.${value}`),
                  }))}
                />
              </FormRow>
              {failed && <ErrorLine>{failed}</ErrorLine>}
              <FormActions>
                <Button type="submit" variant="primary" busy={busy}>
                  {t("settings.keys.create")}
                </Button>
              </FormActions>
            </>
          )}
        </form>
      </SectionCard>
      <SectionCard title={t("settings.agents.setup", { client: name })}>
        {way === "web" ? (
          <p role="status">
            {made
              ? t("settings.agents.made", {
                  role: t(`roles.name.${made.role}`),
                })
              : t("settings.agents.placeholder", { placeholder: PLACEHOLDER })}
          </p>
        ) : (
          <>
            <p>{t("settings.agents.login")}</p>
            <CopyLine
              value={`freshboot login ${window.location.origin}`}
              wrap
            />
            <a
              href="/downloads"
              className={buttonVariants({ className: "self-start" })}
            >
              <DownloadIcon />
              {t("downloads.download")}
            </a>
          </>
        )}
        <p>
          {setup.run
            ? t("settings.agents.run")
            : setup.file
              ? t("settings.agents.addTo", { file: setup.file })
              : t("settings.agents.add")}
        </p>
        <CopyLine value={setup.text} wrap />
      </SectionCard>
    </>
  );
}
