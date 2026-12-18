param(
    [int]$Port = 4317,
    [string]$Workspace = $PSScriptRoot,
    [switch]$Web
)

$ErrorActionPreference = 'Stop'
$workspacePath = (Resolve-Path -LiteralPath $Workspace).Path
$env:PORT = "$Port"
$env:AUGGIE_IDE_WORKSPACE = $workspacePath

if (-not $Web) {
    $desktopExe = Join-Path $PSScriptRoot 'desktop\bin\Release\net10.0-windows\AuggieIDE.WinForms.exe'
    if (-not (Test-Path -LiteralPath $desktopExe)) {
        $solution = Join-Path $PSScriptRoot 'AuggieIDE.sln'
        & dotnet build $solution -c Release
        if ($LASTEXITCODE -ne 0) { throw 'Auggie IDE could not build. Check the build output.' }
    }
    # Windows command-line quoting doubles trailing backslashes before a quote.
    $quotedWorkspace = '"' + ($workspacePath -replace '(\\+)$', '$1$1') + '"'
    Start-Process -FilePath $desktopExe -ArgumentList "--workspace $quotedWorkspace"
    return
}

$ideUrl = "http://127.0.0.1:$Port"
$nodePath = (Get-Command node -ErrorAction Stop).Source
$serverPath = Join-Path $PSScriptRoot 'server.js'

try {
    $existing = Invoke-RestMethod "$ideUrl/api/state" -TimeoutSec 2
    if ($null -eq $existing.workspaces) { throw 'Port is in use by a different application.' }
} catch {
    $serverProcess = Start-Process -FilePath $nodePath -ArgumentList ('"' + $serverPath + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
    $ready = $false
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if ($serverProcess.HasExited) { throw "Auggie IDE could not start (exit code $($serverProcess.ExitCode)). Run npm start to see the server output." }
        try {
            $null = Invoke-RestMethod "$ideUrl/api/state" -TimeoutSec 1
            $ready = $true
            break
        } catch { Start-Sleep -Milliseconds 200 }
    }
    if (-not $ready) { throw 'Auggie IDE did not become ready. Run npm start to see the server output.' }
}

$browsers = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
)
$browser = $browsers | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--app=$ideUrl"
} else {
    Start-Process $ideUrl
}
