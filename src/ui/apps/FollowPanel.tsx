import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { Checkbox } from "@/components/checkbox";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { PasswordInput } from "@/components/password-input";
import { AdvancedBlock, SectionCard } from "@/components/section-card";
import { Switch } from "@/components/switch";
import { live } from "@/data/live";
import { useLoad } from "@/data/use-load";
import { ask, send } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { readiness } from "@/lib/systems";
import { formatDateTime } from "@/lib/format";
import { Waiting } from "@/pages/Waiting";
import { attempt } from "@/settings/save";
import { WebhookCard } from "@/settings/WebhookCard";
import type { App } from "@/types/apps";
import { FollowState, type Follow, type NewFollow } from "@/types/follow";

/** Lines a value up with its label. */
const VALUE = "flex min-h-control items-center";

/** How the follow is doing, in words. */
function Status({
  path,
  follow,
  onChange,
}: {
  path: string;
  follow: Follow;
  onChange(): void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    await attempt(
      t,
      () => ask("POST", `${path}/check`, undefined, FollowState),
      t("follow.checked"),
    );
    setBusy(false);
    onChange();
  };
  return (
    <SectionCard title={t("follow.status")} className="shrink-0">
      <FormRow label={t("follow.repo")}>
        <p className={VALUE}>
          <a
            className="break-all text-accent underline"
            href={follow.url}
            target="_blank"
            rel="noreferrer"
          >
            {follow.repo}
          </a>
        </p>
      </FormRow>
      <FormRow label={t("follow.latest")}>
        <p className={VALUE}>{follow.latest?.tag ?? t("follow.none")}</p>
      </FormRow>
      <FormRow label={t("follow.checkedAt")}>
        <p className={VALUE}>
          {follow.checkedAt
            ? formatDateTime(follow.checkedAt)
            : t("follow.never")}
        </p>
      </FormRow>
      <FormRow label={t("follow.nextAt")}>
        <p className={VALUE}>{formatDateTime(follow.nextAt)}</p>
      </FormRow>
      {follow.waiting.length > 0 && (
        <p role="status">
          {t("follow.waiting", { tags: follow.waiting.join(", ") })}
        </p>
      )}
      {follow.message && <p className="text-fg-dim">{follow.message}</p>}
      {follow.error && <ErrorLine>{follow.error}</ErrorLine>}
      <FormActions>
        <Button disabled={busy} onClick={() => void check()}>
          {t("follow.checkNow")}
        </Button>
      </FormActions>
    </SectionCard>
  );
}

