import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { SectionCard } from "@/components/section-card";
import { atLeast, refreshSession, useMe } from "@/data/session";
import { ask } from "@/lib/api";
import { DraftField } from "@/settings/DraftField";
import { GitHubTokenCard } from "@/settings/GitHubTokenCard";
import { attempt } from "@/settings/save";
import { User } from "@/types/accounts";

export function ProfileSettings() {
  const { t } = useTranslation();
  const me = useMe();
  const { user, via } = me;
  return (
    <>
      <SectionCard title={t("settings.sections.profile")}>
        <FormRow label={t("auth.username")}>
          <p className="min-w-0 truncate">{user.username}</p>
        </FormRow>
        <FormRow label={t("people.role")} hint={t(`roles.hint.${user.role}`)}>
          <p>{t(`roles.name.${user.role}`)}</p>
        </FormRow>
        {via !== "dev" && (
          <FormRow
            label={t("auth.email")}
            hint={t("settings.profile.emailHint")}
          >
            <DraftField
              type="email"
              value={user.email ?? ""}
              onSave={async (email) => {
                const done = await attempt(t, () =>
                  ask("PATCH", "/me", { email: email.trim() || null }, User),
                );
                if (done) await refreshSession();
                return done;
              }}
            />
          </FormRow>
        )}
      </SectionCard>
      {atLeast(me.role, "member") && <GitHubTokenCard />}
    </>
  );
}
