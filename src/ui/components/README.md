# UI parts

Copied from Termix commit f616b9cacf17906c8dbc37fcbe1e2f84f096d2c8. The files are kept close to the originals, so
later fixes there are easy to bring over.

The parts every Freshboot screen is built from. Run `npm run dev` and open `http://localhost:5190/?gallery` to see
each one in every state, in dark, light, every preset and a stress theme, with a theme editor to try values. The
gallery is only in the build for the browser tests.

## Values

- Every color, line, corner, spacing step, size, font and shadow comes from `src/ui/theme/tokens.ts`. Don't write a
  raw value anywhere else. `node scripts/generate-theme-css.mjs` turns the tokens into `src/ui/theme/tokens.css`.
- Tailwind's own scales are off, so classes like `p-3`, `h-row`, `rounded-control` and `bg-content` mean token values.
- Spacing steps are 4, 8, 12, 16 and 24 (`1`, `2`, `3`, `4`, `6`).
- Default sizes: tool row 38, action row 40, table head and rows 30, controls 28, status bar 24, sidebar 250, side
  list 320, list 220, icons 16, touch targets 44 on a phone.
- Type: the system font, one monospace for code, logs, paths and ids. Sentence case, no all caps.
- Icons: Octicons from `icons.ts`, one icon per meaning. Add an icon to that list before using it.
- Themes: Dark and Light plus the presets in `src/ui/theme/presets/`. Every preset has to pass the contrast check in
  `src/ui/theme/contrast.ts`. The gallery shows any of them with `?gallery&look=<preset id>`.

## Corners

- Rounded with `rounded-control`: buttons, inputs, search boxes, selects, text areas, switches, sliders and their
  handles, menu items, tool and tab pills. In a button group the first and last item round their outer corners.
- Rounded with `rounded-card`: menus, popovers, dialogs, toasts, tooltips, cards, section cards, and every box inside
  content (lists in a box, previews, log blocks, the Advanced block).
- Rounded with `rounded-pill`: badges, state pills, counts and tags.
- Square: only parts that run edge to edge in the window. Sidebar, tab bar, tool row, action row, status bar, split
  panes, the side list, a table or list that fills its pane, and table and list rows.

## Lines and backgrounds

- Where two areas meet there is exactly one line, in the line color and width. `Pane` draws it on its top or start
  side (`edge`), the table and list draw their own rows, cards draw their own box. Nothing else sets a border, and
  nothing is boxed twice.
- The only other border colors are focus, error and the active tab's accent.
- Two areas: frame (tab bar, sidebar, status bar) and content (everything else). Say which with `area` on `Pane`.
  Rows and toolbars are told apart by lines, never by a shade.
- Cards and section cards use the frame color with a line around them. The Advanced block inside a section card uses
  the content color.
- Inputs, search boxes, selects and text areas use `bg-field`, which differs from every area under it.
- Menus, dialogs and toasts float: frame color, a line all around, and the only parts with a shadow.
- Hover, normal buttons and folder bars use the hover color. Selected rows use the selected color. A hover fills its
  own area and never covers the lines around it.

## Layouts

Every screen is one of five, from `layouts/layouts.tsx`:

- `FullLayout`: content fills the area. A machine's screen, logs and viewers.
- `TableLayout`: one action row, then a table edge to edge.
- `ListDetailLayout`: a list at the left, the item at the right as section cards. On a phone the item is a sub page.
- `CardsLayout`: one action row, then cards in a grid.
- `ShortFormLayout`: one narrow centered column. Sign in and first run.

On top of those only: `SideList`, menus, small dialogs, confirms and toasts. No page titles.

## Keyboard and screen readers

- Every field and icon button has a name. A control in a `FormRow` takes the label of its row, an `IconButton` takes
  `label`. The lint rule `a11y/control-name` fails on one without a name. A placeholder is not a name.
