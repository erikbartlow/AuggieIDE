[CmdletBinding()]
param(
    [string]$InnoCompiler = $env:INNO_SETUP_COMPILER,
    [string]$DependencyCache,
    [string]$OutputDirectory,
    [switch]$NoRestore
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$project = Join-Path $repoRoot 'desktop\AuggieIDE.WinForms.csproj'
$nodeVersion = '24.24.0'
$nodeArchiveName = "node-v$nodeVersion-win-x64.zip"
# SHA-256 published in the official Node.js 24.24.0 release manifest.
$nodeArchiveHash = '97CDE0E6F2BFC44422CDB37EA507CA06F257B8BD70852EE532D44684E46561FC'

if (-not $DependencyCache) { $DependencyCache = Join-Path $repoRoot '.auggie-ide\installer-cache' }
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $PSScriptRoot 'artifacts' }
$DependencyCache = [IO.Path]::GetFullPath($DependencyCache)
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $DependencyCache, $OutputDirectory | Out-Null

if (-not $InnoCompiler) {
    $compilerCommand = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($compilerCommand) { $InnoCompiler = $compilerCommand.Source }
}
if (-not $InnoCompiler) {
    $programFolders = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, (Join-Path $env:LOCALAPPDATA 'Programs')) |
        Where-Object { $_ }
    $compilerCandidates = foreach ($programFolder in $programFolders) {
        foreach ($version in @('Inno Setup 7', 'Inno Setup 6')) {
            $candidate = Join-Path $programFolder "$version\ISCC.exe"
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidate }
        }
    }
    $InnoCompiler = $compilerCandidates | Select-Object -First 1
}
if (-not $InnoCompiler -or -not (Test-Path -LiteralPath $InnoCompiler -PathType Leaf)) {
    throw 'Install Inno Setup 6.7 or newer and supply -InnoCompiler <path to ISCC.exe>, or set INNO_SETUP_COMPILER.'
}
$InnoCompiler = (Resolve-Path -LiteralPath $InnoCompiler).Path

$nodeArchive = Join-Path $DependencyCache $nodeArchiveName
if (-not (Test-Path -LiteralPath $nodeArchive -PathType Leaf)) {
    Write-Host "Downloading Node.js $nodeVersion..."
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$nodeVersion/$nodeArchiveName" -OutFile $nodeArchive
}
if ((Get-FileHash -LiteralPath $nodeArchive -Algorithm SHA256).Hash -ne $nodeArchiveHash) {
    throw "Node.js archive checksum mismatch. Remove $nodeArchive and rebuild."
}

$webView2 = Join-Path $DependencyCache 'MicrosoftEdgeWebview2Setup.exe'
if (-not (Test-Path -LiteralPath $webView2 -PathType Leaf)) {
    Write-Host 'Downloading the Microsoft Edge WebView2 Evergreen Bootstrapper...'
    Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $webView2
}
$signature = Get-AuthenticodeSignature -LiteralPath $webView2
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') {
    throw 'The Microsoft Edge WebView2 bootstrapper signature is invalid.'
}

$projectXml = [xml](Get-Content -LiteralPath $project -Raw)
$appVersion = [string]$projectXml.Project.PropertyGroup.Version
if ($appVersion -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') {
    throw "Invalid desktop app version: $appVersion"
}

# Each build gets a clean staging folder to keep old or unrelated files out of Setup.
$buildRoot = Join-Path $PSScriptRoot '.build'
$payload = Join-Path $buildRoot ([guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $payload | Out-Null

try {
    $publishArguments = @('publish', $project, '-c', 'Release', '-r', 'win-x64',
        '--self-contained', 'true', '-o', $payload, '-p:DebugType=None')
    if ($NoRestore) { $publishArguments += '--no-restore' }
    Write-Host 'Publishing the self-contained Windows desktop application...'
    & dotnet @publishArguments
    if ($LASTEXITCODE -ne 0) { throw "Desktop publish failed (exit code $LASTEXITCODE)." }

    $runtimeDirectory = Join-Path $payload 'runtime'
    New-Item -ItemType Directory -Force -Path $runtimeDirectory | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($nodeArchive)
    try {
        foreach ($file in @('node.exe', 'LICENSE')) {
            $entry = $archive.GetEntry("node-v$nodeVersion-win-x64/$file")
            if ($null -eq $entry) { throw "Node archive is missing $file." }
            $destination = Join-Path $runtimeDirectory $file
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destination, $true)
        }
    } finally {
        $archive.Dispose()
    }

    # Redistribute the runtime pack license and third-party notices with the app.
    $licenseDirectory = Join-Path $payload 'licenses'
    New-Item -ItemType Directory -Force -Path $licenseDirectory | Out-Null
    $assetsPath = Join-Path (Split-Path -Parent $project) 'obj\project.assets.json'
    $assets = Get-Content -LiteralPath $assetsPath -Raw | ConvertFrom-Json
    $runtimePacks = $assets.project.frameworks.PSObject.Properties.Value.downloadDependencies |
        Where-Object { $_.name -match '\.Runtime\.win-x64$' }
    foreach ($pack in $runtimePacks) {
        $packVersion = ($pack.version.Trim('[', ']').Split(',')[0]).Trim()
        foreach ($packageFolder in $assets.packageFolders.PSObject.Properties.Name) {
            $packagePath = Join-Path $packageFolder "$($pack.name.ToLowerInvariant())\$packVersion"
            if (-not (Test-Path -LiteralPath $packagePath -PathType Container)) { continue }
            Get-ChildItem -LiteralPath $packagePath -File |
                Where-Object { $_.Name -match '^LICENSE(\.TXT)?$|^THIRD-PARTY-NOTICES\.TXT$' } |
                ForEach-Object {
                    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $licenseDirectory "$($pack.name)-$($_.Name)")
                }
            break
        }
    }

    if (-not (Test-Path -LiteralPath (Join-Path $payload 'AuggieIDE.WinForms.exe')) -or
        -not (Test-Path -LiteralPath (Join-Path $payload 'backend\server.js')) -or
        -not (Test-Path -LiteralPath (Join-Path $payload 'runtime\node.exe'))) {
        throw 'The installer payload is incomplete.'
    }

    Write-Host 'Compiling Auggie IDE Setup...'
    $compilerArguments = @("/DAppVersion=$appVersion", "/DPayloadDir=$payload",
        "/DWebView2Bootstrapper=$webView2", "/DInstallerOutputDir=$OutputDirectory",
        (Join-Path $PSScriptRoot 'AuggieIDE.iss'))
    & $InnoCompiler @compilerArguments
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed (exit code $LASTEXITCODE)." }

    $setup = Join-Path $OutputDirectory "AuggieIDE-Setup-$appVersion-x64.exe"
    $hash = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $([IO.Path]::GetFileName($setup))" | Set-Content -LiteralPath "$setup.sha256" -Encoding ascii
    Write-Host "Installer: $setup"
    Write-Host "SHA-256: $hash"
} finally {
    # Only remove the unique build directory created by this invocation.
    if (Test-Path -LiteralPath $payload) {
        $resolvedRoot = (Resolve-Path -LiteralPath $buildRoot).Path
        $resolvedPayload = (Resolve-Path -LiteralPath $payload).Path
        if ((Split-Path -Parent $resolvedPayload) -eq $resolvedRoot) {
            Remove-Item -LiteralPath $resolvedPayload -Recurse -Force
        }
    }
}
