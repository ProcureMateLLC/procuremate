# Regenerates the ProcureMate favicon / PWA icon set from the canonical aqua
# "p" glyph (public/brand/icon-aqua.png) on a navy field. (iOS home-screen
# icons come from app/apple-icon.png via the Next.js file convention.)
#
# Two families are produced:
#   * "any"      — navy ROUNDED square + large p. Used for the browser tab
#                  favicon and the standard PWA icons. The larger p reads
#                  clearly even at 16px (the old icon was a muddy blob).
#   * "maskable" — navy FULL-BLEED square + p kept inside the safe zone, so
#                  Android/Chrome can mask it to a circle/squircle without
#                  clipping rounded corners (the old set was mislabeled
#                  "maskable any", which produced the clipped/buggy look).

Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # apps/web
$glyphPath = Join-Path $root 'public\brand\icon-aqua.png'
$glyph = [System.Drawing.Image]::FromFile($glyphPath)
$navy = [System.Drawing.Color]::FromArgb(255, 0, 20, 63)   # #00143F

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function Render-Icon {
  param([int]$Size, [double]$RadiusFrac, [double]$PHeightFrac, [bool]$FullBleed, [string]$OutPath)

  $bmp = New-Object System.Drawing.Bitmap $Size, $Size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

  $brush = New-Object System.Drawing.SolidBrush $navy
  if ($FullBleed) {
    $g.FillRectangle($brush, 0, 0, $Size, $Size)
  } else {
    $radius = [single]($Size * $RadiusFrac)
    $path = New-RoundedPath 0 0 $Size $Size $radius
    $g.FillPath($brush, $path)
    $path.Dispose()
  }

  # Center the p, nudged up slightly so the descender's weight is balanced.
  $ph = [double]$Size * $PHeightFrac
  $pw = $ph * ($glyph.Width / $glyph.Height)
  $px = ($Size - $pw) / 2.0
  $py = ($Size - $ph) / 2.0 - ($Size * 0.015)
  $g.DrawImage($glyph, [single]$px, [single]$py, [single]$pw, [single]$ph)

  $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $brush.Dispose(); $g.Dispose(); $bmp.Dispose()
  Write-Output "  wrote $OutPath"
}

$iconsDir = Join-Path $root 'public\icons'

# Browser-tab favicon (Next.js app/ convention) — generous p for 16px legibility.
Render-Icon -Size 512 -RadiusFrac 0.22 -PHeightFrac 0.62 -FullBleed $false -OutPath (Join-Path $root 'app\icon.png')

# Standard ("any") PWA icons.
foreach ($s in 72, 96, 128, 144, 152, 192, 384, 512) {
  Render-Icon -Size $s -RadiusFrac 0.22 -PHeightFrac 0.62 -FullBleed $false -OutPath (Join-Path $iconsDir "icon-$($s)x$($s).png")
}

# Maskable icons — full-bleed navy, p kept inside the safe zone.
Render-Icon -Size 192 -RadiusFrac 0 -PHeightFrac 0.50 -FullBleed $true -OutPath (Join-Path $iconsDir 'icon-maskable-192x192.png')
Render-Icon -Size 512 -RadiusFrac 0 -PHeightFrac 0.50 -FullBleed $true -OutPath (Join-Path $iconsDir 'icon-maskable-512x512.png')

$glyph.Dispose()
Write-Output 'done'