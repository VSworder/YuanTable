param(
    [string[]]$ForbiddenText = @(),
    [switch]$Portable,
    [string]$NodeLicense,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9-]{0,30}$')]
    [string]$Label
)

# Windows PowerShell 5.1. Build in a new tree, never from a running desktop.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'artifacts'
$edition = if ($Portable) { 'Portable' } else { 'Trial' }
$guide = if ($Portable) { '便携版说明.txt' } else { '试用说明.txt' }
$prefix = if ($Label) { "YuanTable-$Label" } else { 'YuanTable' }
$destination = Join-Path $out "$prefix-Windows-x64-$edition.zip"
$scratch = Join-Path $out ('trial-' + [Guid]::NewGuid().ToString('N'))
$release = if ($Portable) { Join-Path $scratch 'publish-out' } else { Join-Path $scratch 'bin\YuanTable\release' }
$archive = Join-Path $scratch 'trial.zip'
$utf8 = New-Object Text.UTF8Encoding($false, $true)
$desktop = @('YuanTable.exe','YuanTable.dll','YuanTable.deps.json','YuanTable.runtimeconfig.json')
$modules = @(
    'access','batch-evidence','batch-git','chat-engine','chat','codex-session','core','edit-git','edit-hook','edit-ledger','errors','hook-setup','journal','main','round-batches',
    'round-advisor','round-approvals','round-cards','round-chat','round-choice','round-consult','round-context','round-directives','round-division','round-executions','round-help','round-meeting','round-members','round-observer','round-plan','round-queue','round-requests','round-sidechat','round-wake','round-work','rounds',
    'session-wire','sidecar-setup','simulator','task-hook','task-notices','work-board','yt','relay/agy-card','relay/agy-desktop','relay/agy-sidecar','relay/index'
) | ForEach-Object { "core/$_.mjs" }
$modules += @('core/relay/agy-card.ps1','core/participant.mjs','core/participant/SKILL.md','core/plugin-setup.mjs','core/round-cooperation.mjs',
    'core/round-coordination.mjs','core/round-outcomes.mjs')
$manifest = $desktop + $modules + @('tools/yt.mjs',$guide)

# Fixed Windows SDK constants referenced by EmojiRaster.cs. Only those
# literal identifiers in the managed desktop binary may pass the UUID scan.
$emojiSdkGuids = @(
    'cacaf262-9370-4615-a13b-9f5539da4c0a', # CLSID_WICImagingFactory
    'ec5ec8a9-c395-4314-9c77-54d7a935ff70', # IWICImagingFactory
    '6fddc324-4e03-4bfe-b185-3d77768dc910', # GUID_WICPixelFormat32bppPBGRA
    '06152247-6f50-465a-9245-118bfd3b6007', # ID2D1Factory
    'b859ee5a-d838-4b5b-a2e8-1adc7d93db48'  # IDWriteFactory
)

