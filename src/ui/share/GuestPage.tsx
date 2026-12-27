import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AuthFrame } from "@/auth/AuthFrame";
import { SignInPage } from "@/auth/SignInPage";
import { Button } from "@/components/button";
import { ErrorLine, FormRow } from "@/components/form-row";
import { PasswordInput } from "@/components/password-input";
import { SurfaceScope } from "@/components/surface/surface-scope";
import { session } from "@/data/session";
import { ask } from "@/lib/api";
import { codeOf, errorText } from "@/lib/errors";
import { navigate, useHash, usePath } from "@/lib/router";
import { z } from "zod";
import { SharedView } from "./SharedView";
import { useShared } from "./use-shared";

const Opened = z.object({ id: z.string() });

/** It never says what was behind the link. */
function Ended() {
  const { t } = useTranslation();
  return (
    <AuthFrame title={t("share.over")} hint={t("errors.linkNotValid")}>
      {null}
    </AuthFrame>
  );
}

/**
 * Trades the token after the # for a session, and goes on to an address
 * without it.
 */
function OpenLink({ token }: { token: string }) {
  const { t } = useTranslation();
  const user = session.use(({ me }) => me?.user.id ?? null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const code = codeOf(problem);

  const open = async (password?: string) => {
    setBusy(true);
    try {
      const { id } = await ask(
        "POST",
        "/share-sessions",
        { token, ...(password !== undefined && { password }) },
        Opened,
      );
      navigate(`/s/${id}`, { replace: true });
    } catch (failed) {
      setProblem(failed);
      setBusy(false);
    }
  };

  // Once at the start, and again after somebody signed in for it.
  const triedAs = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (triedAs.current === user) return;
    if (triedAs.current !== undefined && code !== "sign_in_needed") return;
    triedAs.current = user;
    void open();
  });

  if (code === "sign_in_needed" && !busy) {
    return <SignInPage hint={t("share.signIn")} />;
  }
  if (
    code === "password_needed" ||
    code === "wrong_password" ||
    (code === "too_many_requests" && password)
  ) {
    const submit = (event: FormEvent) => {
      event.preventDefault();
      void open(password);
    };
    return (
      <AuthFrame title={t("share.passwordTitle")}>
        <form className="flex flex-col gap-3" onSubmit={submit}>
          <FormRow label={t("auth.password")}>
            <PasswordInput
              required
              autoFocus
              autoComplete="off"
              maxLength={200}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </FormRow>
          {code !== "password_needed" && (
            <ErrorLine>{errorText(t, problem)}</ErrorLine>
          )}
          <Button type="submit" variant="primary" busy={busy}>
            {t("share.open")}
          </Button>
        </form>
      </AuthFrame>
    );
  }
  if (code === "link_not_valid" || code === "bad_request") return <Ended />;
  return (
    <AuthFrame title={t("share.opening")}>
      {problem && !busy ? (
        <>
          <ErrorLine>{errorText(t, problem)}</ErrorLine>
          <Button onClick={() => void open()}>{t("connection.retry")}</Button>
        </>
      ) : (
        <p role="status">{t("common.loading")}</p>
      )}
    </AuthFrame>
  );
}

function Follow({ id, machine }: { id: string; machine: string | null }) {
  const { t } = useTranslation();
  const { shared, over, online, setShared } = useShared(id);
  if (over) return <Ended />;
  if (!shared) {
    return (
      <AuthFrame title={t("share.opening")}>
        <p role="status">{t(online ? "common.loading" : "frame.offline")}</p>
      </AuthFrame>
    );
  }
  return (
    <SurfaceScope kind="tab" className="h-full">
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <SharedView
          shared={shared}
          machine={machine}
          online={online}
          onChange={setShared}
        />
      </main>
    </SurfaceScope>
  );
}

/** Everything under /s, for people with a link. Nobody has to be signed in. */
export default function GuestPage() {
  const [, , id, machine] = usePath().split("/");
  const token = useHash();
  if (id) return <Follow key={id} id={id} machine={machine ?? null} />;
  return token ? <OpenLink key={token} token={token} /> : <Ended />;
}
