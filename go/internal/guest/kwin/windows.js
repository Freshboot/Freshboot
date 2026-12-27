// KWin runs this once for every look at the windows. DESTINATION and TOKEN are
// put in front by the helper.
const windows = workspace
  .windowList()
  .filter(
    (window) =>
      window.managed !== false &&
      !window.deleted &&
      (window.normalWindow ||
        window.dialog ||
        window.utility ||
        window.splash) &&
      // The desktop itself, and the bridge for sharing the screen with X11
      // programs, which has a window that nobody sees.
      window.resourceClass != "plasmashell" &&
      window.resourceClass != "xwaylandvideobridge",
  )
  .map((window) => ({
    id: String(window.internalId),
    title: String(window.caption),
    program: String(window.resourceClass),
    process: window.pid > 0 ? window.pid : 0,
    width: Math.round(window.width),
    height: Math.round(window.height),
    visible: !window.minimized && !window.hidden,
  }));
callDBus(
  DESTINATION,
  "/site/freshboot/Helper",
  "site.freshboot.Helper",
  "Report",
  TOKEN,
  JSON.stringify(windows),
);
