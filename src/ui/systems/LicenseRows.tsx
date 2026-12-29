import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "@/components/checkbox";
import { formatDate } from "@/lib/format";
import type { AcceptedLicense } from "@/types/systems";
import type { SystemOffer } from "@/types/tests";
import { isKnown, LICENSES, licensesOf } from "./licenses";

function LicenseRow({
  license,
  note,
  accepted,
  checked,
  onChange,
}: {
  license: string;
  /** What the systems say about it. */
  note?: string;
  accepted?: AcceptedLicense;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const known = isKnown(license) ? license : null;
  return (
    <div className="flex flex-col gap-1">
      {note && <p className="text-fg-dim">{note}</p>}
      {known && (
        <p>
          {t(`license.${known}.text`)}{" "}
          <a
            href={LICENSES[known]}
            target="_blank"
            rel="noreferrer"
            className="text-link underline"
          >
            {t(`license.${known}.link`)}
          </a>
        </p>
      )}
      {accepted ? (
        <p className="text-small text-fg-dim">
          {t("license.accepted", {
            name: accepted.by,
            date: formatDate(accepted.at),
          })}
        </p>
      ) : (
        <div className="flex items-center gap-2">
          <Checkbox
            id={id}
            checked={checked}
            onCheckedChange={(on) => onChange(on === true)}
          />
          <label htmlFor={id}>
            {known
              ? t(`license.${known}.accept`)
              : t("license.acceptOther", { license })}
          </label>
        </div>
      )}
    </div>
  );
}

/**
 * The license step of a build: what has to be accepted once, and who did it
 * when somebody already has.
 */
export function LicenseRows({
  systems,
  accepted,
  checked,
  onChange,
}: {
  systems: SystemOffer[];
  accepted: AcceptedLicense[];
  checked: ReadonlySet<string>;
  onChange: (checked: ReadonlySet<string>) => void;
}) {
  return licensesOf(systems).map((license) => (
    <LicenseRow
      key={license}
      license={license}
      note={
        systems.find(
          (system) => system.licenses.includes(license) && system.note,
        )?.note
      }
      accepted={accepted.find((one) => one.license === license)}
      checked={checked.has(license)}
      onChange={(on) => {
        const next = new Set(checked);
        if (on) next.add(license);
        else next.delete(license);
        onChange(next);
      }}
    />
  ));
}
