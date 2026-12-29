import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { CopyLine } from "@/components/copy-line";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine, FormActions, FormRow } from "@/components/form-row";
import { DeviceDesktopIcon } from "@/components/icons";
import { Input } from "@/components/input";
import { AdvancedBlock, SectionCard } from "@/components/section-card";
import { Spinner } from "@/components/spinner";
import { Switch } from "@/components/switch";
import { live } from "@/data/live";
import { useCan } from "@/data/session";
import { useLoad } from "@/data/use-load";
import { ask } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { navigate } from "@/lib/router";
import { formatDateTime } from "@/lib/format";
import { Page } from "@/shell/Page";
import { HostChecks } from "@/systems/HostChecks";
import { NewHostJoinResult } from "@/types/api";
import { Settings } from "@/types/settings";
import { addressProblem } from "./add-host";

function Form({
  address,
  onDone,
}: {
  address: string;
  onDone: (join: NewHostJoinResult) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [server, setServer] = useState(address);
  const [allowHttp, setAllowHttp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const problem = addressProblem(server);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      const body = { name, server: server.trim(), allowHttp };
      onDone(await ask("POST", "/host-joins", body, NewHostJoinResult));
    } catch (error) {
      setFailed(errorText(t, error));
      setBusy(false);
    }
  };
  return (
    <SectionCard title={t("hosts.add")} className="shrink-0">
      <p className="text-fg-dim">{t("hosts.join.hint")}</p>
      <form className="flex flex-col gap-3" onSubmit={create}>
        <FormRow label={t("hosts.name")}>
          <Input
            autoFocus
            required
            maxLength={100}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </FormRow>
        <FormRow
          label={t("hosts.join.server")}
          hint={t(
            problem === "loopback"
              ? "hosts.join.loopback"
              : "hosts.join.serverHint",
          )}
        >
          <Input
            required
            type="url"
            maxLength={300}
            autoComplete="off"
            value={server}
            onChange={(event) => setServer(event.target.value)}
          />
        </FormRow>
        {problem === "http" && (
          <FormRow
            label={t("hosts.join.allowHttp")}
            hint={t("hosts.join.allowHttpHint")}
          >
            <Switch checked={allowHttp} onCheckedChange={setAllowHttp} />
          </FormRow>
        )}
        {failed && <ErrorLine>{failed}</ErrorLine>}
        <FormActions>
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!name.trim() || (problem === "http" && !allowHttp)}
          >
            {t("hosts.join.create")}
          </Button>
        </FormActions>
      </form>
    </SectionCard>
  );
}

/** The command, and below it the host as soon as it is there. */
function Join({
  join,
  onAgain,
}: {
  join: NewHostJoinResult;
  onAgain: () => void;
}) {
  const { t } = useTranslation();
  const hosts = live.use((state) => state.hosts);
  const host = hosts?.find(({ id }) => id === join.id);
  const connected = host?.state === "connected";
  return (
    <>
      {!host && (
        <SectionCard title={t("hosts.join.run")} className="shrink-0">
          <p>
            {t("hosts.join.runHint", { time: formatDateTime(join.expiresAt) })}
          </p>
          <CopyLine value={join.command} wrap />
          {join.certificate !== "trusted" && (
            <p className="text-small text-fg-dim">
              {t(`hosts.join.certificate.${join.certificate}`)}
            </p>
          )}
          <AdvancedBlock title={t("hosts.join.compose")}>
            <CopyLine value={join.compose} wrap />
          </AdvancedBlock>
        </SectionCard>
      )}
      <SectionCard title={join.name} className="shrink-0">
        <p role="status" className="flex items-center gap-2">
          {!connected && <Spinner />}
          {connected
            ? t("hosts.join.connected")
            : host
              ? t("hosts.join.connecting", { address: host.joinedFrom ?? "" })
              : t("hosts.join.waiting")}
        </p>
        {connected && (
          <>
            <p className="text-small text-fg-dim">
              {t("hosts.join.usedFrom", { address: host.joinedFrom ?? "" })}
            </p>
            {host.facts && <HostChecks facts={host.facts} basics />}
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => navigate("/systems")}>
                {t("hosts.join.toSystems")}
              </Button>
              <Button onClick={onAgain}>{t("hosts.join.another")}</Button>
            </div>
          </>
        )}
      </SectionCard>
    </>
  );
}

function AddHost() {
  const { t } = useTranslation();
  const [join, setJoin] = useState<NewHostJoinResult | null>(null);
  const settings = useLoad("/settings", Settings);
  if (!settings.data && !settings.error) {
    return <p role="status">{t("common.loading")}</p>;
  }
  if (join) {
    return <Join key={join.id} join={join} onAgain={() => setJoin(null)} />;
  }
  const address = settings.data?.["server.publicUrl"] ?? window.location.origin;
  return <Form address={address} onDone={setJoin} />;
}

/** Adds one more server that runs machines. */
export function AddHostPage() {
  const { t } = useTranslation();
  const admin = useCan("admin");
  return (
    <Page
      docs="extraHosts"
      crumbs={[
        {
          label: t("nav.systems"),
          path: "/systems",
          icon: <DeviceDesktopIcon />,
        },
        { label: t("hosts.add") },
      ]}
    >
      {admin ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <AddHost />
        </div>
      ) : (
        <EmptyState title={t("hosts.notAllowed")} />
      )}
    </Page>
  );
}