# Read the installed framework manifests. Never zip the contents of an SDK,
# PATH directory or application profile recursively.
function Get-PortableRuntime([string]$DotNetRoot, [string]$NodeExe, [string]$License) {
    if (!$License -or !(Test-Path -LiteralPath $License -PathType Leaf)) {
        throw '请用 -NodeLicense 指定与 node.exe 同版的完整 Node.js LICENSE。'
    }
    $nodeNotice = (Get-Item -LiteralPath $License -Force).FullName
    $notice = [IO.File]::ReadAllText($nodeNotice,$utf8)
    if (!$notice.StartsWith('Node.js is licensed for use as follows:') -or
        !$notice.Contains('Copyright Node.js contributors') -or !$notice.Contains('OpenSSL')) {
        throw '未识别完整的 Node.js 许可和第三方声明。'
    }
    $version = Get-ChildItem -LiteralPath "$DotNetRoot\shared\Microsoft.WindowsDesktop.App" -Directory |
        Where-Object { $_.Name -match '^10\.0\.\d+$' -and
            [IO.File]::Exists("$DotNetRoot\host\fxr\$($_.Name)\hostfxr.dll") -and
            [IO.File]::Exists("$DotNetRoot\shared\Microsoft.NETCore.App\$($_.Name)\coreclr.dll") } |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty Name
    if (!$version) { throw '未找到同版的 .NET 10 桌面运行时、核心运行时和主机。' }
    $allowed = @{
        'node/node.exe' = $NodeExe
        'node/LICENSE' = $nodeNotice
        'dotnet/LICENSE.txt' = Join-Path $DotNetRoot 'LICENSE.txt'
        'dotnet/ThirdPartyNotices.txt' = Join-Path $DotNetRoot 'ThirdPartyNotices.txt'
        "dotnet/host/fxr/$version/hostfxr.dll" = Join-Path $DotNetRoot "host\fxr\$version\hostfxr.dll"
    }
    foreach ($framework in @('Microsoft.NETCore.App','Microsoft.WindowsDesktop.App')) {
        $installed = Join-Path $DotNetRoot "shared\$framework\$version"
        $deps = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText("$installed\$framework.deps.json",$utf8))
        $target = $deps.runtimeTarget.name
        $assets = $deps.targets.$target."$framework.Runtime.win-x64/$version"
        if (!$target.EndsWith('/win-x64') -or !$assets.runtime -or !$assets.native) {
            throw "不完整或非 x64 的运行时 $framework $version"
        }
        $prefix = "dotnet/shared/$framework/$version"
        foreach ($leaf in @('.version',"$framework.deps.json","$framework.runtimeconfig.json")) {
            $allowed["$prefix/$leaf"] = Join-Path $installed $leaf
        }
        foreach ($kind in @('runtime','native','resources')) {
            if (!$assets.$kind) { continue }
            foreach ($leaf in $assets.$kind.PSObject.Properties.Name) {
                if ($leaf -cnotmatch '^(?:createdump\.exe|[A-Za-z0-9_.-]+\.dll|[a-z]{2}(?:-[A-Za-z]{2,4})?/[A-Za-z0-9_.-]+\.resources\.dll)$') {
                    throw "框架清单含未知文件，需先核对 $leaf"
                }
                $allowed["$prefix/$leaf"] = Join-Path $installed $leaf
            }
        }
    }
    $verified = @{}
    foreach ($name in $allowed.Keys) {
        $item = Get-Item -LiteralPath $allowed[$name] -Force
        if ($item.PSIsContainer -or !$item.Length -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "运行时文件无效 $name"
        }
        $hash = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
        $verified["runtime/$name"] = @{Path=$item.FullName;Hash=$hash;Size=$item.Length}
    }
    return $verified
}

