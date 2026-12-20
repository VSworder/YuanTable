param([Parameter(Mandatory=$true)][string]$Base)

# Windows PowerShell 5.1. Only run against a fresh extraction of our portable
# archive. The headless check starts the actual apphost and the normal CoreClient.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$artifacts = Join-Path (Split-Path -Parent $PSScriptRoot) 'artifacts'
$package = Get-Item -LiteralPath $Base -Force
$source = $package.FullName
if (!$package.PSIsContainer -or [IO.Path]::GetPathRoot($source) -ne 'D:\' -or
    !$source.StartsWith($artifacts + '\',[StringComparison]::OrdinalIgnoreCase) -or
    (Test-Path -LiteralPath "$source\simulation-data")) {
    throw 'Expected a fresh, dedicated portable extraction under artifacts on D:.'
}
for ($dir=$package; $null -ne $dir; $dir=$dir.Parent) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked extraction directory.' }
}
function Assert-PlainHostTree([string]$Folder) {
    foreach ($item in Get-ChildItem -LiteralPath $Folder -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked package entry.' }
        if ($item.PSIsContainer) { Assert-PlainHostTree $item.FullName }
    }
}
Assert-PlainHostTree $source
$files = @('YuanTable.exe','YuanTable.dll','YuanTable.deps.json','YuanTable.runtimeconfig.json')
foreach ($name in ($files + @('core\main.mjs','runtime\node\node.exe'))) {
    if (![IO.File]::Exists((Join-Path $source $name))) { throw "Missing portable file: $name" }
}
function Assert-X64Image([string]$File) {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($File))
    try {
        if ($reader.ReadUInt16() -ne 0x5A4D) { throw "Not a Windows executable: $File" }
        $reader.BaseStream.Position = 0x3C
        $reader.BaseStream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
            throw "Expected a win-x64 native image: $File"
        }
    } finally { $reader.Dispose() }
}
Assert-X64Image "$source\YuanTable.exe"
Assert-X64Image "$source\runtime\node\node.exe"
# Older/small packages ignore the switch and display a normal window. Never
# invoke an app which lacks the portable build's explicit non-interactive entry.
$bytes = [IO.File]::ReadAllBytes("$source\YuanTable.dll")
if (![Text.Encoding]::Unicode.GetString($bytes).Contains('--check-runtime') -and
    ![Text.Encoding]::Unicode.GetString($bytes,1,$bytes.Length-1).Contains('--check-runtime')) {
    throw 'No --check-runtime support. Refusing to launch an interactive build.'
}
$leaf = 'host-check-' + [Guid]::NewGuid().ToString('N')
$scratch = Join-Path $source $leaf
$testUser = Join-Path $scratch 'profile'
$noNode = Join-Path $scratch 'without-node'
$noDotnet = Join-Path $scratch 'without-dotnet'

