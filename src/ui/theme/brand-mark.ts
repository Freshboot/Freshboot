/**
 * The Freshboot mark: a screen with a power symbol.
 * scripts/generate-icons.mjs draws every logo file from it, and the app can
 * draw the sidebar logo and the favicon from it in the chosen accent.
 * No imports, so the icon script can load it straight from Node.
 */
export function brandMarkSvg({
  bg,
  accent,
  radius = 225,
  small = false,
}: {
  bg: string;
  accent: string;
  /** Corner radius on the 1024 grid; 0 for the square app icons. */
  radius?: number;
  /** Simpler shapes that sit on whole pixels at 16 px. For sizes under 32. */
  small?: boolean;
}): string {
  const shapes = small
    ? `<rect x="160" y="160" width="704" height="576" rx="32" fill="none" stroke="#ffffff" stroke-width="64"/>
  <path d="M448 768H576V832H704V896H320V832H448Z" fill="#ffffff"/>
  <path d="M320 320H384V576H640V320H704V576L640 640H384L320 576ZM448 256H576V448H448Z" fill="${accent}"/>`
    : `<rect x="224" y="224" width="576" height="416" rx="36" fill="none" stroke="#ffffff" stroke-width="64"/>
  <rect x="464" y="664" width="96" height="80" fill="#ffffff"/>
  <rect x="352" y="736" width="320" height="64" rx="32" fill="#ffffff"/>
  <path d="M595.2 357.1A112 112 0 1 1 428.8 357.1M512 288V440" fill="none" stroke="${accent}" stroke-width="64"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024"${radius ? ` rx="${radius}"` : ""} fill="${bg}"/>
  ${shapes}
</svg>
`;
}

/** The rounded mark as an image URL, for an img or a favicon link. */
export function brandMarkUrl(bg: string, accent: string): string {
  return `data:image/svg+xml,${encodeURIComponent(brandMarkSvg({ bg, accent }))}`;
}
