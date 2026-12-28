# UI Parts

Copied from Termix commit f616b9cacf17906c8dbc37fcbe1e2f84f096d2c8. They're kept close to the originals so fixes from there are easy to bring over.

Every Freshboot screen is built from these. Run `npm run dev` and open `http://localhost:5190/?gallery` to see all of them in every state, in dark, light, every preset and a stress theme. There's a theme editor there too for trying values. The gallery is only in the build for the browser tests.

## Values

- All colors, lines, corners, spacing, sizes, fonts and shadows come from `src/ui/theme/tokens.ts`, don't write raw values anywhere else. `node scripts/generate-theme-css.mjs` turns the tokens into `src/ui/theme/tokens.css`.
- Tailwind's own scales are turned off, so `p-3`, `h-row`, `rounded-control` and `bg-content` mean our token values.
- Spacing steps are 4, 8, 12, 16 and 24 (`1`, `2`, `3`, `4`, `6`).
- Default sizes: tool row 38, action row 40, table head and rows 30, controls 28, status bar 24, sidebar 250, side list 320, list 220, icons 16, touch targets 44 on a phone.
- Type: system font, plus one monospace for code, logs, paths and ids. Sentence case, no all caps.
- Icons: Octicons from `icons.ts`, one icon per meaning. Put it in that list before you use it.
- Themes: Dark, Light and the presets in `src/ui/theme/presets/`. Every preset has to pass the contrast check in `src/ui/theme/contrast.ts`. See any of them with `?gallery&look=<preset id>`.

## Corners

- `rounded-control`: buttons, inputs, search boxes, selects, text areas, switches, sliders and their handles, menu items, tool and tab pills. In a button group only the first and last one get rounded outer corners.
- `rounded-card`: menus, popovers, dialogs, toasts, tooltips, cards, section cards, and any box inside content (lists in a box, previews, log blocks, the Advanced block).
- `rounded-pill`: badges, state pills, counts and tags.
- Square: only stuff that goes edge to edge in the window. Sidebar, tab bar, tool row, action row, status bar, split panes, side list, a table or list that fills its pane, and table and list rows.

## Lines and Backgrounds

- Where two areas touch there's exactly one line, in the line color and width. `Pane` draws it on its top or start side (`edge`), tables and lists draw their own rows, cards draw their own box. Nothing else sets a border and nothing gets boxed twice.
- The only other border colors are focus, error and the active tab's accent.
- Two areas: frame (tab bar, sidebar, status bar) and content (everything else). Pick with `area` on `Pane`. Rows and toolbars are separated by lines, never by a shade.
- Cards and section cards use the frame color with a line around. The Advanced block inside a section card uses the content color.
- Inputs, search boxes, selects and text areas use `bg-field`, which looks different from every area under it.
- Menus, dialogs and toasts float: frame color, line all around, and they're the only things with a shadow.
- Hover, normal buttons and folder bars use the hover color. Selected rows use the selected color. A hover fills its own area and never covers the lines around it.

## Layouts

Every screen is one of these five from `layouts/layouts.tsx`:

- `FullLayout`: content fills the area. Machine screens, logs and viewers.
- `TableLayout`: one action row, then a table edge to edge.
- `ListDetailLayout`: list on the left, the item on the right as section cards. On a phone the item is a sub page.
- `CardsLayout`: one action row, then cards in a grid.
- `ShortFormLayout`: one narrow column in the middle. Sign in and first run.

On top of those only `SideList`, menus, small dialogs, confirms and toasts. No page titles.

## Keyboard and Screen Readers

- Every field and icon button needs a name. A control in a `FormRow` takes the row's label, an `IconButton` takes `label`. The lint rule `a11y/control-name` fails if one doesn't have a name. A placeholder doesn't count.
- A list, tree, grid or tab row is one Tab stop. Arrow keys, Home and End move inside it (`moveBetweenTabs`).
- Anything that grabs every key (machine screen, terminal) sets `data-takes-keys`, and you get out with Ctrl+Shift+F6 (`isLeaveKey` in `machine-screen/keyboard.ts`).
- Every drag also has a menu item or a key that does the same.
- Focus shows with the kit's token look, is never hidden under a bar, and goes back where it was when a float closes.
- `role="status"` for a result people are waiting on, `role="alert"` for errors. Never for a percent or a live number.

## Cards

- A `Card` has one header: icon and title once, actions on the right. Then the body, and maybe a footer stuck to the bottom. Never another box inside it.
- Search and filters for a card go in its `toolbar` row. Header buttons go in the `card-head` row.