function Invoke-HostCheck([string]$Folder,[string]$Name,[string]$NodePath,[string]$DotnetRoot) {
    $trace = Join-Path $scratch "$Name.log"
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $Folder 'YuanTable.exe'
    $start.Arguments = '--check-runtime'
    $start.WorkingDirectory = $scratch
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    # Allowlist a minimal child environment. No inherited runtime overrides,
    # user profile, NODE_OPTIONS, paths to CLI tools, or model credentials.
    $vars = $start.EnvironmentVariables
    $vars.Clear()
    foreach ($key in @('SystemRoot','WINDIR','SystemDrive','COMSPEC','PATHEXT')) {
        $vars[$key] = [Environment]::GetEnvironmentVariable($key)
    }
    $vars['HOME'] = $vars['USERPROFILE'] = $testUser
    $vars['HOMEDRIVE'] = [IO.Path]::GetPathRoot($testUser).TrimEnd('\')
    $vars['HOMEPATH'] = $testUser.Substring(2)
    $vars['TEMP'] = $vars['TMP'] = "$scratch\tmp"
    $vars['APPDATA'] = "$testUser\AppData\Roaming"
    $vars['LOCALAPPDATA'] = "$testUser\AppData\Local"
    $vars['CODEX_HOME'] = "$testUser\codex"
    $vars['DOTNET_CLI_HOME'] = "$testUser\dotnet"
    $vars['PATH'] = $NodePath
    if ($DotnetRoot) { $vars['DOTNET_ROOT_X64'] = $vars['DOTNET_ROOT'] = $DotnetRoot }
    $vars['DOTNET_DISABLE_GUI_ERRORS'] = '1'
    $vars['DOTNET_HOST_TRACE'] = '1'
    $vars['DOTNET_HOST_TRACEFILE'] = $trace
    $vars['DOTNET_HOST_TRACE_VERBOSITY'] = '4'
    $proc = [Diagnostics.Process]::Start($start)
    try {
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit(30000)) {
            $proc.Kill()
            [void]$proc.WaitForExit(3000)
            throw "$Name timed out"
        }
        if (!$outTask.Wait(3000) -or !$errTask.Wait(3000)) { throw "$Name output pipe did not close" }
        if (![IO.File]::Exists($trace)) { throw "$Name did not produce a .NET host trace" }
        return [pscustomobject]@{
            ExitCode=$proc.ExitCode; Output=$outTask.Result.Trim(); Error=$errTask.Result.Trim()
            Trace=[IO.File]::ReadAllText($trace).Replace('/','\')
        }
    } finally { $proc.Dispose() }
}

function Assert-LocalHost($Run,[string]$Name) {
    if ($Run.ExitCode -ne 0) { throw "$Name failed ($($Run.ExitCode)): $($Run.Error)" }
    $info = ConvertFrom-Json -InputObject $Run.Output
    if ($info.ok -isnot [bool] -or !$info.ok) { throw "$Name did not complete the Node handshake" }
    $dotnet = [regex]::Escape("$source\runtime\dotnet")
    if ($Run.Trace -notmatch ($dotnet + '\\host\\fxr\\10\.0\.\d+\\hostfxr\.dll')) {
        throw "$Name could not verify the app-local hostfxr"
    }
    $core = [IO.Path]::GetFullPath($info.coreclr)
    $desktop = [IO.Path]::GetFullPath($info.desktop)
    if ($core -notmatch ('^'+$dotnet+'\\shared\\Microsoft\.NETCore\.App\\10\.0\.\d+\\(System\.Private\.CoreLib|coreclr)\.dll$') -or
        $desktop -notmatch ('^'+$dotnet+'\\shared\\Microsoft\.WindowsDesktop\.App\\10\.0\.\d+\\PresentationFramework\.dll$') -or
        ![IO.File]::Exists($core) -or ![IO.File]::Exists($desktop)) {
        throw "$Name loaded unexpected .NET assemblies: $core / $desktop"
    }
    if ([IO.Path]::GetFullPath($info.node) -ne "$source\runtime\node\node.exe") {
        throw "$Name started an unexpected Node process: $($info.node)"
    }
    $nodeVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($info.node).FileVersion
    if ($nodeVersion -notmatch '^24\.(\d+)\.' -or [int]$Matches[1] -lt 21) { throw "Unexpected Node version: $nodeVersion" }
    Write-Output "$Name OK: .NET $([IO.Path]::GetFileName([IO.Path]::GetDirectoryName($core))), WPF $([IO.Path]::GetFileName([IO.Path]::GetDirectoryName($desktop))), Node $nodeVersion"
}

function Copy-PartialHost([string]$Folder,[string]$Runtime) {
    [void][IO.Directory]::CreateDirectory("$Folder\runtime")
    foreach ($file in $files) { [IO.File]::Copy("$source\$file","$Folder\$file") }
    Copy-Item -LiteralPath "$source\core" -Destination "$Folder\core" -Recurse
    Copy-Item -LiteralPath "$source\runtime\$Runtime" -Destination "$Folder\runtime\$Runtime" -Recurse
}

$created = $null
try {
    $created = New-Item -Path $scratch -ItemType Directory
    foreach ($sub in @('tmp','empty','profile\AppData\Local','profile\AppData\Roaming','profile\codex','profile\dotnet')) {
        [void][IO.Directory]::CreateDirectory((Join-Path $scratch $sub))
    }
    Assert-LocalHost (Invoke-HostCheck $source 'clean' "$scratch\empty" '') 'Clean environment'

    # Test both preference and absence without touching the original runtime
    # files. Each partial copy serves as a working decoy for the other runtime.
    Copy-PartialHost $noNode 'dotnet'
    Copy-PartialHost $noDotnet 'node'
    $competing = Invoke-HostCheck $source 'competing' "$noDotnet\runtime\node" "$noNode\runtime\dotnet"
    Assert-LocalHost $competing 'Competing PATH and DOTNET_ROOT'
    $missing = Invoke-HostCheck $noNode 'missing-node' "$source\runtime\node" "$source\runtime\dotnet"
    if (!$missing.ExitCode -or $missing.Error -notmatch 'node' -or $missing.Output -or
        $missing.Trace -notmatch ([regex]::Escape("$noNode\runtime\dotnet")+'\\host\\fxr\\10\.0\.\d+\\hostfxr\.dll')) {
        throw "Missing Node was not clearly rejected ($($missing.ExitCode)): $($missing.Error)"
    }
    $missing = Invoke-HostCheck $noDotnet 'missing-dotnet' "$source\runtime\node" "$source\runtime\dotnet"
    if (!$missing.ExitCode -or $missing.Output -or $missing.Trace -match '\\coreclr\.dll' -or
        $missing.Trace -notmatch 'hostfxr|\\runtime\\dotnet') {
        throw "Missing .NET was not rejected by apphost ($($missing.ExitCode)): $($missing.Error)"
    }
    foreach ($dir in @($source,$noNode,$noDotnet)) {
        if (Test-Path -LiteralPath "$dir\simulation-data") { throw 'Host probe touched normal data.' }
    }
    if (Test-Path -LiteralPath "$testUser\.gemini\config") { throw 'Host probe wrote an integration configuration.' }
    Write-Output 'Missing Node / missing .NET: both refused fallback.'
} finally {
    if ($null -ne $created) {
        $cleanup = Get-Item -LiteralPath $scratch -Force
        if ($cleanup.FullName -ne $scratch -or $cleanup.Name -ne $leaf -or $cleanup.Parent.FullName -ne $source -or
            ($cleanup.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected host check cleanup location.'
        }
        Assert-PlainHostTree $cleanup.FullName
        Remove-Item -LiteralPath $cleanup.FullName -Recurse -Force
    }
}