- A list, tree, grid or tab row is one Tab stop. Arrow keys, Home and End move inside it (`moveBetweenTabs`).
- A part that takes every key (a machine's screen, a terminal) sets `data-takes-keys` and is left with Ctrl+Shift+F6
  (`isLeaveKey` in `machine-screen/keyboard.ts`).
- Every drag has a menu item or a key that does the same.
- Focus shows with a token look from the kit, is never under a bar, and goes back where it was when a float closes.
- `role="status"` for a result people wait for, `role="alert"` for an error. Never for a percent or a live number.

## Cards

- `Card` has one header: icon and title once, actions at the right. Then the body, and an optional footer pinned to
  the bottom. Never a second box inside it.
- A card's search and filters go in its `toolbar` row. Header buttons sit in the `card-head` row.

- `ChoiceCard` is a card that is a checkbox, for picking one or more of a few things, like systems. One that can't be
  picked says why instead of being hidden.

## Forms and settings

- Each group of fields is a `SectionCard`: a header row with the title and optional actions at the right, then rows.
- Each row is a `FormRow`: a fixed label column (`form-label`) and the field beside it. On a phone the label goes
  above the field.
- Advanced fields go in their own block (`AdvancedBlock`) inside the same card, full width with its own background.
  Never indented.
- Add and edit forms are a `FormPage`: an action row on top (title, main action first, then the others, Cancel at the
  end), then the scrolling cards. Small forms inside a card end with `FormActions`.

## Sub pages

- Editors, share and other pages opened from a screen open inside their page with `InlineView` or `SubPage`
  (`sub-page.tsx`): a header row with Back, the title and actions at the right. Escape and the browser back button go
  back.
- Nothing covers the sidebar or the frame.

## One of each

- `Select` (`select.tsx`) is the only select, searchable once it has more than 8 options. `SearchBox` is the only
  search input. `ButtonGroup` (`button.tsx`) is both the segmented choice and the joined buttons.
- `List`, `ListGroup` and `ListRow` (`list.tsx`) are the only list rows. `Table` is the only table.
- `ConnectionScreen` (`connection/`) is the only connecting, failed and dropped screen.
- `EmptyState` for every empty view, with one main action. `Slider` shows its value with `valueText`, and places on it
  with `marks`.
- `Tree` (`tree.tsx`) is the only tree. `FindBox` (`find-box.tsx`) is the only box that finds things across the app.
- `SecretDialog` shows a link or key that can't be shown again. `SystemIcon` is the icon of a system in a row.
- `ToolTab` is a tool pill, `BarTab` a window tab (`frame-kit.tsx`). `BarMenu` is every menu that opens up from the
  bottom bar. `Facts` shows label and value pairs.
- `DeviceFrame` (`device-frame.tsx`) is the body of a phone or tablet around its screen.
- `OsLogo` (`os-logo.tsx`) is the logo of a system, `BrandLogo` the Freshboot mark.

## Buttons, links and menus

- One main button per screen. At most two ways to do a thing.
- One add button (`AddButton`): icon and text in an action row, icon only with a tooltip in a tight header. Always the
  same icon.
- Docs links are the small help button (`DocsLink`) in the action row or a section header, never loose text. Pages are
  listed in `lib/docs-pages.json`.
- Row actions are always visible. Every row has a right click menu with the same items as its row menu button.
- All menus share `menu-styles.ts`. When any item has an icon, every item keeps the icon column so the labels line up.

## Motion

Nothing animates. Menus, dialogs, tabs, tooltips and hover colors appear and go at once. Only the spinner, progress
bars, live data and things being dragged move. With reduced motion on, the spinner becomes text.

- Every click shows something within 100 ms, the result or a busy state on what was clicked.
- No spinner for things done in under 300 ms (`useDelayedBusy`, `LoadingState`).
- Small changes show at once and go back with a message if the server says no. Deletes and anything that happens to a
  machine or a host show busy until it really happened.

## Other rules

- No setting without a reason. A setting whose feature is off is not shown.
- On a phone nothing is hover only, and touch targets are at least 44.
- Shortcuts never take keys a browser or a machine's screen uses.
- All text goes through `t()` with keys in `src/ui/locales/en.json`.

## Checks

- `node scripts/check-ui-drift.cjs` (in `npm run lint`) fails on raw values, default scales, arbitrary values,
  uppercase, Lucide, borders and shadows outside this folder, left and right classes, and any animation. Only the
  paths in its `EXEMPT` list are skipped.
- `node scripts/check-borders.mjs --url <page> --scroll` reads what a page really draws and fails on a wrong line
  color or width, double lines, gaps at corners, missing lines, wrong backgrounds, square corners on boxed parts,
  floats and filled controls, fields on the color under them, and menu labels that don't line up. `--gallery <dev
url>` runs the whole gallery, `--app` every screen of the built app, `--self-test` checks the checker.
- `npm run test:a11y` (after both builds) runs axe-core on the app and the gallery, then walks the gallery with Tab
  alone. A finding that is not a fault goes in `scripts/a11y/exceptions.json` with a reason.
- Some rules have no tool and are checked in review: the add button look, docs link placement, sub pages staying in
  their tab, one header per card, hover inside its area and the section card form layout.
