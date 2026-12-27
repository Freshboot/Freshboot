import DOCS_PAGES from "./docs-pages.json";

const DOCS_URL = "https://docs.freshboot.site";

export type DocsPage = keyof typeof DOCS_PAGES;

/** Full URL of a docs page. */
export function docsUrl(page: DocsPage = "home"): string {
  return `${DOCS_URL}/${DOCS_PAGES[page]}`;
}
