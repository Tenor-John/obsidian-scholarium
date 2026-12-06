param([string]$VaultPath)

$ErrorActionPreference = 'Continue'
$names = @('qoderclicn','qodercn','kimi','kimi-code','codex','agy','node')
function Hide-UserHome([string]$Text) {
    if (-not $env:USERPROFILE) { return $Text }
    [regex]::Replace($Text, [regex]::Escape($env:USERPROFILE), '%USERPROFILE%', 'IgnoreCase')
}
function Report-Command([string]$Name) {
    $found = @(Get-Command -Name $Name -All -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandType -eq 'Application' -and $_.Source -match '\.(exe|cmd|bat)$' } |
        Select-Object -ExpandProperty Source -Unique)
    if ($found.Count -eq 0) { Write-Output ('{0}: not found in the terminal PATH' -f $Name); return }
    foreach ($file in $found) {
        Write-Output ('{0}: {1}' -f $Name, (Hide-UserHome $file))
        if ($Name -eq 'node') {
            $output = & $file -p 'process.version + " zstd=" + typeof require("node:zlib").createZstdDecompress' 2>$null
            Write-Output ('  ' + $output)
        }
    }
    if ($Name -ine 'node') {
        $out = & $found[0] --version 2>&1
        $exitCode = $LASTEXITCODE
        $version = [regex]::Match(($out -join ' '), '(?<![0-9])v?[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?').Value
        $hint = if (($out -join ' ') -match 'createZstd|ZstdDecompress') { ' (Node Zstd unavailable)' } else { '' }
        Write-Output ('  --version exit={0}; version={1}{2}' -f $exitCode, $version, $hint)
        if ($Name -eq 'codex') {
            $null = & $found[0] login status 2>&1
            Write-Output ('  login status exit={0}' -f $LASTEXITCODE)
        }
    }
}
Write-Output ('Windows architecture: ' + $env:PROCESSOR_ARCHITECTURE)
foreach ($name in $names) { Report-Command $name }

$runtime = Join-Path $env:LOCALAPPDATA 'Scholarium\runtime'
$current = Join-Path $runtime 'current.json'
if (Test-Path -LiteralPath $current) {
    $version = (Get-Content -LiteralPath $current -Raw | ConvertFrom-Json).version
    Write-Output ('Scholarium runtime: ' + $version)
    $node = Join-Path $runtime "versions\$version\core\runtime\node\node.exe"
    if (Test-Path -LiteralPath $node) {
        $output = & $node -p 'process.version + " zstd=" + typeof require("node:zlib").createZstdDecompress' 2>$null
        Write-Output ('  bundled Node: ' + $output)
    }
}
$profiles = Join-Path $runtime 'profiles'
if ($VaultPath) {
    $normalized = (Get-Item -LiteralPath $VaultPath -ErrorAction Stop).FullName
    $hash = [int64]2166136261
    foreach ($ch in $normalized.ToCharArray()) {
        $hash = (($hash -bxor [int][char]$ch) * 16777619L) -band 4294967295L
    }
    $digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    $profileId = ''
    do { $profileId = $digits[$hash % 36] + $profileId; $hash = [long][Math]::Floor($hash / 36) } while ($hash)
    $profiles = Join-Path $profiles ('v' + $profileId)
}
if (Test-Path -LiteralPath $profiles) {
    Get-ChildItem -LiteralPath $profiles -Recurse -Filter 'bridge.config.json' -File | ForEach-Object {
        try {
            $config = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json -ErrorAction Stop
            $mappings = @($config.adapters.PSObject.Properties | Where-Object {
                $_.Name -in @('claude','claude-research','codex','codex-full','qodercn-readonly','kimi-readonly','antigravity-readonly')
            } | ForEach-Object { '{0}(sandboxed={1})' -f $_.Name, $_.Value.sandboxed })
            Write-Output ('Profile {0}: allowExecution={1}; discovery={2}; adapters={3}' -f $_.Directory.Name, $config.allowExecution, $config.agentDetection.status, ($mappings -join ', '))
        } catch { Write-Output ('Profile {0}: could not parse configuration' -f $_.Directory.Name) }
    }
}