/** The fields of a follow. All of them are saved at once. */
function FollowForm({
  path,
  follow,
  link,
  onChange,
}: {
  path: string;
  follow: Follow | null;
  /** Where the newest build came from, to start with. */
  link: string;
  onChange(): void;
}) {
  const { t } = useTranslation();
  const systems = live.use((state) => state.systems) ?? [];
  const id = useId();
  const [repo, setRepo] = useState(follow?.url ?? link);
  const [prereleases, setPrereleases] = useState(follow?.prereleases ?? false);
  const [tagPattern, setTagPattern] = useState(follow?.tagPattern ?? "");
  const [token, setToken] = useState("");
  const [forget, setForget] = useState(false);
  const [minutes, setMinutes] = useState(String(follow?.minutes ?? 15));
  const [testing, setTesting] = useState(Boolean(follow?.test));
  const [chosen, setChosen] = useState(follow?.test?.systems ?? []);
  const [length, setLength] = useState(String(follow?.test?.minutes ?? 30));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const body: NewFollow = {
      link: repo,
      prereleases,
      tagPattern,
      ...(token ? { token } : forget ? { token: null } : {}),
      minutes: Number(minutes),
      test: testing ? { systems: chosen, minutes: Number(length) } : null,
    };
    await attempt(t, async () => {
      try {
        await ask("PUT", path, body, FollowState);
        setToken("");
        setForget(false);
      } catch (problem) {
        setError(errorText(t, problem));
        throw problem;
      }
    });
    setBusy(false);
    onChange();
  };
  const stop = async () => {
    await attempt(t, () => send("DELETE", path), t("follow.stopped"));
    onChange();
  };

  return (
    <SectionCard title={t("follow.title")} className="shrink-0">
      <form className="flex flex-col gap-3" onSubmit={save}>
        {!follow && <p className="text-fg-dim">{t("follow.hint")}</p>}
        <FormRow label={t("follow.link")} hint={t("follow.linkHint")}>
          <Input
            required
            inputMode="url"
            placeholder="https://github.com/owner/name"
            value={repo}
            onChange={(event) => setRepo(event.target.value)}
          />
        </FormRow>
        <FormRow label={t("follow.test")} hint={t("follow.testHint")}>
          <Switch checked={testing} onCheckedChange={setTesting} />
        </FormRow>
        {testing && (
          <>
            <FormRow label={t("follow.systems")}>
              <div
                role="group"
                aria-label={t("follow.systems")}
                className="flex flex-col gap-1"
              >
                {systems.map((system) => (
                  <label
                    key={system.id}
                    htmlFor={`${id}-${system.id}`}
                    className="flex min-h-control items-center gap-2 pointer-coarse:min-h-touch"
                  >
                    <Checkbox
                      id={`${id}-${system.id}`}
                      checked={chosen.includes(system.id)}
                      onCheckedChange={(on) =>
                        setChosen(
                          on === true
                            ? [...chosen, system.id]
                            : chosen.filter((one) => one !== system.id),
                        )
                      }
                    />
                    {system.name}
                    {readiness(system) !== "ready" && (
                      <span className="text-small text-fg-dim">
                        {t(`systems.state.${readiness(system)}`)}
                      </span>
                    )}
                  </label>
                ))}
              </div>
            </FormRow>
            <FormRow label={t("follow.length")}>
              <Input
                type="number"
                required
                min={1}
                max={1440}
                value={length}
                onChange={(event) => setLength(event.target.value)}
              />
            </FormRow>
          </>
        )}
        <AdvancedBlock>
          <FormRow label={t("follow.prereleases")}>
            <Switch checked={prereleases} onCheckedChange={setPrereleases} />
          </FormRow>
          <FormRow
            label={t("follow.tagPattern")}
            hint={t("follow.tagPatternHint")}
          >
            <Input
              placeholder="v*"
              maxLength={100}
              value={tagPattern}
              onChange={(event) => setTagPattern(event.target.value)}
            />
          </FormRow>
          <FormRow
            label={t("follow.token")}
            hint={
              follow?.tokenSet ? t("follow.tokenSaved") : t("follow.tokenHint")
            }
          >
            <PasswordInput
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </FormRow>
          {follow?.tokenSet && (
            <FormRow label={t("follow.forgetToken")}>
              <Switch checked={forget} onCheckedChange={setForget} />
            </FormRow>
          )}
          <FormRow label={t("follow.minutes")}>
            <Input
              type="number"
              required
              min={5}
              max={1440}
              value={minutes}
              onChange={(event) => setMinutes(event.target.value)}
            />
          </FormRow>
        </AdvancedBlock>
        {error && <ErrorLine>{error}</ErrorLine>}
        <FormActions>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !repo || (testing && chosen.length === 0)}
          >
            {follow ? t("common.save") : t("follow.start")}
          </Button>
          {follow && (
            <Button onClick={() => void stop()}>{t("follow.stop")}</Button>
          )}
        </FormActions>
      </form>
    </SectionCard>
  );
}

/** Everything about following releases, on the page of an app. */
export function FollowPanel({ app, link }: { app: App; link: string }) {
  const path = `/apps/${app.id}/follow`;
  const { data, error, reload } = useLoad(path, FollowState, [
    "app.changed",
    "build.changed",
  ]);
  if (!data) return <Waiting error={error} />;
  const { follow } = data;
  return (
    <>
      {follow && <Status path={path} follow={follow} onChange={reload} />}
      {/* Starting or stopping starts the fields over. */}
      <FollowForm
        key={follow ? "on" : "off"}
        path={path}
        follow={follow}
        link={link}
        onChange={reload}
      />
      <WebhookCard path={`/apps/${app.id}/webhook`} />
    </>
  );
}
