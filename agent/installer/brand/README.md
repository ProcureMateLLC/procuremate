# Camera Helper brand assets

Shared by all three PyInstaller specs (`datas += [("../brand/…", "brand")]`) and
loaded at runtime by `procuremate_agent/ui/status_window.py` via `resource_path`.

| File              | Source                                    | Size   | Used for                          |
| ----------------- | ----------------------------------------- | ------ | --------------------------------- |
| `pm-wordmark.png` | `apps/web/public/brand/wordmark-navy.png` | 240×30 | Status-window masthead            |
| `pm-mark.png`     | `apps/web/public/brand/icon-aqua.png`     | 64×64  | `iconphoto` (taskbar/dock window) |

Both are box-downscaled copies of the web app's originals (4000–7500px wide).
They are pre-scaled on purpose: Tk's `PhotoImage` can only nearest-neighbour
`subsample`, which visibly mangles a logo that large, and it has no PNG encoder
worth using at runtime. `pm-wordmark.png` is flattened onto white (the masthead
background); `pm-mark.png` keeps its alpha so the window icon is not a white
square.

Regenerate by re-running the same box filter against the web assets if the brand
changes — and keep the wordmark's colour matched to `--pm-navy` in
`apps/web/app/(app)/design.css`, which the window's `_TOKENS["navy"]` fallback
mirrors.

If either file is missing from a build, the window logs a warning and falls back
to a drawn "P" mark plus a text wordmark; it never fails to open.
