import { useTranslation } from "react-i18next";
import { useTheme } from "@/components/use-theme";
import { TriangleDownIcon } from "@/components/icons";
import { brandMarkUrl } from "@/theme/brand-mark";
import { TOKENS_BY_NAME } from "@/theme/tokens";
import { cn } from "@/lib/utils";

/** The dark page color, the tile the mark sits on in every theme. */
const TILE = String(TOKENS_BY_NAME.get("content")!.dark);

/** The Freshboot mark, in the picked accent. */
export function BrandLogo({ className }: { className?: string }) {
  const { t } = useTranslation();
  const { accent } = useTheme();
  return (
    <img
      alt={t("app.name")}
      src={accent ? brandMarkUrl(TILE, accent) : "/icon.svg"}
      className={cn("size-control object-contain", className)}
    />
  );
}

/** The logo itself opens the page menu. */
export function BrandMenuButton({
  className,
  ...props
}: React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "group relative inline-flex size-control shrink-0 items-center justify-center rounded-control focus-visible:ring-1 focus-visible:ring-focus pointer-coarse:size-touch",
        className,
      )}
      {...props}
    >
      <span className="relative size-control shrink-0">
        <BrandLogo className="group-hover:opacity-75 group-active:opacity-60 group-aria-expanded:opacity-60" />
        <TriangleDownIcon
          aria-hidden
          className="pointer-events-none absolute -bottom-1 -inset-e-1 size-icon text-fg"
        />
      </span>
    </button>
  );
}