function Assert-TrialContents([string]$Name, [byte[]]$Bytes) {
    if (!$Bytes.Length) { throw "空文件 $Name" }
    if ($Name -match '\.(exe|dll)$') {
        # Managed resources and string literals can start on either byte boundary.
        $views = @(
            [Text.Encoding]::UTF8.GetString($Bytes)
            [Text.Encoding]::Unicode.GetString($Bytes)
            [Text.Encoding]::Unicode.GetString($Bytes, 1, $Bytes.Length - 1)
        )
        if ($Name -eq 'YuanTable.dll' -and ($views[0].Contains('MPDB') -or $views -match '\.pdb')) {
            throw '试用 DLL 仍有调试符号。'
        }
        if ($Portable -and $Name -eq 'YuanTable.exe') {
            # .NET 10 apphost search flag 0x02 (AppRelative), separator and NUL-terminated path.
            $appRelative = [string][char]2 + [char]0 + 'runtime/dotnet' + [char]0
            if (!$views[0].Contains($appRelative)) { throw '便携版启动程序没有绑定包内 .NET。' }
        }
    } else {
        $views = @($utf8.GetString($Bytes))
    }
    if ($Name -like 'core/relay/*' -or $Name -eq 'core/sidecar-setup.mjs') {
        if (!$views[0].Contains('MIT License') -or !$views[0].Contains('Copyright (c) 2026 ProjectYuan contributors')) {
            throw "缺少上游许可声明 $Name"
        }
    }
    foreach ($text in $views) {
        foreach ($term in $blocked) {
            if ($text.IndexOf($term, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                throw "检测到本机路径或受限文字 $Name"
            }
        }
        if ($text -match 'DesktopSmoke|WorkPanelSmoke|AccessSmoke|TraySmoke|CheckWorkDraftsAsync|CheckTrayAsync|--probe-tray|--smoke|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|ghp_|github_pat_|xox[baps]-)[\w-]{20,}') {
            throw "检测到测试入口或疑似凭据 $Name"
        }
        # The standard .NET apphost includes an upstream PDB path and a GUID.
        # Only exempt an exact value found in the SDK template, and only in the EXE.
        $markers = '(?i)(?<![a-z])[a-z]:[\\/](?![\\/])[\p{L}\p{N}_ .\\/-]+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
        foreach ($hit in [regex]::Matches($text, $markers)) {
            if ($Name -ceq 'YuanTable.dll' -and $emojiSdkGuids -ccontains $hit.Value) { continue }
            if ($Name -ne 'YuanTable.exe' -or !$hostTemplates.Contains($hit.Value)) {
                throw "检测到未核实的绝对路径或会话编号 $Name"
            }
        }
    }
}

if ([IO.Path]::GetPathRoot($out) -ne 'D:\') { throw '请从 D 盘工程区打包。' }
if (Test-Path -LiteralPath $destination) { throw "已有同名试用包，未覆盖。请先另存旧包。$destination" }
if (!(Test-Path -LiteralPath $out)) { New-Item -ItemType Directory -Path $out | Out-Null }
foreach ($folder in @($root,$out)) {
    if ((Get-Item -LiteralPath $folder).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw '打包目录不能是重解析点。'
    }
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$dotnet = (Get-Command dotnet.exe -CommandType Application | Select-Object -First 1).Source
$runtimeFiles = @{}
if ($Portable) {
    $runtimeFiles = Get-PortableRuntime (Split-Path -Parent $dotnet) $node $NodeLicense
} elseif ($NodeLicense) {
    throw '只有 -Portable 可使用 -NodeLicense。'
}
$blocked = @($root,$env:USERPROFILE,$env:CODEX_HOME,$env:CLAUDE_CONFIG_DIR) + $ForbiddenText |
    Where-Object { ![string]::IsNullOrWhiteSpace($_) }
$previous = @{}
$created = $null
Push-Location -LiteralPath $root
try {
    $created = New-Item -ItemType Directory -Path $scratch
    $settings = @{
        DOTNET_CLI_HOME = "$scratch\cli"
        NUGET_PACKAGES = "$scratch\packages"
        TEMP = "$scratch\tmp"
        TMP = "$scratch\tmp"
        # The SDK must not register this disposable CLI home in the user's PATH.
        DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false'
        DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
        DOTNET_CLI_TELEMETRY_OPTOUT = '1'
        DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE = 'true'
    }
    foreach ($key in $settings.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
        [Environment]::SetEnvironmentVariable($key,$settings[$key],'Process')
    }
    foreach ($folder in @($env:DOTNET_CLI_HOME,$env:NUGET_PACKAGES,$env:TEMP)) {
        New-Item -ItemType Directory -Path $folder | Out-Null
    }
    $probe = @'
const [major,minor] = process.versions.node.split('.').map(Number);
if (major<24 || (major===24 && minor<21)) throw Error('Node.js 24.21+ required');
const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
db.close();
'@
    & $node -e $probe
    if ($LASTEXITCODE -ne 0) { throw '请核对 PATH 中的 Node.js 24.21+ 和内置 SQLite、FTS5。' }
    $runtimes = & $dotnet --list-runtimes
    if ($LASTEXITCODE -ne 0 -or !($runtimes -match '^Microsoft\.WindowsDesktop\.App 10\.')) {
        throw '请核对 .NET 10 桌面运行时。'
    }
    if ($Portable) {
        $platform = & $node -p "process.platform + '-' + process.arch"
        if ($LASTEXITCODE -ne 0 -or $platform -ne 'win32-x64') { throw '请使用 Windows x64 版 Node.js。' }
        & $dotnet publish 'src\desktop\YuanTable.csproj' -c Release --no-self-contained -p:YuanPortable=true --artifacts-path $scratch --output $release --source $env:NUGET_PACKAGES --disable-build-servers --nologo
    } else {
        & $dotnet build 'src\desktop\YuanTable.csproj' -c Release -p:YuanTrial=true --artifacts-path $scratch --source $env:NUGET_PACKAGES --disable-build-servers --nologo
    }
    if ($LASTEXITCODE -ne 0) { throw '试用版构建失败。' }
    $pack = Join-Path (Split-Path -Parent $dotnet) 'packs\Microsoft.NETCore.App.Host.win-x64'
    $hostTemplates = (Get-ChildItem -LiteralPath $pack -Directory -Filter '10.*' | ForEach-Object {
        $hostPath = Join-Path $_.FullName 'runtimes\win-x64\native\apphost.exe'
        [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($hostPath))
    }) -join [char]0

    foreach ($file in $modules) {
        $source = Join-Path "$root\src" $file
        $copy = Join-Path $release $file
        if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) {
            throw "发布模块与源码不一致 $file"
        }
    }
    $tool = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'yt.mjs'),$utf8)
    $edits = @{
        '../src/core/round-help.mjs' = '../core/round-help.mjs'
        '../src/core/yt.mjs' = '../core/yt.mjs'
        '../artifacts/bin/YuanTable/release/simulation-data/' = '../simulation-data/'
        '工程 Release 下的 simulation-data' = '程序目录下的 simulation-data'
    }
    if ($Portable) {
        # Backslashes in the JS template literal must survive JS escape processing.
        $edits['node tools/yt.mjs'] = '.\\runtime\\node\\node.exe tools/yt.mjs'
    }
    foreach ($key in $edits.Keys) {
        if (!$tool.Contains($key)) { throw '会外求助脚本已变化，请先核对试用包路径。' }
        $tool = $tool.Replace($key,$edits[$key])
    }
    New-Item -ItemType Directory -Path "$release\tools" | Out-Null
    [IO.File]::WriteAllText("$release\tools\yt.mjs",$tool,$utf8)
    $usage = & $node "$release\tools\yt.mjs" --help
    if ($LASTEXITCODE -ne 0) { throw '试用版会外求助工具未通过加载检查。' }
    if ($Portable -and (@($usage -like '.\runtime\node\node.exe tools/yt.mjs *').Count -ne 4 -or
        @($usage -like '.\runtime\node\node.exe tools/yt.mjs meet *').Count -ne 1)) {
        throw '便携版会外求助工具的调用提示不正确。'
    }
    [IO.File]::Copy("$PSScriptRoot\$guide","$release\$guide")

    # Explicit ZIP entries only. Read them back and check the actual archived bytes.
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $entries = $manifest + @($runtimeFiles.Keys | Sort-Object)
    $zip = [IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create,[Text.Encoding]::UTF8)
    try {
        foreach ($name in $entries) {
            $source = if ($runtimeFiles.ContainsKey($name)) { $runtimeFiles[$name].Path } else { Join-Path $release $name }
            $file = Get-Item -LiteralPath $source -Force
            if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "试用包仅收录普通文件 $name"
            }
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$file.FullName,$name) | Out-Null
        }
    } finally { $zip.Dispose() }
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        if ($zip.Entries.Count -ne $entries.Count) { throw '压缩包文件数量异常。' }
        foreach ($name in $entries) {
            $entry = $zip.GetEntry($name)
            if (!$entry) { throw "压缩包缺少文件 $name" }
            $stream = $entry.Open()
            if ($runtimeFiles.ContainsKey($name)) {
                $original = $runtimeFiles[$name]
                try {
                    $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
                    if ($entry.Length -ne $original.Size -or $hash -ne $original.Hash) {
                        throw "压缩包中的运行时文件与原件不符 $name"
                    }
                } finally { $stream.Dispose() }
                continue
            }
            $buffer = New-Object IO.MemoryStream
            try {
                $stream.CopyTo($buffer)
                Assert-TrialContents $name $buffer.ToArray()
            } finally { $stream.Dispose(); $buffer.Dispose() }
        }
    } finally { $zip.Dispose() }
    if ((Resolve-Path -LiteralPath $archive).ProviderPath -ne $archive -or (Split-Path -Parent $destination) -ne $out) {
        throw '试用包路径已改变。'
    }
    # File.Move fails rather than replacing an archive created by a concurrent build.
    [IO.File]::Move($archive,$destination)
    Get-FileHash -LiteralPath $destination -Algorithm SHA256
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
    Pop-Location
    if ($created) {
        $resolved = (Resolve-Path -LiteralPath $scratch).ProviderPath
        if ($resolved -ne $created.FullName -or (Split-Path -Parent $resolved) -ne $out -or
            (Split-Path -Leaf $resolved) -notmatch '^trial-[0-9a-f]{32}$' -or
            ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw '临时目录发生变化，已停止清理。'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
