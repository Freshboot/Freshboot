import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine, FormActions } from "@/components/form-row";
import { TrashIcon } from "@/components/icons";
import { List, ListRow, ListRowAction } from "@/components/list";
import { SectionCard } from "@/components/section-card";
import { useConfirm } from "@/components/surface/surface-hooks";
import { session, useNeedsPassword } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { useQuery } from "@/lib/router";
import { formatDateTime } from "@/lib/format";
import { ConfirmPassword } from "@/settings/ConfirmPassword";
import { attempt } from "@/settings/save";
import { pageOf } from "@/types/api";
import { SsoAccount, ssoProblems, SsoStart } from "@/types/sso";

/** The accounts at providers that belong to one account here. */
export function SsoAccounts({
  path,
  accounts,
  onChange,
}: {
  /** /me or the account of somebody else. */
  path: string;
  accounts: SsoAccount[];
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const unlink = async ({ provider, providerName }: SsoAccount) => {
    const yes = await confirm({
      title: t("sso.unlinkTitle", { name: providerName }),
      description: t("sso.unlinkHint"),
      confirmLabel: t("sso.unlink"),
    });
    if (!yes) return;
    await attempt(
      t,
      () => send("DELETE", `${path}/sso/${provider}`),
      t("sso.unlinked"),
    );
    onChange();
  };
  return (
    <List
      label={t("sso.accounts")}
      empty={<p className="p-3 text-fg-dim">{t("sso.noAccounts")}</p>}
    >
      {accounts.map((account) => (
        <ListRow
          key={account.provider}
          title={account.providerName}
          detail={[
            account.name,
            account.lastSignInAt
              ? t("sso.lastSignIn", {
                  time: formatDateTime(account.lastSignInAt),
                })
              : t("sso.neverUsed"),
          ].join(" | ")}
          actions={
            <ListRowAction
              label={t("sso.unlinkFrom", { name: account.providerName })}
              onClick={() => void unlink(account)}
            >
              <TrashIcon />
            </ListRowAction>
          }
        />
      ))}
    </List>
  );
}

/** Other ways to sign in to the account that is signed in. */
export function LinkedAccountsCard() {
  const { t } = useTranslation();
  const providers = session.use((state) => state.sso);
  const needsPassword = useNeedsPassword();
  const said = useQuery("sso");
  const problem = ssoProblems.find((one) => one === said);
  const { data, reload } = useLoad("/me/sso", pageOf(SsoAccount));
  const [linking, setLinking] = useState<string | null>(null);

  if (!data || (!providers.length && !data.items.length)) return null;
  const missing = providers.filter(
    ({ id }) => !data.items.some(({ provider }) => provider === id),
  );
  const link = async (id: string, password?: string) => {
    const { address } = await ask(
      "POST",
      `/me/sso/${id}`,
      { password },
      SsoStart,
    );
    window.location.assign(address);
  };
  return (
    <SectionCard title={t("sso.accounts")}>
      {said === "linked" && (
        <p role="status" className="text-ok">
          {t("sso.linked")}
        </p>
      )}
      {problem && <ErrorLine>{t(`sso.problem.${problem}`)}</ErrorLine>}
      <SsoAccounts path="/me" accounts={data.items} onChange={reload} />
      {linking !== null ? (
        <ConfirmPassword
          submit={t("secondStep.next")}
          onConfirm={(password) => link(linking, password)}
          onCancel={() => setLinking(null)}
        />
      ) : (
        missing.length > 0 && (
          <FormActions>
            {missing.map(({ id, name }) => (
              <Button
                key={id}
                onClick={() =>
                  needsPassword
                    ? setLinking(id)
                    : void attempt(t, () => link(id), t("sso.going"))
                }
              >
                {t("sso.link", { name })}
              </Button>
            ))}
          </FormActions>
        )
      )}
    </SectionCard>
  );
}
