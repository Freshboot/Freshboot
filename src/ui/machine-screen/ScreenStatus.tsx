import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ConnectionScreen } from "@/components/connection/ConnectionScreen";
import { AlertIcon, ClockIcon, EyeIcon, PersonIcon } from "@/components/icons";
import { ActionRow } from "@/components/pane";
import { MOST_ATTEMPTS, type ScreenSession, type ScreenState } from "./session";

const REASONS = [
  "connection_lost",
  "server_unreachable",
  "host_lost",
  "starting",
  "broken",
] as const;

function useReason({ reason }: ScreenState): string | undefined {
  const { t } = useTranslation();
  if (!reason) return undefined;
  const known = REASONS.find((code) => code === reason.code);
  return known ? t(`screen.reason.${known}`) : reason.message || undefined;
}

/** Counts down to a moment, null when there is none. */
function useCountdown(until: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until === null) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [until]);
  return until === null ? null : Math.max(1, until - now);
}

/** Says what is wrong while there is no live picture. */
export function ScreenStatus({
  session,
  state,
  name,
  detail,
  onClose,
}: {
  session: ScreenSession;
  state: ScreenState;
  name: string;
  detail?: string;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const reason = useReason(state);
  const nextRetryInMs = useCountdown(state.retryAt);
  const { phase, attempt } = state;
  if (phase === "live" || phase === "silent") return null;
  const common = {
    name,
    detail,
    onClose: onClose ?? (false as const),
    // Whatever was there stays readable behind the card.
    overlay: state.size !== null,
  };
  if (phase === "closed") {
    return (
      <ConnectionScreen
        {...common}
        status="disconnected"
        unavailable={{
          title:
            state.reason?.code === "closed"
              ? t("screen.closed")
              : t("screen.noAccess"),
          hint: reason,
        }}
      />
    );
  }
  if (phase === "lost" && state.reason?.code !== "starting") {
    const waits = state.retryAt !== null;
    const trying = !waits && attempt <= MOST_ATTEMPTS;
    return (
      <ConnectionScreen
        {...common}
        status={waits ? "error" : trying ? "connecting" : "disconnected"}
        disconnectedMessage={t("screen.lost")}
        errorDetail={reason}
        attempt={attempt}
        maxAttempts={MOST_ATTEMPTS}
        nextRetryInMs={nextRetryInMs}
        onManualRetry={() => session.again()}
      />
    );
  }
  return (
    <ConnectionScreen
      {...common}
      status="connecting"
      message={
        phase === "lost"
          ? t("screen.reason.starting")
          : phase === "waiting"
            ? t("screen.waiting")
            : undefined
      }
      attempt={attempt}
      maxAttempts={MOST_ATTEMPTS}
    />
  );
}

/** A line over the live picture: it is old, or somebody else is in control. */
export function ScreenNote({
  session,
  state,
  onControl,
}: {
  session: ScreenSession;
  state: ScreenState;
  onControl: () => void;
}) {
  const { t } = useTranslation();
  const { phase, control, mayControl, mustAsk, by, taken, people } = state;
  if (phase === "silent") {
    return (
      <Note>
        <AlertIcon />
        <span role="status">{t("screen.silent")}</span>
      </Note>
    );
  }
  if (phase !== "live") return null;
  const asker = people.find(({ asks, you }) => asks && !you);
  if (asker && (control || (mayControl && !mustAsk))) {
    return (
      <Note>
        <PersonIcon />
        <span role="status" className="min-w-0 truncate">
          {t("screen.asks", { name: asker.name })}
        </span>
        <Button onClick={() => session.answer(asker.id, true)}>
          {t("screen.give")}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            session.answer(asker.id, false);
            onControl();
          }}
        >
          {t("screen.refuse")}
        </Button>
      </Note>
    );
  }
  if (control) return null;
  const me = people.find(({ you }) => you);
  const asked = me?.asks;
  if (asked && by !== null) {
    return (
      <Note>
        <ClockIcon />
        <span role="status" className="min-w-0 truncate">
          {t("screen.asked", { name: by })}
        </span>
        <Button onClick={() => session.giveControl()}>
          {t("common.cancel")}
        </Button>
      </Note>
    );
  }
  return (
    <Note>
      <EyeIcon />
      <span role="status" className="min-w-0 truncate">
        {by === null
          ? t("screen.watching")
          : me?.control
            ? t("screen.yourOther")
            : taken
              ? t("screen.taken", { name: by })
              : t("screen.someone", { name: by })}
      </span>
      {mayControl && (
        <Button
          onClick={() => {
            session.takeControl();
            onControl();
          }}
        >
          {by === null
            ? t("screen.takeControl")
            : mustAsk
              ? t("screen.ask")
              : t("screen.takeOver")}
        </Button>
      )}
    </Note>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center p-2">
      <ActionRow
        floating
        role="group"
        className="pointer-events-auto [&>svg]:shrink-0"
      >
        {children}
      </ActionRow>
    </div>
  );
}
