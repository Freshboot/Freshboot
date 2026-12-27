import * as React from "react";
import { EyeClosedIcon, EyeIcon } from "@/components/icons";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/input";
import { cn } from "@/lib/utils";

type PasswordInputProps = React.InputHTMLAttributes<HTMLInputElement>;

export const PasswordInput = React.forwardRef<
  HTMLInputElement,
  PasswordInputProps
>(({ className, ...props }, ref) => {
  const { t } = useTranslation();
  const [showPassword, setShowPassword] = React.useState(false);

  return (
    <div className="relative w-full">
      <Input
        ref={ref}
        type={showPassword ? "text" : "password"}
        className={cn("h-control", "pe-action-row", className)}
        // A form that holds a secret for something else must not be filled in
        // with the saved sign in.
        autoComplete="new-password"
        {...props}
      />
      <div className="absolute inset-e-1 top-1/2 flex -translate-y-1/2 items-center">
        <button
          type="button"
          onClick={() => setShowPassword((prev) => !prev)}
          className="flex size-6 items-center justify-center rounded-control text-fg-dim hover:text-fg"
          aria-label={
            showPassword ? t("common.hidePassword") : t("common.showPassword")
          }
        >
          {showPassword ? (
            <EyeClosedIcon className="size-icon" />
          ) : (
            <EyeIcon className="size-icon" />
          )}
        </button>
      </div>
    </div>
  );
});

PasswordInput.displayName = "PasswordInput";
