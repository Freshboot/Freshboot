import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { AddButton } from "@/components/button";
import { CheckLine } from "@/components/check-line";
import { ErrorLine, FormRow } from "@/components/form-row";
import { List, ListRow } from "@/components/list";
import { SectionCard } from "@/components/section-card";
import { useLoad } from "@/data/use-load";
import { navigate } from "@/lib/router";
import { ProviderForm } from "@/settings/ProviderForm";
import { Loading, NumberRow, SwitchRow } from "@/settings/SettingRows";
import { useSettings } from "@/settings/use-settings";
import { roles } from "@/types/accounts";
import { pageOf } from "@/types/api";
import { SsoProvider } from "@/types/sso";

const Providers = pageOf(SsoProvider);

function ProviderPage({ id }: { id: string }) {
  const { t } = useTranslation();
  const { data, error } = useLoad("/sso/providers?limit=200", Providers);
  const { settings } = useSettings();
  if (!data || !settings) return <Loading error={error} />;
  const provider = data.items.find((one) => one.id === id);
  if (!provider && id !== "new") {
    return <ErrorLine>{t("sso.gone")}</ErrorLine>;
  }
  return (
    <ProviderForm
      provider={provider ?? null}
      taken={data.items.map((one) => one.id)}
      base={settings["server.publicUrl"] ?? window.location.origin}
    />
  );
}

function ProvidersCard() {
  const { t } = useTranslation();
  const { data, error } = useLoad("/sso/providers?limit=200", Providers);
  return (
    <SectionCard
      title={t("sso.title")}
      actions={
        <AddButton
          label={t("sso.add")}
          onClick={() => navigate("/settings/sign-in/new")}
        />
      }
    >
      {error && <ErrorLine>{error}</ErrorLine>}
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <List
          label={t("sso.title")}
          empty={<p className="p-3 text-fg-dim">{t("sso.none")}</p>}
        >
          {data.items.map((provider) => (
            <ListRow
              key={provider.id}
              title={provider.name}
              badges={
                !provider.enabled && (
                  <Badge variant="warn">{t("sso.isOff")}</Badge>
                )
              }
              detail={[
                provider.issuer,
                t("sso.people", { count: provider.accounts }),
              ].join(" | ")}
              onSelect={() => navigate(`/settings/sign-in/${provider.id}`)}
            />
          ))}
        </List>
      )}
    </SectionCard>
  );
}

function SignInCards() {
  const { t } = useTranslation();
  const { settings, error, save } = useSettings();
  if (!settings) return <Loading error={error} />;
  const row = { settings, save };
  const codeRoles = settings["auth.codeRoles"];
  return (
    <>
      <ProvidersCard />
      <SectionCard title={t("signInSettings.passwords")}>
        <SwitchRow
          {...row}
          name="auth.passwords"
          label={t("signInSettings.allow")}
          hint={t("signInSettings.allowHint")}
        />
      </SectionCard>
      <SectionCard title={t("secondStep.name")}>
        <FormRow
          label={t("signInSettings.codeRoles")}
          hint={t("signInSettings.codeRolesHint")}
        >
          <div role="group" className="flex flex-col">
            {roles.map((role) => (
              <CheckLine
                key={role}
                label={t(`roles.name.${role}`)}
                checked={codeRoles.includes(role)}
                onChange={(on) =>
                  void save({
                    "auth.codeRoles": roles.filter((one) =>
                      one === role ? on : codeRoles.includes(one),
                    ),
                  })
                }
              />
            ))}
          </div>
        </FormRow>
        <SwitchRow
          {...row}
          name="auth.codeAfterSso"
          label={t("signInSettings.codeAfterSso")}
          hint={t("signInSettings.codeAfterSsoHint")}
        />
      </SectionCard>
      <SectionCard title={t("settings.server.sessions")}>
        <NumberRow
          {...row}
          name="sessions.idleDays"
          label={t("settings.server.idleDays")}
          hint={t("settings.server.idleDaysHint")}
        />
        <NumberRow
          {...row}
          name="sessions.maxDays"
          label={t("settings.server.maxDays")}
          hint={t("settings.server.maxDaysHint")}
        />
      </SectionCard>
    </>
  );
}

/** How people sign in, or one provider when the address names it. */
export function SignInSettings({ item }: { item: string | null }) {
  return item === null ? <SignInCards /> : <ProviderPage id={item} />;
}
