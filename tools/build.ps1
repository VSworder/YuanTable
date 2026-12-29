param([switch]$Test)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'artifacts'
$previous = @{}
Push-Location -LiteralPath $root
try {
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $dotnet = (Get-Command dotnet.exe -CommandType Application | Select-Object -First 1).Source
    $paths = @{
        DOTNET_CLI_HOME = "$out\cli"
        NUGET_PACKAGES = "$out\packages"
        TEMP = "$out\tmp"
        TMP = "$out\tmp"
    }
    foreach ($key in @('DOTNET_ADD_GLOBAL_TOOLS_TO_PATH','DOTNET_GENERATE_ASPNET_CERTIFICATE','DOTNET_CLI_TELEMETRY_OPTOUT')) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
    }
    # Keep the build's private CLI home out of the user's permanent PATH.
    $env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false'
    $env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    foreach ($key in $paths.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        New-Item -ItemType Directory -Path $paths[$key] -Force | Out-Null
        [Environment]::SetEnvironmentVariable($key, $paths[$key], 'Process')
    }
    & $node --input-type=module -e "import 'node:sqlite'; if(+process.versions.node.split('.')[0]<24) throw Error('Use Node 24 or newer')"
    if ($LASTEXITCODE -ne 0) { throw 'Node check failed' }
    & $dotnet build 'src\desktop\YuanTable.csproj' -c Release --artifacts-path $out --source $paths.NUGET_PACKAGES --disable-build-servers --nologo
    if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed' }
    $binary = Join-Path $out 'bin\YuanTable\release\YuanTable'
    if ($Test) {
        & $node --test tests/core.test.mjs tests/chat.test.mjs tests/rounds.test.mjs tests/modes.test.mjs tests/requests.test.mjs tests/help.test.mjs tests/round-handoff.mjs tests/access.test.mjs tests/sidecar-setup.test.mjs tests/hook-setup.test.mjs tests/plugin-setup.test.mjs tests/task-hooks.test.mjs tests/parallel.test.mjs tests/parallel-wire.test.mjs tests/edit-hook.test.mjs tests/edit-git.test.mjs tests/edit-work.test.mjs tests/batch-git.test.mjs tests/batch-evidence.test.mjs tests/round-approvals.test.mjs tests/agy-card.test.mjs tests/agy-window.test.mjs tests/round-advisor.test.mjs tests/scheduler-worlds.test.mjs tests/scheduler-policies.test.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Core tests failed' }
        & $node --test tests/round-members.test.mjs tests/round-cards.test.mjs tests/round-chat.test.mjs tests/round-multidesk.test.mjs tests/round-directives.test.mjs tests/round-meeting.test.mjs tests/round-cooperation.test.mjs tests/round-release.test.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Round interaction tests failed' }
        & $node --test tests/scheduler-v1.test.mjs tests/scheduler-natural.test.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Scheduler tests failed' }
        & $dotnet "$binary.dll" --smoke
        if ($LASTEXITCODE -ne 0) { throw 'Desktop smoke test failed' }
    }
    Write-Output "Desktop: $binary.exe"
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
    }
    Pop-Location
}