- `ChoiceCard` is a card that works as a checkbox, for picking one or more of a few things like systems. If one can't be picked it says why, don't hide it.

## Forms and Settings

- Each group of fields is a `SectionCard`: a header row with the title and maybe actions on the right, then rows.
- Each row is a `FormRow`: fixed label column (`form-label`) with the field next to it. On a phone the label goes above.
- Advanced fields go in their own block (`AdvancedBlock`) in the same card, full width with its own background. Never indented.
- Add and edit forms are a `FormPage`: action row on top (title, main action first, then the others, Cancel last), then the scrolling cards. Small forms inside a card end with `FormActions`.

## Sub Pages

- Editors, share and other pages opened from a screen open inside their page with `InlineView` or `SubPage` (`sub-page.tsx`): header row with Back, title and actions on the right. Escape and the browser back button go back.
- Nothing covers the sidebar or the frame.

## One of Each

- `Select` (`select.tsx`) is the only select, it gets a search once there's more than 8 options. `SearchBox` is the only search input. `ButtonGroup` (`button.tsx`) is both the segmented choice and the joined buttons.
- `List`, `ListGroup` and `ListRow` (`list.tsx`) are the only list rows. `Table` is the only table.
- `ConnectionScreen` (`connection/`) is the only connecting, failed and dropped screen.
- `EmptyState` for every empty view, with one main action. `Slider` shows its value with `valueText`, and places on it with `marks`.
- `Tree` (`tree.tsx`) is the only tree. `FindBox` (`find-box.tsx`) is the only box that searches across the app.
- `SecretDialog` shows a link or key you can't see again. `SystemIcon` is a system's icon in a row.
- `ToolTab` is a tool pill, `BarTab` a window tab (`frame-kit.tsx`). `BarMenu` is every menu that opens up from the bottom bar. `Facts` shows label and value pairs.
- `DeviceFrame` (`device-frame.tsx`) is the phone or tablet body around its screen.
- `OsLogo` (`os-logo.tsx`) is a system's logo, `BrandLogo` is the Freshboot one.

## Buttons, Links and Menus

- One main button per screen. At most two ways to do a thing.
- One add button (`AddButton`): icon and text in an action row, just the icon with a tooltip in a tight header. Always the same icon.
- Docs links are the small help button (`DocsLink`) in the action row or a section header, never loose text. Pages are listed in `lib/docs-pages.json`.
- Row actions are always visible. Every row has a right click menu with the same items as its row menu button.
- All menus share `menu-styles.ts`. If any item has an icon, every item keeps the icon column so labels line up.

## Motion

Nothing animates. Menus, dialogs, tabs, tooltips and hover colors just appear and disappear. Only spinners, progress bars, live data and things you're dragging move. With reduced motion on, the spinner becomes text.

- Every click shows something within 100 ms, either the result or a busy state on the thing you clicked.
- No spinner for stuff that finishes in under 300 ms (`useDelayedBusy`, `LoadingState`).
- Small changes show right away and go back with a message if the server says no. Deletes and anything that happens to a machine or host stay busy until it actually happened.

## Other Rules

- No setting without a reason. A setting for a turned off feature isn't shown.
- On a phone nothing is hover only, and touch targets are at least 44.
- Shortcuts never take keys that a browser or a machine screen uses.
- All text goes through `t()` with keys in `src/ui/locales/en.json`.

## Checks

- `node scripts/check-ui-drift.cjs` (part of `npm run lint`) fails on raw values, default scales, arbitrary values, uppercase, Lucide, borders and shadows outside this folder, left and right classes, and any animation. Only paths in its `EXEMPT` list are skipped.
- `node scripts/check-borders.mjs --url <page> --scroll` reads what a page actually draws and fails on a wrong line color or width, double lines, gaps at corners, missing lines, wrong backgrounds, square corners on boxed parts, floats and filled controls, fields on the color under them, and menu labels that don't line up. `--gallery <dev url>` runs the whole gallery, `--app` every screen of the built app, `--self-test` checks the checker.
- `npm run test:a11y` (after both builds) runs axe-core on the app and the gallery, then goes through the gallery with just Tab. If something isn't really a problem put it in `scripts/a11y/exceptions.json` with a reason.
- Some rules don't have a tool and get checked in review: how the add button looks, where docs links go, sub pages staying in their tab, one header per card, hover staying inside its area and the section card form layout.
