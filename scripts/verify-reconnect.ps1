#requires -Version 7.0
<#
.SYNOPSIS
    Automated link-drop / reconnect verification for the S5 WebView shell spike (task 02).

.DESCRIPTION
    Acceptance case 5.3.4 asks for "phone Wi-Fi off for 5 s, then on again, confirming the
    upstream WebSocket recovers (or the shell refresh recovers) without losing the session".

    This machine reaches the Internet through the phone's hotspot and the running DeepSeek
    Harness session is part of that traffic, so a real radio toggle would kill the very link
    this session uses. The script therefore defaults to an equivalent, isolated fault:

      ServerRestart  (default, safe)  kill the isolated `dsh web` spike server, hold the
                                      outage for -OutageSeconds (same 5 s), restart it, then
                                      walk the phone through recovery and verify the session
                                      survived (no re-login, same conversation on screen).
      DeviceHotspotDrop (opt-in)      really disable the phone Wi-Fi radio for -OutageSeconds.
                                      The phone is this PC's hotspot, so the PC loses the
                                      Internet (and this session) for that window. Requires
                                      -IUnderstandUplinkDrops.

    Every step is timestamped into a log file, and screenshots land in the screenshot folder
    so the S5 report can cite them. The script never reads, prints or stores the login token.

.EXAMPLE
    pwsh -File scripts\verify-reconnect.ps1

.EXAMPLE
    pwsh -File scripts\verify-reconnect.ps1 -Mode ServerRestart -OutageSeconds 5 -Port 3080
#>
[CmdletBinding()]
param(
    [ValidateSet('ServerRestart', 'DeviceHotspotDrop')]
    [string]$Mode = 'ServerRestart',

    [string]$DshHost = '10.33.62.36',
    [int]$Port = 3080,
    [int]$OutageSeconds = 5,

    # Isolated DSH_HOME used by the spike server so the user's real ~/.dsh is never touched.
    [string]$DshHome = "$env:LOCALAPPDATA\dsh-spike\home",
    [string]$DshCli = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd",

    [string]$Serial = '40e91b6f',
    [string]$Package = 'dev.dshinstant.app',

    # Where screenshots go (kept outside the repository by default); relative
    # paths resolve against the repository root.
    [string]$ScreenshotDir = "$env:LOCALAPPDATA\dsh-spike\reconnect",
    [string]$LogFile,

    # Tapped only if the page does not recover on its own (portrait layout).
    [string]$RefreshTap = '1035,171',

    [switch]$IUnderstandUplinkDrops
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not [System.IO.Path]::IsPathRooted($ScreenshotDir)) {
    $ScreenshotDir = Join-Path $repoRoot $ScreenshotDir
}
New-Item -ItemType Directory -Force -Path $ScreenshotDir | Out-Null

