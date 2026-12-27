/**
 * Makes every logo file in public/ and .github/social.png from one drawing,
 * src/ui/theme/brand-mark.ts. Running it again changes nothing.
 *   node scripts/generate-icons.mjs
 */
import sharp from "sharp";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { brandMarkSvg } from "../src/ui/theme/brand-mark.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(root, "public");
const iconsDir = join(publicDir, "icons");
const githubDir = join(root, ".github");

const BG = "#1e1f22";
const ACCENT = "#3574f0";
const TAGLINE = "#8c8d93";

const logoSvg = (options) =>
  brandMarkSvg({ bg: BG, accent: ACCENT, ...options });
const toPng = (image) => image.png({ compressionLevel: 9 }).toBuffer();
const render = (size, radius = 225) =>
  toPng(
    sharp(Buffer.from(logoSvg({ radius, small: size < 32 }))).resize(
      size,
      size,
    ),
  );

mkdirSync(iconsDir, { recursive: true });
mkdirSync(githubDir, { recursive: true });

writeFileSync(join(publicDir, "icon.svg"), logoSvg());
writeFileSync(join(publicDir, "icon-square.svg"), logoSvg({ radius: 0 }));
writeFileSync(join(publicDir, "icon.png"), await render(512));

const faviconSizes = [16, 32, 48];
writeFileSync(
  join(publicDir, "favicon.ico"),
  buildIco(
    await Promise.all(faviconSizes.map((size) => render(size))),
    faviconSizes,
  ),
);

// Apple cuts its own corners, so this one is square.
writeFileSync(join(publicDir, "apple-touch-icon.png"), await render(180, 0));

for (const size of [192, 512]) {
  writeFileSync(join(iconsDir, `${size}x${size}.png`), await render(size));
  // Phones may cut a maskable icon to a circle, so the mark gets a margin.
  const inner = 2 * Math.round(size * 0.45);
  const margin = (size - inner) / 2;
  const maskable = sharp(await render(inner, 0)).extend({
    top: margin,
    bottom: margin,
    left: margin,
    right: margin,
    background: BG,
  });
  writeFileSync(
    join(iconsDir, `maskable-${size}x${size}.png`),
    await toPng(maskable),
  );
}

writeFileSync(join(publicDir, "banner.png"), await banner(2560, 1440));
writeFileSync(join(githubDir, "social.png"), await banner(1280, 640));

/**
 * Logo, name and tagline on the plain background, drawn 2560 wide. The text
 * is Open Sans saved as outlines, so no font is needed to run this.
 */
async function banner(width, height) {
  const { wordmark, tagline } = JSON.parse(
    readFileSync(join(root, "scripts/banner-text.json"), "utf8"),
  );
  const viewHeight = (2560 * height) / width;
  const logo = 256;
  // The tile is invisible here, so center what shows: 640 of 1024 units.
  const ink = (logo * 640) / 1024;
  const gap = 64;
  const left = (2560 - ink - gap - wordmark.width) / 2;
  const middle = viewHeight / 2;
  const mark = logoSvg({ radius: 0 }).replace(
    'width="1024" height="1024"',
    `x="${left - (logo - ink) / 2}" y="${middle - 199}" width="${logo}" height="${logo}"`,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 2560 ${viewHeight}">
<rect width="2560" height="${viewHeight}" fill="${BG}"/>
${mark}
<path transform="translate(${left + ink + gap} ${middle - 14})" d="${wordmark.path}" fill="#ffffff"/>
<path transform="translate(${(2560 - tagline.width) / 2} ${middle + 175})" d="${tagline.path}" fill="${TAGLINE}"/>
</svg>`;
  return toPng(sharp(Buffer.from(svg)).removeAlpha());
}

function buildIco(pngBuffers, sizes) {
  const header = Buffer.alloc(6 + pngBuffers.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngBuffers.length, 4);
  let offset = header.length;
  pngBuffers.forEach((png, i) => {
    const entry = 6 + i * 16;
    header.writeUInt8(sizes[i], entry);
    header.writeUInt8(sizes[i], entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...pngBuffers]);
}
