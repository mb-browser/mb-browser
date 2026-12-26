# 生成两个应用的托盘图标（品牌蓝色 droplet）。
# 命名遵循 Electron 的 @2x 约定：`x.png` 为 1x，`x@2x.png` 为 2x，createFromPath 会自动带上两个 scaleFactor。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-DropletPath([double]$size) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $s = [double]$size
  # 归一化：尖端 (0.5,0.06)，圆身圆心 (0.5,0.60) 半径 0.38
  $tipX = 0.5 * $s; $tipY = 0.06 * $s
  $cx = 0.5 * $s; $cy = 0.60 * $s; $r = 0.38 * $s
  $rightX = ($cx + $r); $leftX = ($cx - $r)
  $p.AddBezier(
    [single]$tipX, [single]$tipY,
    [single](0.63 * $s), [single](0.21 * $s),
    [single]($rightX - 0.02 * $s), [single]($cy - 0.26 * $s),
    [single]$rightX, [single]$cy)
  $p.AddArc([single]$leftX, [single]($cy - $r), [single](2 * $r), [single](2 * $r), 0, 180)
  $p.AddBezier(
    [single]$leftX, [single]$cy,
    [single]($leftX + 0.02 * $s), [single]($cy - 0.26 * $s),
    [single](0.37 * $s), [single](0.21 * $s),
    [single]$tipX, [single]$tipY)
  $p.CloseFigure()
  return $p
}

function New-DropletPng([int]$size, [string]$outPath, [string]$mode) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $path = New-DropletPath $size
  if ($mode -eq 'color') {
    $rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      $rect,
      [System.Drawing.Color]::FromArgb(255, 0x4C, 0x7C, 0xF5),
      [System.Drawing.Color]::FromArgb(255, 0x2A, 0x55, 0xD8),
      [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
    $g.FillPath($brush, $path)
    $brush.Dispose()
    if ($size -ge 24) {
      $hl = New-Object System.Drawing.Drawing2D.GraphicsPath
      $hl.AddEllipse([single]($size * 0.28), [single]($size * 0.34), [single]($size * 0.20), [single]($size * 0.26))
      $hlBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(140, 255, 255, 255))
      $g.FillPath($hlBrush, $hl)
      $hlBrush.Dispose(); $hl.Dispose()
    }
  }
  else {
    $black = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::Black)
    $g.FillPath($black, $path)
    $black.Dispose()
  }
  $path.Dispose(); $g.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

$root = Split-Path -Parent $PSScriptRoot
$standalone = Join-Path $root 'apps\standalone\resources'
$desktop = Join-Path $root 'apps\desktop\resources'

# 清理早期的多尺寸试验产物
Get-ChildItem $standalone -Filter 'tray-*.png' -ErrorAction SilentlyContinue | Remove-Item -Force

New-DropletPng 16 (Join-Path $standalone 'tray.png') 'color'
New-DropletPng 32 (Join-Path $standalone 'tray@2x.png') 'color'
New-DropletPng 16 (Join-Path $standalone 'trayTemplate.png') 'mono'
New-DropletPng 32 (Join-Path $standalone 'trayTemplate@2x.png') 'mono'

New-DropletPng 16 (Join-Path $desktop 'tray-win.png') 'color'
New-DropletPng 32 (Join-Path $desktop 'tray-win@2x.png') 'color'
New-DropletPng 16 (Join-Path $desktop 'trayTemplate.png') 'mono'
New-DropletPng 32 (Join-Path $desktop 'trayTemplate@2x.png') 'mono'

Get-ChildItem $standalone, $desktop -Filter 'tray*.png' | ForEach-Object { "{0,-46} {1} bytes" -f $_.FullName.Substring($root.Length + 1), $_.Length }
