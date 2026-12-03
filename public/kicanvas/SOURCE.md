# Bundled KiCanvas

`kicanvas.js` is a build of the CircuitSnips fork of KiCanvas, rebased on
upstream `theacodes/kicanvas`.

- Fork: https://github.com/MichaelAyles/kicanvas
- Branch: `main`
- Commit: `53a35cc`
- Upstream base: `b031159` (2026-04-28), includes KiCad 10 property support
- KiCad 10 schematics: symbol body styles are read from `(body_style N)`
  (KiCad 10) as well as `(convert N)` (KiCad 9 and older), so De Morgan
  alternates render correctly; `(body_styles ...)`, `in_pos_files`, private
  fields and `exclude_from_sim` on text are parsed too

Fork-only features CircuitSnips relies on: the `theme` attribute,
`kicanvas:load` / `rendered` lifecycle events, and text box and table
rendering. The fork also adds raw content loading (`content` attribute /
`loadContent()`) and box-select copy.

Rebuild with `scripts/update-kicanvas.sh [path-to-kicanvas-checkout]`.
