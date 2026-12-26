# 生成两个应用的 exe / 窗口 / macOS 应用图标：品牌蓝圆角方块 + 白色 droplet。
# 产物：resources/app-icon.ico（16/24/32/48/64/128/256 多尺寸，给 electron-builder 的 win.icon）
#       resources/app-icon.png（256，给 BrowserWindow / 托盘兜底等运行期用）
#       resources/app-icon-1024.png（1024，给 electron-builder 的 mac.icon —— mac 要求 ≥512，由它转 .icns）
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-RoundedRect([double]$size) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = $size * 0.22
  $d = $r * 2
  $p.AddArc(0, 0, [single]$d, [single]$d, 180, 90)
  $p.AddArc([single]($size - $d), 0, [single]$d, [single]$d, 270, 90)
  $p.AddArc([single]($size - $d), [single]($size - $d), [single]$d, [single]$d, 0, 90)
  $p.AddArc(0, [single]($size - $d), [single]$d, [single]$d, 90, 90)
  $p.CloseFigure()
  return $p
}

function New-DropletPath([double]$size, [double]$scale, [double]$offsetY) {
  # 与 tray 图标同形：尖端在上，圆身在下
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $s = $size * $scale
  $ox = ($size - $s) / 2
  $oy = ($size - $s) / 2 + $size * $offsetY
  $tipX = $ox + 0.5 * $s
  $tipY = $oy + 0.06 * $s
  $cx = $ox + 0.5 * $s
  $cy = $oy + 0.60 * $s
  $r = 0.38 * $s
  $p.AddBezier(
    [single]$tipX, [single]$tipY,
    [single]($ox + 0.63 * $s), [single]($oy + 0.21 * $s),
    [single]($ox + 0.5 * $s + $r - 0.02 * $s), [single]($cy - 0.26 * $s),
    [single]($cx + $r), [single]$cy)
  $p.AddArc([single]($cx - $r), [single]($cy - $r), [single](2 * $r), [single](2 * $r), 0, 180)
  $p.AddBezier(
    [single]($cx - $r), [single]$cy,
    [single]($ox + 0.5 * $s - $r + 0.02 * $s), [single]($cy - 0.26 * $s),
    [single]($ox + 0.37 * $s), [single]($oy + 0.21 * $s),
    [single]$tipX, [single]$tipY)
  $p.CloseFigure()
  return $p
}

function New-AppIconPng([int]$size, [string]$outPath) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  $bg = New-RoundedRect $size
  $rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(255, 0x4C, 0x7C, 0xF5),
    [System.Drawing.Color]::FromArgb(255, 0x2A, 0x55, 0xD8),
    [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
  $g.FillPath($brush, $bg)
  $brush.Dispose()

  # 白色 droplet 占中间约 56%
  $drop = New-DropletPath $size 0.56 0.02
  $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 255, 255, 255))
  $g.FillPath($white, $drop)
  $white.Dispose()

  $bg.Dispose(); $drop.Dispose(); $g.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

function Write-Ico([string[]]$pngPaths, [int[]]$sizes, [string]$icoPath) {
  # ICO 容器：ICONDIR(6) + n × ICONDIRENTRY(16) + PNG 数据（Vista+ 支持 PNG 压缩条目）
  $datas = @()
  foreach ($p in $pngPaths) { $datas += , ([IO.File]::ReadAllBytes($p)) }

  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  $bw.Write([UInt16]0)            # reserved
  $bw.Write([UInt16]1)            # type = icon
  $bw.Write([UInt16]$sizes.Count)
  $offset = 6 + 16 * $sizes.Count
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]
    $b = if ($s -ge 256) { 0 } else { $s }
    $bw.Write([Byte]$b)           # width
    $bw.Write([Byte]$b)           # height
    $bw.Write([Byte]0)            # palette
    $bw.Write([Byte]0)            # reserved
    $bw.Write([UInt16]1)          # planes
    $bw.Write([UInt16]32)         # bpp
    $bw.Write([UInt32]$datas[$i].Length)
    $bw.Write([UInt32]$offset)
    $offset += $datas[$i].Length
  }
  foreach ($d in $datas) { $bw.Write($d) }
  $bw.Flush()
  [IO.File]::WriteAllBytes($icoPath, $ms.ToArray())
  $bw.Dispose(); $ms.Dispose()
}

$root = Split-Path -Parent $PSScriptRoot
$sizes = @(16, 24, 32, 48, 64, 128, 256)
# mac 的 icns 需要 512 / 1024，单独出，不进 ico（ico 的 PNG 条目最大 256）
$macSizes = @(512, 1024)
$tmp = Join-Path $env:TEMP ("mb-app-icon-" + [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$pngs = @()
foreach ($s in $sizes) {
  $p = Join-Path $tmp "icon-$s.png"
  New-AppIconPng $s $p
  $pngs += $p
}

foreach ($s in $macSizes) {
  New-AppIconPng $s (Join-Path $tmp "icon-$s.png")
}

foreach ($app in @('standalone', 'desktop')) {
  $dir = Join-Path $root "apps\$app\resources"
  Write-Ico $pngs $sizes (Join-Path $dir 'app-icon.ico')
  Copy-Item (Join-Path $tmp 'icon-256.png') (Join-Path $dir 'app-icon.png') -Force
  # 1024 只给 mac 打包用；导出包壳只有 Windows 目标（ADR-022），不需要
  if ($app -eq 'desktop') {
    Copy-Item (Join-Path $tmp 'icon-1024.png') (Join-Path $dir 'app-icon-1024.png') -Force
  }
  Get-ChildItem $dir -Filter 'app-icon*' | ForEach-Object { "{0,-44} {1} bytes" -f $_.FullName.Substring($root.Length + 1), $_.Length }
}

Remove-Item $tmp -Recurse -Force
