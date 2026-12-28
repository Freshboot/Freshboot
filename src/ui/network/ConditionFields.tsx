import { useTranslation } from "react-i18next";
import { FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import { ownFields, type OwnValues } from "./conditions";

/** Own values for a connection. An empty one means no limit. */
export function ConditionFields({
  values,
  onChange,
}: {
  values: OwnValues;
  onChange: (values: OwnValues) => void;
}) {
  const { t } = useTranslation();
  return ownFields.map((field) => (
    <FormRow key={field} label={t(`network.fields.${field}`)}>
      <Input
        type="number"
        min={0}
        inputMode="numeric"
        placeholder={t("network.noLimit")}
        value={values[field]}
        onChange={(event) =>
          onChange({ ...values, [field]: event.target.value })
        }
      />
    </FormRow>
  ));
}
