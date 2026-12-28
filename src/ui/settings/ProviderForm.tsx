import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/badge";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import { Facts } from "@/components/facts";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { PasswordInput } from "@/components/password-input";
import { AdvancedBlock, SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { useConfirm } from "@/components/surface/surface-hooks";
import { Switch } from "@/components/switch";
import { Textarea } from "@/components/textarea";
import { ask, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { attempt } from "@/settings/save";
import { roles, type Role } from "@/types/accounts";
import { SsoProvider, SsoTest } from "@/types/sso";

const BACK = "/settings/sign-in";
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** An id that is easy to read, since it is in the redirect address. */
function freeId(taken: string[]): string {
  for (let n = 1; ; n++) {
    const id = n === 1 ? "login" : `login-${n}`;
    if (!taken.includes(id)) return id;
  }
}

/** The result of a test comes in below everything else. */
const bringIntoView = (box: HTMLElement | null) =>
  box?.scrollIntoView?.({ block: "nearest" });

const RESULTS = { ok: "ok", failed: "error", unknown: "neutral" } as const;

/** Adds or changes one server people can sign in at. */
export function ProviderForm({
  provider,
  taken,
  base,
}: {
  /** Null adds one. */
  provider: SsoProvider | null;
  /** The ids of all there are. */
  taken: string[];
  /** The address of this server. */
  base: string;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [id] = useState(() => provider?.id ?? freeId(taken));
  const [form, setForm] = useState(() => ({
    name: provider?.name ?? "",
    issuer: provider?.issuer ?? "",
    clientId: provider?.clientId ?? "",
    clientSecret: "",
    scopes: provider?.scopes ?? "openid profile email",
    enabled: provider?.enabled ?? true,
    createAccounts: provider?.createAccounts ?? false,
    defaultRole: provider?.defaultRole ?? ("viewer" as Role),
    emailDomains: provider?.emailDomains.join("\n") ?? "",
    groupsClaim: provider?.groupsClaim ?? "groups",
    admin: provider?.roleGroups.admin.join("\n") ?? "",
    member: provider?.roleGroups.member.join("\n") ?? "",
    viewer: provider?.roleGroups.viewer.join("\n") ?? "",
  }));
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState<SsoTest | null>(null);

  const set = (change: Partial<typeof form>) => {
    setForm((old) => ({ ...old, ...change }));
    setTested(null);
  };
  const text = (name: keyof typeof form) => ({
    value: String(form[name]),
    onChange: (event: { target: { value: string } }) =>
      set({ [name]: event.target.value }),
  });

  const body = () => {
    const { admin, member, viewer, clientSecret, ...rest } = form;
    return {
      ...rest,
      emailDomains: lines(form.emailDomains),
      roleGroups: {
        admin: lines(admin),
        member: lines(member),
        viewer: lines(viewer),
      },
      clientSecret: clientSecret || (provider?.hasSecret ? undefined : null),
    };
  };
  const path = `/sso/providers/${id}`;
  const run = async (what: "save" | "test", start: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await start();
    } catch (problem) {
      setError(errorText(t, problem));
    }
    setBusy(null);
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    void run("save", async () => {
      await ask("PUT", path, body(), SsoProvider);
      navigate(BACK);
    });
  };
  const test = () =>
    run("test", async () => {
      setTested(null);
      setTested(await ask("POST", `${path}/test`, body(), SsoTest));
    });
  const remove = async () => {
    const yes = await confirm({
      title: t("sso.deleteTitle", { name: provider?.name }),
      description: t("sso.deleteHint", { count: provider?.accounts ?? 0 }),
      confirmLabel: t("common.delete"),
    });
    if (!yes) return;
    if (await attempt(t, () => send("DELETE", path), t("sso.deleted"))) {
      navigate(BACK);
    }
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <SectionCard title={t("sso.provider")}>
        <FormRow label={t("sso.name")} hint={t("sso.nameHint")}>
          <Input required maxLength={50} autoComplete="off" {...text("name")} />
        </FormRow>
        <FormRow label={t("sso.redirect")} hint={t("sso.redirectHint")}>
          <CopyLine value={`${base}/api/v1/auth/sso/${id}/callback`} wrap />
        </FormRow>
        <FormRow label={t("sso.issuer")} hint={t("sso.issuerHint")}>
          <Input
            required
            type="url"
            autoComplete="off"
            placeholder="https://login.example.com/realms/main"
            {...text("issuer")}
          />
        </FormRow>
        <FormRow label={t("sso.clientId")}>
          <Input required autoComplete="off" {...text("clientId")} />
        </FormRow>
        <FormRow
          label={t("sso.clientSecret")}
          hint={t(provider?.hasSecret ? "sso.secretSaved" : "sso.secretHint")}
        >
          <PasswordInput
            autoComplete="new-password"
            {...text("clientSecret")}
          />
        </FormRow>
        <FormRow label={t("sso.enabled")}>
          <Switch
            checked={form.enabled}
            onCheckedChange={(enabled) => set({ enabled })}
          />
        </FormRow>
        <AdvancedBlock>
          <FormRow label={t("sso.scopes")} hint={t("sso.scopesHint")}>
            <Input autoComplete="off" {...text("scopes")} />
          </FormRow>
        </AdvancedBlock>
      </SectionCard>
      <SectionCard title={t("sso.who")}>
        <FormRow
          label={t("sso.createAccounts")}
          hint={t("sso.createAccountsHint")}
        >
          <Switch
            checked={form.createAccounts}
            onCheckedChange={(createAccounts) => set({ createAccounts })}
          />
        </FormRow>
        <FormRow label={t("sso.defaultRole")} hint={t("sso.defaultRoleHint")}>
          <Select
            value={form.defaultRole}
            onValueChange={(role) => set({ defaultRole: role as Role })}
            options={roles.map((value) => ({
              value,
              label: t(`roles.name.${value}`),
            }))}
          />
        </FormRow>
        <FormRow label={t("sso.domains")} hint={t("sso.domainsHint")}>
          <Textarea
            rows={2}
            placeholder="example.com"
            {...text("emailDomains")}
          />
        </FormRow>
      </SectionCard>
      <SectionCard title={t("sso.groups")}>
        <p className="text-fg-dim">{t("sso.groupsHint")}</p>
        <FormRow label={t("sso.groupsClaim")} hint={t("sso.groupsClaimHint")}>
          <Input required autoComplete="off" {...text("groupsClaim")} />
        </FormRow>
        {(["admin", "member", "viewer"] as const).map((role) => (
          <FormRow
            key={role}
            label={t("sso.groupsOf", { role: t(`roles.name.${role}`) })}
          >
            <Textarea rows={2} {...text(role)} />
          </FormRow>
        ))}
      </SectionCard>
      {tested && (
        <div ref={bringIntoView}>
          <SectionCard title={t("sso.testResult")}>
            <Facts
              className="-m-3"
              facts={tested.checks.map(({ check, result, message }) => ({
                label: t(`sso.checks.${check}`),
                value: (
                  <span className="flex flex-wrap items-center gap-2 whitespace-normal wrap-anywhere py-1">
                    <Badge variant={RESULTS[result]}>
                      {t(`sso.results.${result}`)}
                    </Badge>
                    <span>{message}</span>
                  </span>
                ),
              }))}
            />
          </SectionCard>
        </div>
      )}
      <div role="status" className="sr-only">
        {tested && t("sso.tested")}
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
      <FormActions>
        <Button type="submit" variant="primary" busy={busy === "save"}>
          {t("common.save")}
        </Button>
        <Button busy={busy === "test"} onClick={() => void test()}>
          {t("sso.test")}
        </Button>
        {provider && (
          <Button variant="danger" onClick={() => void remove()}>
            {t("common.delete")}
          </Button>
        )}
        <Button onClick={() => navigate(BACK)}>{t("common.cancel")}</Button>
      </FormActions>
    </form>
  );
}
