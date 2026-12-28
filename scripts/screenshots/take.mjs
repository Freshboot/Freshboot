// Takes a picture of a page in both looks at double density, as WebP.
import fs from "node:fs";
import path from "node:path";

/** WebP made by the browser itself, so nothing has to be installed. */
async function toWebp(page, png) {
  const url = await page.evaluate(
    async (from) => {
      const image = new Image();
      image.src = from;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d").drawImage(image, 0, 0);
      return canvas.toDataURL("image/webp", 0.86);
    },
    `data:image/png;base64,${png.toString("base64")}`,
  );
  return Buffer.from(url.split(",")[1], "base64");
}

/** Gives a function that saves <name>-dark.webp and <name>-light.webp. */
export async function taker(browser, out) {
  fs.mkdirSync(out, { recursive: true });
  // Its own page, since the rules of the app allow no pictures from elsewhere.
  const maker = await browser.newPage();
  return async (page, name) => {
    for (const colorScheme of ["dark", "light"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(600);
      const webp = await toWebp(maker, await page.screenshot());
      const file = path.join(out, `${name}-${colorScheme}.webp`);
      fs.writeFileSync(file, webp);
      console.log(`${file} ${Math.round(webp.length / 1024)} kB`);
    }
  };
}
