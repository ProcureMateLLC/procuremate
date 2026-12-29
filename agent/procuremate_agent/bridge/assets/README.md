# Offline setup assets

The local camera setup uses the light defaults and aqua/navy accents from
`apps/web/app/(app)/design.css`. Windows dark mode is not a ProcureMate theme
selection. Keep these tokens aligned with that stylesheet.

- `wordmark.png` and `mark.png`: existing artwork from `agent/installer/brand/`.
- `dm-sans-latin.woff2` and `manrope-latin.woff2`: the web app's self-hosted Latin
  variable font subsets from its `next/font` build. Their SIL Open Font License
  notices are included alongside them.
- `style.css`: the setup page's stylesheet. Served as `/setup/style.css`.

Setuptools and all four PyInstaller specs include this directory. The bridge
serves only the explicit logo/font allowlist; no camera image or credential is
part of this static directory, and no external asset request is required.
