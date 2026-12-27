import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { CodeForm, SetUpCodes } from "@/auth/SecondStep";
import { Button } from "@/components/button";
import { ErrorLine, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { PasswordInput } from "@/components/password-input";
import { refreshSession, session } from "@/data/session";
import { ask, send } from "@/lib/api";
import { codeOf, errorText } from "@/lib/errors";
import { navigate, useQuery } from "@/lib/router";
import { BackupCodes, NewSecondStep, SignInResult } from "@/types/accounts";
import { ssoProblems, SsoStart } from "@/types/sso";

/** What the way back from single sign on says in the address. */
function useSsoProblem() {
  const { t } = useTranslation();
  const said = useQuery("sso");
  const problem = ssoProblems.find((one) => one === said);
  return problem ? t(`sso.problem.${problem}`) : null;
}

function FirstStep({ hint }: { hint?: string }) {
  const { t } = useTranslation();
  const passwords = session.use((state) => state.passwords);
  const providers = session.use((state) => state.sso);
  const came = useSsoProblem();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (what: string, start: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    if (came) navigate(window.location.pathname, { replace: true });
    try {
      await start();
    } catch (problem) {
      setError(
        codeOf(problem) === "unauthorized"
          ? t("auth.wrongSignIn")
          : errorText(t, problem),
      );
    }
    setBusy(null);
  };
  const signIn = (event: FormEvent) => {
    event.preventDefault();
    void run("password", async () => {
      await ask("POST", "/auth/sign-in", { username, password }, SignInResult);
      // It also says when a code is needed.
      await refreshSession();
    });
  };
  const signInAt = (id: string) =>
    run(id, async () => {
      const { address } = await ask(
        "POST",
        `/auth/sso/${id}`,
        undefined,
        SsoStart,
      );
      window.location.assign(address);
      // The button stays busy until the other page is there.
      await new Promise(() => {});
    });

  const shown = error ?? came;
  return (
    <AuthFrame title={t("auth.signInTitle")} hint={hint}>
      {passwords && (
        <form className="flex flex-col gap-3" onSubmit={signIn}>
          <FormRow label={t("auth.username")}>
            <Input
              required
              autoFocus
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </FormRow>
          <FormRow label={t("auth.password")}>
            <PasswordInput
              required
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </FormRow>
          {shown && <ErrorLine>{shown}</ErrorLine>}
          <Button type="submit" variant="primary" busy={busy === "password"}>
            {t("auth.signIn")}
          </Button>
        </form>
      )}
      {!passwords && shown && <ErrorLine>{shown}</ErrorLine>}
      {providers.map(({ id, name }, at) => (
        <Button
          key={id}
          variant={passwords || at > 0 ? undefined : "primary"}
          busy={busy === id}
          onClick={() => void signInAt(id)}
        >
          {t("sso.signInAt", { name })}
        </Button>
      ))}
    </AuthFrame>
  );
}

/** `hint` says what somebody signs in for. */
export function SignInPage({ hint }: { hint?: string }) {
  const { t } = useTranslation();
  const waiting = session.use((state) => state.waiting);
  if (!waiting) return <FirstStep hint={hint} />;

  const other = (
    <Button
      variant="ghost"
      onClick={async () => {
        await send("POST", "/auth/sign-out").catch(() => {});
        await refreshSession();
      }}
    >
      {t("secondStep.other")}
    </Button>
  );
  /** Too late, or the server wants something else now. */
  const orStartOver = async <T,>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (problem) {
      if (codeOf(problem) === "unauthorized") await refreshSession();
      throw problem;
    }
  };
  if (waiting === "code") {
    return (
      <AuthFrame title={t("secondStep.title")}>
        <CodeForm
          submit={t("auth.signIn")}
          hint={t("secondStep.codeHint")}
          onCode={async (code) => {
            await orStartOver(
              ask("POST", "/auth/second-step", { code }, SignInResult),
            );
            await refreshSession();
          }}
        >
          {other}
        </CodeForm>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame
      title={t("secondStep.setUpTitle")}
      hint={t("secondStep.setUpNeeded")}
    >
      <SetUpCodes
        begin={() =>
          orStartOver(
            ask("POST", "/auth/second-step/begin", undefined, NewSecondStep),
          )
        }
        turnOn={async (first) => {
          const { codes } = await orStartOver(
            ask("POST", "/auth/second-step/turn-on", first, BackupCodes),
          );
          return codes;
        }}
        onDone={() => void refreshSession()}
      >
        {other}
      </SetUpCodes>
    </AuthFrame>
  );
}
