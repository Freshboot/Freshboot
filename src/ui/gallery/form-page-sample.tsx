import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/button";
import { Checkbox } from "@/components/checkbox";
import { FormPage } from "@/components/form-page";
import { ErrorLine, FormRow } from "@/components/form-row";
import { Input } from "@/components/input";
import {
  AdvancedBlock,
  SectionCard,
  SectionColumns,
} from "@/components/section-card";

/** The form page every add and edit form uses: action row on top. */
export function FormPageSample() {
  const [tried, setTried] = React.useState(false);
  const [name, setName] = React.useState("");
  const error = tried && !name ? "A name is required." : undefined;
  return (
    <div className="flex h-dialog flex-col overflow-hidden rounded-card line-box">
      <FormPage
        title="Add app"
        actions={
          <>
            <Button variant="primary" onClick={() => setTried(true)}>
              Save and test
            </Button>
            <Button onClick={() => setTried(true)}>Save</Button>
            <Button disabled={!name}>Check</Button>
          </>
        }
        status={error && <ErrorLine>Fix 1 problem to save</ErrorLine>}
        end={
          <Button variant="ghost" onClick={() => toast("Cancel")}>
            Cancel
          </Button>
        }
      >
        <SectionColumns
          side={
            <SectionCard title="Systems">
              <label className="flex items-center gap-2 text-normal">
                <Checkbox defaultChecked />
                Windows 11
              </label>
              <label className="flex items-center gap-2 text-normal">
                <Checkbox />
                Ubuntu 24.04
              </label>
            </SectionCard>
          }
        >
          <SectionCard title="App">
            <FormRow label="Name" error={error}>
              <Input
                aria-label="Name"
                placeholder="My app"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </FormRow>
            <FormRow label="Keep builds">
              <Input className="w-short-field" defaultValue="20" />
            </FormRow>
          </SectionCard>
          <SectionCard title="Installing">
            <FormRow label="Command">
              <Input placeholder="msiexec /i app.msi /qn" />
            </FormRow>
            <AdvancedBlock title="Advanced">
              <FormRow label="Time limit">
                <Input className="w-short-field" defaultValue="600" />
              </FormRow>
            </AdvancedBlock>
          </SectionCard>
        </SectionColumns>
      </FormPage>
    </div>
  );
}