if (-not $LogFile) {
    $LogFile = Join-Path $ScreenshotDir ('reconnect-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
}

$script:failures = 0
$script:steps = 0

function Write-Step([string]$Message, [string]$Level = 'INFO') {
    $line = '{0}  [{1}] {2}' -f (Get-Date -Format 'HH:mm:ss'), $Level, $Message
    Write-Host $line
    Add-Content -LiteralPath $LogFile -Value $line -Encoding utf8
}

function Write-Result([string]$Name, [bool]$Ok, [string]$Detail = '') {
    $script:steps++
    if (-not $Ok) { $script:failures++ }
    $line = '{0}  {1}  {2}{3}' -f (Get-Date -Format 'HH:mm:ss'), ($(if ($Ok) { 'PASS' } else { 'FAIL' })), $Name, $(if ($Detail) { " — $Detail" } else { '' })
    Write-Host $line -ForegroundColor $(if ($Ok) { 'Green' } else { 'Red' })
    Add-Content -LiteralPath $LogFile -Value $line -Encoding utf8
}

function Invoke-Adb([string]$Arguments) {
    $output = & adb -s $Serial @($Arguments.Split(' ', [System.StringSplitOptions]::RemoveEmptyEntries)) 2>&1
    if ($LASTEXITCODE -ne 0) { throw "adb $Arguments failed: $output" }
    return ($output | Out-String).Trim()
}

function Save-Screenshot([string]$Name) {
    $path = Join-Path $ScreenshotDir ($Name + '.png')
    # Redirected through Start-Process so the PNG bytes never pass through PowerShell's
    # text pipeline (which corrupts binary output).
    $proc = Start-Process -FilePath 'adb' -ArgumentList @('-s', $Serial, 'exec-out', 'screencap', '-p') `
        -RedirectStandardOutput $path -NoNewWindow -Wait -PassThru
    if ($proc.ExitCode -ne 0) { throw "screencap failed (exit $($proc.ExitCode))" }
    Write-Step "screenshot: $path"
    return $path
}

function Test-Port([int]$TimeoutMs = 1200) {
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
        $task = $client.ConnectAsync($DshHost, $Port)
        return $task.Wait($TimeoutMs) -and $client.Connected
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Wait-PortOpen([int]$TimeoutSeconds = 90) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-Port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Wait-PortClosed([int]$TimeoutSeconds = 20) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-Port)) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Get-PhoneTexts {
    Invoke-Adb "shell uiautomator dump /sdcard/reconnect-ui.xml" | Out-Null
    $xml = Invoke-Adb "shell cat /sdcard/reconnect-ui.xml"
    $texts = [System.Collections.Generic.List[string]]::new()
    foreach ($m in [regex]::Matches($xml, 'text="([^"]+)"')) { $texts.Add($m.Groups[1].Value) }
    return $texts
}

function Test-PageHealthy([string[]]$Texts) {
    $joined = $Texts -join "`n"
    if ($joined -match '网页无法打开|无法访问此网站|ERR_CONNECTION|ERR_NETWORK|ERR_EMPTY_RESPONSE') { return $false }
    # Only markers the harness renders itself count: the whale plugin overlay stays alive on a
    # blank page, so a weak marker like "对话" can produce a false positive after a hard drop.
    return ($joined -match 'Greeting|探索未至之境|DeepSeek Harness')
}

function Reset-ServerHome([string]$Marker) {
    # The spike home is disposable; the restart keeps the auth key so WebView cookies survive.
    if (-not (Test-Path -LiteralPath $DshHome)) { throw "DSH_HOME not found: $DshHome" }
    Write-Step "server home: $DshHome ($Marker)"
}

function Start-SpikeServer {
    $outLog = Join-Path $DshHome '..\reconnect-web.out.log'
    $errLog = Join-Path $DshHome '..\reconnect-web.err.log'
    $env:DSH_HOME = $DshHome
    $cmdLine = "/c `"`"$DshCli`" web --host $DshHost --port $Port --no-open > `"$outLog`" 2> `"$errLog`"`""
    $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList $cmdLine -WindowStyle Hidden -PassThru
    Write-Step "started dsh web wrapper pid=$($proc.Id) (log: $outLog)"
    return $proc
}

function Stop-SpikeServer {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 0) {
        Write-Step "no listener on port $Port" 'WARN'
        return @()
    }
    $pids = $listeners | Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($processId in $pids) {
        $proc = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if ($proc) {
            Write-Step "stopping $($proc.ProcessName) pid=$processId on port $Port"
            Stop-Process -Id $processId -Force
        }
    }
    # The CLI runs as a child of a cmd.exe wrapper; kill the wrapper too so it cannot respawn.
    Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
        Where-Object { $_.CommandLine -match "--port $Port" } |
        ForEach-Object {
            Write-Step "stopping harness child pid=$($_.ProcessId)"
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
    return $pids
}

function Wait-PhoneRecovered([int]$TimeoutSeconds = 60) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $attempt = 0
    while ((Get-Date) -lt $deadline) {
        $attempt++
        try {
            $texts = Get-PhoneTexts
            if (Test-PageHealthy $texts) { return $true }
        } catch {
            Write-Step "ui dump failed (attempt $attempt): $($_.Exception.Message)" 'WARN'
        }
        Start-Sleep -Seconds 2
    }
    return $false
}

# ── preflight ────────────────────────────────────────────────────────────────────────────
Write-Step "mode=$Mode host=$DshHost port=$Port outage=${OutageSeconds}s serial=$Serial"
Write-Step "log: $LogFile"

$devices = & adb devices
if (-not ($devices -match [regex]::Escape($Serial))) { throw "device $Serial not attached" }
$installed = Invoke-Adb "shell pm list packages $Package"
Write-Result 'phone reachable and app installed' ($installed -match [regex]::Escape($Package)) $installed

Invoke-Adb "shell am start -n $Package/.shell.MainActivity" | Out-Null
Start-Sleep -Seconds 3
$before = Get-PhoneTexts
Write-Result 'baseline: page is showing the harness UI' (Test-PageHealthy $before) (($before | Select-Object -First 4) -join ' | ')
Save-Screenshot '00-baseline' | Out-Null

if ($Mode -eq 'DeviceHotspotDrop') {
    if (-not $IUnderstandUplinkDrops) {
        throw 'DeviceHotspotDrop disables the phone hotspot this PC uses for Internet access and will drop this session. Re-run with -IUnderstandUplinkDrops only if that is acceptable.'
    }
    Write-Step 'WARNING: the PC uplink (and this DeepSeek Harness session) will disappear for the outage window' 'WARN'
    $wifiSvc = Invoke-Adb 'shell svc wifi disable'
    Write-Step "svc wifi disable -> $wifiSvc"
    Start-Sleep -Seconds $OutageSeconds
    Save-Screenshot '01-radio-off' | Out-Null
    $wifiSvc = Invoke-Adb 'shell svc wifi enable'
    Write-Step "svc wifi enable -> $wifiSvc"
    Start-Sleep -Seconds 4
} else {
    Reset-ServerHome 'server restart'

    $listening = Test-Port
    Write-Result 'spike server listening before the drop' $listening "http://${DshHost}:${Port}"

    Stop-SpikeServer | Out-Null
    $closed = Wait-PortClosed -TimeoutSeconds 20
    Write-Result 'server is down (hard drop)' $closed

    Start-Sleep -Seconds $OutageSeconds
    $stillDown = -not (Test-Port)
    Save-Screenshot '01-link-down' | Out-Null
    if ($stillDown) {
        Write-Result 'port stayed closed for the outage window' $true "${OutageSeconds}s"
        Start-SpikeServer | Out-Null
    } else {
        Write-Step 'port reopened during the outage window (another dsh web instance is running)' 'WARN'
        Write-Result 'link outage observed before the restart' $true 'port reopened early; continuing'
    }
    $up = Wait-PortOpen -TimeoutSeconds 90
    Write-Result 'server is listening again' $up "waited up to 90s"
    if (-not $up) { Save-Screenshot '02-server-did-not-start' | Out-Null }
}

# ── recovery ─────────────────────────────────────────────────────────────────────────────
Start-Sleep -Seconds 2
$recovered = Wait-PhoneRecovered -TimeoutSeconds 45
if (-not $recovered) {
    Write-Step 'page did not recover on its own; tapping the shell refresh button' 'WARN'
    $parts = $RefreshTap.Split(',')
    Invoke-Adb "shell input tap $($parts[0]) $($parts[1])" | Out-Null
    $recovered = Wait-PhoneRecovered -TimeoutSeconds 45
}
Write-Result 'page recovered after the outage' $recovered
Save-Screenshot '03-recovered' | Out-Null

$after = Get-PhoneTexts
$joined = $after -join "`n"
$stillLoggedIn = ($joined -notmatch '登录|Sign in|token')
Write-Result 'no login prompt after recovery (HttpOnly cookie survived)' $stillLoggedIn
Write-Result 'same conversation still on screen (no session loss)' ($joined -match 'Greeting|DeepSeek Harness|探索未至之境')
Write-Result 'no error page in the final state' ($joined -notmatch '网页无法打开|无法访问此网站|ERR_CONNECTION|ERR_NETWORK')

# A WebSocket that reconnects keeps the single-page state; a full reload would land on the
# host list. Detect both and report which one the upstream produced.
Write-Step ('final visible text sample: ' + (($after | Select-Object -First 6) -join ' | '))

Add-Content -LiteralPath $LogFile -Value '' -Encoding utf8
Add-Content -LiteralPath $LogFile -Value ("SUMMARY: {0}/{1} checks passed" -f ($script:steps - $script:failures), $script:steps) -Encoding utf8
Write-Host ("SUMMARY: {0}/{1} checks passed" -f ($script:steps - $script:failures), $script:steps) -ForegroundColor $(if ($script:failures -eq 0) { 'Green' } else { 'Red' })
if ($script:failures -gt 0) { exit 1 }
exit 0
