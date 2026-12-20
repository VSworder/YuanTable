# Run after editing YuanTableMark. The normal build uses the checked-in ICO.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName WindowsBase, PresentationCore
$desktop = Join-Path $PSScriptRoot '..\src\desktop'
[xml]$xaml = Get-Content -LiteralPath "$desktop\App.xaml" -Encoding UTF8 -Raw
$faces = $xaml.SelectNodes("//*[local-name()='DrawingImage' and @*[local-name()='Key']='YuanTableMark']//*[local-name()='GeometryDrawing']")
if ($faces.Count -ne 3) { throw 'Expected the two dialogue panels and the table in YuanTableMark.' }

function ConvertTo-YuanIconFrame([int]$size) {
    # Keep the small gaps open at taskbar sizes. Offsets are in the 400-unit design grid.
    $gap = [Math]::Max(0.0, 200.0 / $size - 3.0)
    $scale = 8 * $size / 400.0
    $visual = [Windows.Media.DrawingVisual]::new()
    $dc = $visual.RenderOpen()
    $dc.PushTransform([Windows.Media.ScaleTransform]::new($scale, $scale))
    for ($i = 0; $i -lt $faces.Count; $i++) {
        $face = $faces[$i]
        # Give the mint highlight enough contrast on a white title bar.
        $fill = if ($size -le 32) { @('#79E9E0', '#24B6B0', '#0E908A')[$i] } else { $face.Brush }
        $brush = [Windows.Media.SolidColorBrush]::new([Windows.Media.ColorConverter]::ConvertFromString($fill))
        $dx = @(-$gap, $gap, 0)[$i]
        $dy = @(-$gap, -$gap, $gap)[$i]
        $dc.PushTransform([Windows.Media.TranslateTransform]::new($dx, $dy))
        $dc.DrawGeometry($brush, $null, [Windows.Media.Geometry]::Parse($face.Geometry))
        $dc.Pop()
    }
    $dc.Pop()
    $dc.Close()
    $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new(8*$size, 8*$size, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
    $bitmap.Render($visual)
    $scaled = [Windows.Media.Imaging.TransformedBitmap]::new($bitmap, [Windows.Media.ScaleTransform]::new(0.125, 0.125))
    $png = [Windows.Media.Imaging.PngBitmapEncoder]::new()
    $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($scaled))
    $stream = [IO.MemoryStream]::new()
    try {
        $png.Save($stream)
        return ,$stream.ToArray()
    } finally { $stream.Dispose() }
}

# ICONDIR and its 16-byte entries, followed by one transparent PNG per resolution.
$sizes = 16, 20, 24, 32, 40, 48, 64, 96, 128, 256
$offset = 6 + 16 * $sizes.Count
$stream = [IO.MemoryStream]::new()
$writer = [IO.BinaryWriter]::new($stream)
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Count)
    $frames = foreach ($size in $sizes) {
        $bytes = ConvertTo-YuanIconFrame $size
        $writer.Write([byte]($size % 256))
        $writer.Write([byte]($size % 256))
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([int]$bytes.Length)
        $writer.Write([int]$offset)
        $offset += $bytes.Length
        ,$bytes
    }
    foreach ($frame in $frames) { $writer.Write([byte[]]$frame) }
    [IO.File]::WriteAllBytes("$desktop\YuanTable.ico", $stream.ToArray())
} finally { $writer.Dispose() }
