// Tabs through a page with no mouse. Every stop must be in view, not under
// another part (WCAG 2.4.11), and show its focus.

/** What has the focus, and what is wrong with how it shows. */
function look() {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const name = (
    el.getAttribute("aria-label") ||
    el.labels?.[0]?.textContent ||
    el.getAttribute("placeholder") ||
    el.textContent ||
    el.tagName
  )
    .trim()
    .slice(0, 60);
  const faults = [];
  const seenBefore = el.hasAttribute("data-a11y-seen");
  el.setAttribute("data-a11y-seen", "");
  const box = el.getBoundingClientRect();
  // Screen reader only targets have nothing to see.
  if (box.width < 3 || box.height < 3) return { name, faults, seenBefore };
  const points = [
    [box.left + box.width / 2, box.top + box.height / 2],
    [box.left + 3, box.top + 3],
    [box.right - 3, box.bottom - 3],
  ];
  const seen = points.some(([x, y]) => {
    const top = document.elementFromPoint(x, y);
    // A message goes away by itself or with its close button.
    if (top?.closest("[data-sonner-toaster]")) return true;
    return top && (el.contains(top) || top.contains(el));
  });
  if (!seen) faults.push("is hidden behind something");
  const style = getComputedStyle(el);
  const ring =
    (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
    style.boxShadow !== "none" ||
    el.matches("input, textarea, [contenteditable], [tabindex='-1']");
  if (!ring) faults.push("does not show its focus");
  return { name, faults, seenBefore };
}

/** Tabs until the focus comes back around, and lists what is wrong. */
export async function walkFocus(page, most = 5000) {
  const faults = new Set();
  let stops = 0;
  let again = 0;
  // A few repeats in a row mean the focus went all the way around.
  for (let i = 0; i < most && again < 5; i++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(look);
    if (!at) continue;
    if (at.seenBefore) {
      again += 1;
      continue;
    }
    again = 0;
    stops += 1;
    for (const fault of at.faults) faults.add(`"${at.name}" ${fault}`);
  }
  if (!stops) faults.add("Tab reaches nothing");
  else if (again < 5)
    faults.add(`Tab never came back around in ${most} presses`);
  return { stops, faults: [...faults] };
}
