# Theming / customisation

中文: [theming.zh-CN.md](theming.zh-CN.md)

A **theme** is a directory (or a zip) holding two optional files:

| File | Purpose |
|---|---|
| `theme.json` | Colour **token overrides**. Partial is fine: list only what you change; `variants` may hold only `light` or only `dark`; `base` may be omitted. Include `"schema_version": 1` (the current drawgui requires the number). |
| `user.css` | A stylesheet: shapes, shadows, gradients, fonts, icon colours on top of the tokens. |

The two files together are applied as one pair; switching themes replaces the previous pair live (no restart for colours and styles).

**Not themeable:** size / spacing / radius *tokens* and the layout (widths, heights, positions are fixed by the app). A theme changes colours and the *look* (border-radius, shadow, gradient, font, icon colour, borders, opacity) of the elements through the class names below.

## Load order (later wins)

1. drawgui builtin `fluent2` tokens.
2. mmplayer's default look: `theme-default/user.css` embedded in the exe (lowest stylesheet layer, so everything below can override it).
3. The **selected theme** pair (`theme.json` tokens + `user.css` in drawgui's THEME layer).
4. **Personal files** in the data directory: `<dataDir>/theme.json` (tokens) and `<dataDir>/user.css` (APP layer, always above the theme). Use these for your own small tweaks; they survive theme switches.
5. **Extra files**, in this order: `mmplayer.json` `"theme"` / `"css"`, env `MMPLAYER_THEME` / `MMPLAYER_CSS` (several entries separated by `:`, `;` on Windows), command line `--theme <path>` / `--css <file>` (repeatable).

A "theme" extra is a directory / zip (its `theme.json` + `user.css` are applied) or a single `.json` / `.css` file. A missing path is silently ignored; an invalid file prints one `warning:` line and the rest still loads (run with `MMPLAYER_DEBUG=1` to see what was applied).

## Where themes are found (the Settings list)

`Fluent 2` (drawgui builtin, always first; picking it clears the theme) plus every theme in:

1. `themes/` next to the executable — **bundled**: `material3`, `ant`, `shadcn`, `vivid` (shipped in the release packages),
2. `<dataDir>/themes/` — yours; a theme with the same name as a bundled one wins,
3. paths in `mmplayer.json` `"themes": [...]` (a theme dir / zip, or a folder of themes) and in env `MMPLAYER_THEMES`.

`config.json` stores the theme *name* (or an absolute path for ad-hoc ones). The old values `material3` / `ant` / `shadcn` still work; an unknown name falls back to Fluent 2. The display name is the `"name"` field of `theme.json` (else the folder name).

### Make your own

```
<dataDir>/themes/mytheme/theme.json
<dataDir>/themes/mytheme/user.css
```

Start from [`examples/theme/`](../examples/theme/) (a pink accent theme) or copy a bundled one from `themes/`. A **zip** works too: `mytheme.zip` containing one top-level folder `mytheme/` with the two files (the folder name must equal the zip name).

```json
{ "schema_version": 1, "name": "My theme",
  "variants": { "light": { "color.primary": "#E91E63FF" }, "dark": { "color.primary": "#F48FB1FF" } } }
```

Colours are `#RRGGBB` or `#RRGGBBAA`. Useful tokens: `color.primary` (+ `-hover`, `-pressed`, `-subtle`, `on-primary`, `on-primary-subtle`), `color.surface` / `surface-alt` / `surface-raised` / `surface-overlay`, `color.on-surface` / `on-surface-muted`, `color.border` / `border-strong`, `color.hover` / `pressed` / `selected`, `color.shadow`, and the status families `success`, `warning`, `danger`, `info` (each with `-hover`, `-pressed`, `-subtle`, `on-…`). Full list: drawgui `themes/schema.toml`.

```css
.accent-btn, .accent { border-radius: 8px; }
.playerbar { background: linear-gradient(180deg, var(--color-surface-raised) 0%, var(--color-surface-alt) 100%); }
.nav-item.active .icon { icon-color: var(--color-primary); }
```

Write colours as `var(--color-…)` so light/dark switching keeps working.

## Bundled themes

| Theme | Character |
|---|---|
| `material3` | tonal surfaces, pill navigation and buttons, big corner radii, soft elevation |
| `ant` | crisp 6px corners, hairline borders, flat header, solid primary actions |
| `shadcn` | monochrome and flat: borders instead of shadows, quiet hover fills, no gradients |
| `vivid` | accent-forward and card-like: pink filled pills, tinted playing rows, big rounded covers |

## Stable class names (supported hooks)

| Region | Classes |
|---|---|
| Window / surfaces | `.app-root` (also `.dark` / `.light` for the current variant: `.dark .page-head {…}`), `.main`, `.page`, `.list-page`, `.online-head` |
| Sidebar | `.sidebar`, `.nav-head`, `.nav-title`, `.nav-sep` (divider), `.nav-group` with `.nav-group-play` / `.nav-group-online` (tinted section boxes), `.nav-item` (`.active` = selected), `.pl-list`, `.btn-new-playlist` |
| Page header | `.page-head`, `.page-titles`, `.page-title`, `.page-sub`, `.page-cover` (folder / playlist pages), `.search`, `.btn-add-folder` (the Online page dropdowns: category `.dg-dropdown.cat-dd` - solid accent by default - and source `.dg-dropdown.source-dd`, styled like `.search` with an accent border) |
| Buttons | `.btn`, `.ghost` (`.on` = active), `.accent`, `.accent-btn`, `.chip` (`.on`), status modifier `.danger` (e.g. `.btn.danger`), `.btn-variant` (light/dark) |
| Song table | `.song-table` (`border: none` removes the table frame), `.header` / `.header .cell`, cells `.tc` (`.sec` = artist/album/time, `.cur` = playing row, `.playing` = playing title), `.cover-row`, `.row-btn` |
| Groups | `.group-list`, `.group-row` (`.active`), `.group-name`, `.group-sub`, `.row-box` |
| Player bar | `.playerbar`, `.bar-track`, `.bar-center`, `.bar-transport`, `.bar-progress`, `.bar-volume`, `.bar-sec`, `.cover` + `.cover-click`, `.cover-note`, `.track-title`, `.track-sub`, `.bar-lyric`, `.time`, `.btn-mode` (`.on`), `.btn-prev`, `.btn-play`, `.btn-next`, `.btn-mute`, `.seek`, `.volume` (thin track / thumb via `.dg-slider .track`, `.dg-slider .thumb`: `height`, `width`, colours; `.dg-slider:hover .thumb` shows the thumb) |
| Now playing | `.now-page`, `.now-view` (audio), `.now-idle` (nothing playing), `.now-video` (video area), `.now-side`, `.now-info`, `.now-lyrics`, `.now-cover`, `.now-title`, `.now-artist`, `.cover-note-big` |
| Video | `.video-surface`, `.video-bar`, `.video-top`, `.video-title`, `.video-sub`, `.video-ctrl`, `.video-row`, `.video-time`, `.video-seek`, `.video-btn`, `.video-play`, `.video-status` (the fullscreen control bar and the picture surface) |
| Lyrics | `.lyr-list`, `.lyr-row` (`.cur`, `.past`), `.lyr-text`, `.lyr-tr`, `.lyr-empty` |
| Settings | `.settings`, `.set-page`, `.set-card`, `.set-head`, `.set-row`, `.set-label`, `.set-title`, `.set-desc`, `.set-div`, `.set-seg`, `.set-kv`, `.set-key`, `.set-val`, `.set-actions`, `.set-note`, `.section-title`, `.folder-list`, `.folder-row`, `.folder-path`, `.scan-status`, `.theme-chips` |
| Dialogs / menus | `.dialog` (`.name-dialog`, `.confirm-dialog`), `.menu`, `.dlg-title` |
| Plugins page | `.plg-dot` (`.ok` / `.err`), `.plg-val`, `.plg-err`, `.plg-err-text`, `.plg-loglist`, `.plg-log-row`, `.plg-log` |

Other classes are internal and may change. Icons inside buttons are the `.icon` part: `.nav-item.active .icon { icon-color: … }`.

## Supported CSS

The stylesheet engine accepts a documented subset of CSS; the exact list of selectors and properties is in the drawgui reference: [stylesheet.md](https://github.com/BBDXF/drawgui/blob/master/doc/reference/stylesheet.md). In short: class / type / `#id` selectors, descendant combinators, state pseudos (`:hover :active :focus :focus-visible :focus-within :checked :selected :disabled`) and `var(--token)` colours. Rules whose **ancestor** has a state are supported too: `.nav-item:hover .icon { icon-color: var(--color-primary); }` (`:hover :active :focus :focus-visible :checked :selected` on ancestors; not `:disabled`). Each such rule makes drawgui re-match that subtree whenever the state changes, so keep them few and specific (a row or a button, never a page or window root).

Not supported (the rule is skipped with a warning, the rest still loads): `@media` / `@import` and other at-rules, `calc()`, attribute selectors, `+` / `~`, `:not()`, `:first-child` and similar, pseudo-elements (`::before`), two pseudos on one compound (`:checked:hover`), `!important`. Check the reference for properties.

## drawgui limits to keep in mind

Plain boxes are **transparent by default** (as in web CSS; the window root is cleared with `color.surface`, controls, popups and list/table/tree bodies keep their own fills). A region that needs its own surface must set `background-color: var(--color-...)`; the built-in layout already does, so a backdrop you add yourself shows through wherever a class is transparent. `.search:focus-within` highlights a focused input.

Stylesheet syntax is a subset: no `@media`, no `calc()`, no `::before` / `::after`, no attribute selectors, no `!important`, and no `.parent:hover .child`. `background: none` is not accepted; use `background-image: none` to remove a gradient. Layout and size properties in a stylesheet are not part of the supported hooks.

**Fonts.** drawgui registers the OS default UI font at startup; mmplayer states a preference on top (Windows: Microsoft YaHei; Linux: Noto Sans CJK SC when installed) and falls back to the OS default with a one-line warning on stderr if a family is missing. Override with the `DG_FONT_FAMILY` environment variable (a family or a comma-separated candidate list). In `user.css`, `font-family: "A", "B"` works on any class, and drawgui's string tokens `font.family` / `font.family-mono` (set in `theme.json`) are available as `var(--font-family)` / `var(--font-family-mono)`. Font files can be loaded with drawgui's `dg_app_add_font_file` (see the drawgui text guide).
