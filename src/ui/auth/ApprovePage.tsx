import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { Button } from "@/components/button";
import { Facts } from "@/components/facts";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { SectionCard } from "@/components/section-card";
import { Select } from "@/components/select";
import { get, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate, useQuery } from "@/lib/router";
import { ToolLoginRequest } from "@/types/accounts";

const LASTS = ["30", "90", "365", "0"] as const;

function CodeForm() {
  const { t } = useTranslation();
  const [code, setCode] = useState("");
  const go = (event: FormEvent) => {
    event.preventDefault();
    navigate(`/approve?code=${encodeURIComponent(code.trim())}`);
  };
  return (
    <AuthFrame title={t("approve.title")} hint={t("approve.typeHint")}>
      <form className="flex flex-col gap-3" onSubmit={go}>
        <FormRow label={t("approve.code")}>
          <Input
            required
            maxLength={20}
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        </FormRow>
        <FormActions>
          <Button type="submit" variant="primary">
            {t("approve.next")}
          </Button>
        </FormActions>
      </form>
    </AuthFrame>
  );
}

function Answered({ title, hint }: { title: string; hint: string }) {
  const { t } = useTranslation();
  return (
    <AuthFrame title={title} hint={hint}>
      <Button onClick={() => navigate("/")}>{t("approve.leave")}</Button>
    </AuthFrame>
  );
}

function Request({ code }: { code: string }) {
  const { t } = useTranslation();
  const [request, setRequest] = useState<ToolLoginRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState<(typeof LASTS)[number]>("90");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<boolean | null>(null);
  const path = `/auth/tool-logins/${encodeURIComponent(code)}`;

  useEffect(() => {
    const load = new AbortController();
    get(path, ToolLoginRequest, load.signal).then(setRequest, (problem) => {
      if (!load.signal.aborted) setError(errorText(t, problem));
    });
    return () => load.abort();
  }, [path, t]);

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const lasts = days === "0" ? null : Number(days);
      await send("POST", path, { approve, days: lasts });
      setAnswer(approve);
    } catch (problem) {
      setError(errorText(t, problem));
      setBusy(false);
    }
  };

  if (answer !== null) {
    return answer ? (
      <Answered title={t("approve.doneTitle")} hint={t("approve.doneHint")} />
    ) : (
      <Answered
        title={t("approve.deniedTitle")}
        hint={t("approve.deniedHint")}
      />
    );
  }
  if (!request) {
    return (
      <AuthFrame title={t("approve.title")}>
        {error ? (
          <>
            <ErrorLine>{error}</ErrorLine>
            <Button onClick={() => navigate("/approve")}>
              {t("approve.another")}
            </Button>
          </>
        ) : (
          <p role="status">{t("common.loading")}</p>
        )}
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={t("approve.title")} hint={t("approve.warning")}>
      <SectionCard title={t("approve.request")}>
        <Facts
          className="-m-3"
          facts={[
            { label: t("approve.code"), value: request.code, mono: true },
            { label: t("approve.computer"), value: request.computer },
            { label: t("approve.address"), value: request.address, mono: true },
            {
              label: t("approve.role"),
              value: t(`roles.name.${request.role}`),
            },
          ]}
        />
      </SectionCard>
      <p className="text-fg-dim">{t(`roles.hint.${request.role}`)}</p>
      <FormRow label={t("settings.keys.lasts")}>
        <Select
          value={days}
          onValueChange={(value) => setDays(value as (typeof LASTS)[number])}
          options={LASTS.map((value) => ({
            value,
            label: t(`settings.keys.for.${value}`),
          }))}
        />
      </FormRow>
      {error && <ErrorLine>{error}</ErrorLine>}
      <FormActions>
        <Button variant="primary" busy={busy} onClick={() => void decide(true)}>
          {t("approve.yes")}
        </Button>
        <Button disabled={busy} onClick={() => void decide(false)}>
          {t("approve.no")}
        </Button>
      </FormActions>
    </AuthFrame>
  );
}

/** Where a tool that asks to sign in sends the person. */
export function ApprovePage() {
  const code = useQuery("code");
  return code ? <Request key={code} code={code} /> : <CodeForm />;
}
