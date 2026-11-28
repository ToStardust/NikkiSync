param([string]$OutputDirectory = 'release\NikkiSync-Portable', [string]$BunExecutable = 'bun', [string]$DesktopVersion = '1.0.39', [long]$DesktopBuild = 2026111107, [switch]$IncludeWeChatLiveTools, [switch]$IncludeWeChatMotionTools, [ValidateSet('AppOnly', 'AppAndMiniProgram')][string]$ClientEdition = 'AppAndMiniProgram', [scriptblock]$WindowsSigner, [string]$LocalDecoderDll, [string]$FullIconPack, [switch]$SharedWeChatPort)

$ErrorActionPreference = 'Stop'

# The caller supplies a certificate-store, hardware-token or managed signing command.
# Require an embedded, trusted and timestamped signature on each staged executable.
function Invoke-WindowsSigning([string]$Path) {
  $previousExitCode = $global:LASTEXITCODE
  try {
    $global:LASTEXITCODE = 0
    & $WindowsSigner $Path | Out-Host
    if ($global:LASTEXITCODE -ne 0) {
      throw "Signing command failed for $(Split-Path -Leaf $Path): $global:LASTEXITCODE"
    }
  } finally {
    $global:LASTEXITCODE = $previousExitCode
  }
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or $null -eq $signature.TimeStamperCertificate) {
    throw "Missing valid embedded, timestamped Authenticode signature for $(Split-Path -Leaf $Path) ($($signature.Status))."
  }
}
if ($ClientEdition -eq 'AppOnly' -and ($IncludeWeChatLiveTools -or $IncludeWeChatMotionTools)) { throw 'App-only edition must not contain WeChat media tools.' }
if ($ClientEdition -eq 'AppOnly' -and $SharedWeChatPort) { throw 'A shared WeChat port requires the Mini Program edition.' }
$appOnlyDefine = if ($ClientEdition -eq 'AppOnly') { 'true' } else { 'false' }
$sharedWeChatDefine = if ($SharedWeChatPort) { 'true' } else { 'false' }
$workspace = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$xdeltaTool = Join-Path $workspace 'assets\tools\xdelta3\xdelta3.exe'
if ((Get-FileHash -LiteralPath $xdeltaTool -Algorithm SHA256).Hash -ne '732980D52F9220DC81817CCDD0C295EADCE8A0048A24C2A771A73F791AC824E9') {
  throw 'The bundled xdelta3 tool differs from the reviewed 3.2.2 Windows x64 release.'
}
if ($LocalDecoderDll) {
  $LocalDecoderDll = (Resolve-Path -LiteralPath $LocalDecoderDll).Path
  if ((Get-FileHash -LiteralPath $LocalDecoderDll -Algorithm SHA256).Hash -ne '91A9AFFE5295524AE99CEE1174270C0FADC202B138F45F3B6C9EC36754191514') {
    throw 'The local decoder DLL does not match the approved Nikki Albums v3.012.02 artifact.'
  }
}
if ($FullIconPack) {
  $FullIconPack = (Resolve-Path -LiteralPath $FullIconPack).Path
  $fullHash = (Get-FileHash -LiteralPath $FullIconPack -Algorithm SHA256).Hash
  if ((Get-Item -LiteralPath $FullIconPack).Length -ne 77678905 -or
      $fullHash -ne 'DDD70FBF87EBEB9722E37365A76A5D159951F1104C2E378578316E884E840B4F') {
    throw 'Full icon pack does not match the approved r3 snapshot.'
  }
}
$pinnedBun = Join-Path $workspace 'out\bun-baseline-1.4.1\bun-windows-x64-baseline\bun.exe'
if ($BunExecutable -eq 'bun' -and (Test-Path -LiteralPath $pinnedBun)) { $BunExecutable = $pinnedBun }
if ($BunExecutable -ne 'bun') { $BunExecutable = (Resolve-Path -LiteralPath $BunExecutable).Path }
$bunVersion = (& $BunExecutable --version).Trim()
if ($LASTEXITCODE -ne 0 -or [version]($bunVersion.Split('-')[0]) -lt [version]'1.4.1') { throw 'Bun 1.4.1 or newer is required: older Node-compatible HTTPS upgrade sockets can silently discard the realtime handshake. Use the baseline Windows runtime.' }
$releaseRoot = [IO.Path]::GetFullPath((Join-Path $workspace 'release'))
$release = [IO.Path]::GetFullPath((Join-Path $workspace $OutputDirectory))
if (-not $release.StartsWith($releaseRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Output must be inside workspace/release.' }
if ((Test-Path -LiteralPath $release) -and @(Get-ChildItem -LiteralPath $release -Force).Count -gt 0) { throw 'Choose a new empty output directory; used releases can contain private browser data.' }
# Clean allowlisted staging only. Never copy a release tree, AppData, browser profile or game data.
$build = Join-Path $workspace ('out\portable-build-' + [Guid]::NewGuid().ToString('N'))
$payload = Join-Path $build 'payload'
$published = Join-Path $build 'published'
New-Item -ItemType Directory -Force $payload | Out-Null
New-Item -ItemType Directory -Force (Join-Path $payload 'runtime') | Out-Null
Push-Location $workspace
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'Project build failed.' }
  dotnet restore (Join-Path $PSScriptRoot 'NikkiSync.WindowsShell.csproj') -r win-x64 -p:SelfContained=true -p:PublishSingleFile=true -p:NuGetAudit=false
  if ($LASTEXITCODE -ne 0) { throw 'Runtime dependency restore failed.' }
  & (Join-Path $workspace 'scripts\build-service-icon.ps1')
  Push-Location (Join-Path $workspace 'apps\pc-companion')
  try {
    $compilerRuntime = @()
    if ($BunExecutable -ne 'bun') { $compilerRuntime = @("--compile-executable-path=$BunExecutable") }
    & $BunExecutable build --compile --compile-exec-argv="--smol" --target=bun-windows-x64-baseline "--define=NIKKISYNC_APP_ONLY=$appOnlyDefine" "--define=NIKKISYNC_WECHAT_SHARED_PORT=$sharedWeChatDefine" @compilerRuntime --windows-hide-console --windows-icon (Join-Path $PSScriptRoot 'Assets\service.ico') --windows-title=NikkiSyncPCService --windows-description=InfinityNikkiPhotoSyncBackgroundService --outfile (Join-Path $payload 'runtime\NikkiSync-PC-service.exe') src/windows-app.ts
    if ($LASTEXITCODE -ne 0) { throw 'Service compilation failed.' }
  } finally { Pop-Location }
  if ($WindowsSigner) { Invoke-WindowsSigning (Join-Path $payload 'runtime\NikkiSync-PC-service.exe') }
  $sources = [ordered]@{
    'runtime/migrations/0001_initial.sql' = 'packages\database\migrations\0001_initial.sql'
    'runtime/wechat/resize-preview.ps1' = 'tools\wechat-gallery\resize-preview.ps1'
    'runtime/wechat/rotate-png.ps1' = 'tools\wechat-gallery\rotate-png.ps1'
    'runtime/wechat/resize-icon.ps1' = 'tools\wechat-gallery\resize-icon.ps1'
    'runtime/wechat/THIRD_PARTY_LICENSES.txt' = 'apps\wechat-mini-program\miniprogram\lib\THIRD_PARTY_LICENSES.txt'
    'runtime/wechat/THIRD_PARTY.md' = 'apps\wechat-mini-program\miniprogram\lib\THIRD_PARTY.md'
    'runtime/branding/momo-camera.png' = 'assets\branding\momo-camera.png'
    'runtime/legal/PRIVACY_POLICY.md' = 'docs\store-submission\PRIVACY_POLICY.md'
    'runtime/legal/USER_AGREEMENT.md' = 'docs\store-submission\USER_AGREEMENT.md'
    'runtime/legal/PERMISSIONS_DATA.md' = 'docs\store-submission\PERMISSIONS_DATA.md'
    'runtime/legal/SDK_SERVICES.md' = 'docs\store-submission\SDK_SERVICES.md'
    'runtime/PORTABLE_NOTICES.md' = 'apps\windows-shell\PORTABLE_NOTICES.md'
    'runtime/licenses/BUN-LICENSE.md' = 'assets\licenses\BUN-LICENSE.md'
    'runtime/licenses/qrcode-LICENSE' = 'node_modules\qrcode\license'
    'runtime/licenses/dijkstrajs-LICENSE' = 'node_modules\dijkstrajs\LICENSE.md'
    'runtime/licenses/pngjs-LICENSE' = 'node_modules\pngjs\LICENSE'
    'runtime/tools/xdelta3.exe' = 'assets\tools\xdelta3\xdelta3.exe'
    'runtime/licenses/xdelta3-LICENSE' = 'assets\tools\xdelta3\LICENSE'
  }
  foreach ($entry in $sources.GetEnumerator()) {
    $destination = Join-Path $payload $entry.Key
    New-Item -ItemType Directory -Force (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath (Join-Path $workspace $entry.Value) -Destination $destination
  }
  if ($LocalDecoderDll) {
    Copy-Item -LiteralPath $LocalDecoderDll -Destination (Join-Path $payload 'runtime\nuan5_decryption.dll')
  }
  $filterPack = Join-Path $workspace 'assets\photo-filter-icons'
  $filterManifest = Join-Path $filterPack 'manifest.json'
  $filterEntries = (Get-Content -LiteralPath $filterManifest -Raw | ConvertFrom-Json).effectEntries
  $filterDestination = Join-Path $payload 'runtime\photo-filter-icons'
  New-Item -ItemType Directory -Force -Path (Join-Path $filterDestination 'effects') | Out-Null
  foreach ($entry in $filterEntries) {
    if ($entry.file -cnotmatch '^effects/filter-[1-9][0-9]{0,11}\.webp$') { throw 'Unexpected filter icon path.' }
    $icon = Join-Path $filterPack $entry.file
    if ((Get-FileHash -LiteralPath $icon -Algorithm SHA256).Hash -ne $entry.sha256) { throw 'Filter icon hash mismatch.' }
    Copy-Item -LiteralPath $icon -Destination (Join-Path $filterDestination $entry.file)
  }
  Copy-Item -LiteralPath $filterManifest -Destination (Join-Path $filterDestination 'manifest.json')
  if ($ClientEdition -ne 'AppOnly') { Copy-Item -LiteralPath (Join-Path $workspace 'assets\branding\wechat-mini-entry.png') -Destination (Join-Path $payload 'runtime\branding\wechat-mini-entry.png') }
  if ($IncludeWeChatLiveTools -or $IncludeWeChatMotionTools) {
    $liveDirectory = Join-Path $payload 'runtime\wechat\media'
    New-Item -ItemType Directory -Path $liveDirectory | Out-Null
    $liveFfmpeg = (Get-Command ffmpeg -CommandType Application -ErrorAction Stop).Source
    $liveDistribution = Split-Path -Parent (Split-Path -Parent $liveFfmpeg)
    Copy-Item -LiteralPath $liveFfmpeg -Destination (Join-Path $liveDirectory 'ffmpeg.exe')
    if ($IncludeWeChatLiveTools) {
      $liveFfprobe = (Get-Command ffprobe -CommandType Application -ErrorAction Stop).Source
      Copy-Item -LiteralPath $liveFfprobe -Destination (Join-Path $liveDirectory 'ffprobe.exe')
    }
    foreach ($notice in @('LICENSE', 'README.txt')) {
      Copy-Item -LiteralPath (Join-Path $liveDistribution $notice) -Destination (Join-Path $liveDirectory $notice)
    }
  }
  $assets = Get-Content (Join-Path $PSScriptRoot 'obj\project.assets.json') -Raw | ConvertFrom-Json
  $packageRoots = @($assets.packageFolders.PSObject.Properties.Name)
  $downloads = @($assets.project.frameworks.PSObject.Properties.Value.downloadDependencies)
  foreach ($dependency in $downloads | Where-Object { $_.name -match '^Microsoft\.(NETCore|WindowsDesktop)\.App\.Runtime\.win-x64$' }) {
    $version = $dependency.version.Trim('[', ']') -split ',' | Select-Object -First 1
    $relativePackage = $dependency.name.ToLowerInvariant() + '\' + $version.Trim()
    $directory = @($packageRoots | ForEach-Object { Join-Path $_ $relativePackage } | Where-Object { Test-Path -LiteralPath $_ -PathType Container }) | Select-Object -First 1
    if (-not $directory) { throw 'Missing runtime license source.' }
    foreach ($notice in Get-ChildItem -LiteralPath $directory -File | Where-Object Name -Match '^(LICENSE|THIRD-PARTY-NOTICES)') {
      Copy-Item -LiteralPath $notice.FullName -Destination (Join-Path $payload ('runtime\licenses\' + $dependency.name + '-' + $notice.Name))
    }
  }
  $webviewPackage = $assets.libraries.PSObject.Properties.Name | Where-Object { $_ -like 'Microsoft.Web.WebView2/*' } | Select-Object -First 1
  $webviewDirectory = @($packageRoots | ForEach-Object { Join-Path $_ $webviewPackage.ToLowerInvariant().Replace('/', '\') } | Where-Object { Test-Path -LiteralPath $_ -PathType Container }) | Select-Object -First 1
  foreach ($name in @('LICENSE.txt', 'NOTICE.txt')) {
    Copy-Item -LiteralPath (Join-Path $webviewDirectory $name) -Destination (Join-Path $payload ('runtime\licenses\WebView2-' + $name))
  }
  Add-Type -AssemblyName System.IO.Compression
  $files = @(Get-ChildItem -LiteralPath (Join-Path $payload 'runtime') -File -Recurse | Sort-Object FullName)
  $manifestFiles = @()
  $archivePath = Join-Path $payload 'runtime.zip'
  $zipStream = [IO.File]::Open($archivePath, [IO.FileMode]::CreateNew)
  $zip = New-Object IO.Compression.ZipArchive($zipStream, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($file in $files) {
      $relative = $file.FullName.Substring($payload.Length + 1).Replace('\', '/')
      $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
      $manifestFiles += @{ Path = $relative; Length = $file.Length; Sha256 = $hash }
      $entry = $zip.CreateEntry($relative, [IO.Compression.CompressionLevel]::Optimal)
      $input = [IO.File]::OpenRead($file.FullName)
      $output = $entry.Open()
      try { $input.CopyTo($output) } finally { $input.Dispose(); $output.Dispose() }
    }
  } finally { $zip.Dispose(); $zipStream.Dispose() }
  $manifest = @{ ArchiveSha256 = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash; Files = $manifestFiles }
  [IO.File]::WriteAllText((Join-Path $payload 'runtime.json'), ($manifest | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  $iconResourceOption = @()
  if ($FullIconPack) { $iconResourceOption += "-p:PortableIconPackPath=$FullIconPack" }
  dotnet publish (Join-Path $PSScriptRoot 'NikkiSync.WindowsShell.csproj') --no-restore -c Release -r win-x64 --self-contained true -o $published -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -p:DebugType=None -p:DebugSymbols=false "-p:Version=$DesktopVersion" "-p:DesktopBuild=$DesktopBuild" "-p:PortablePayloadDirectory=$payload" @iconResourceOption
  if ($LASTEXITCODE -ne 0) { throw 'Self-contained host publish failed.' }
  $hostExe = Join-Path $published 'NikkiSync.WindowsShell.exe'
  if (-not (Test-Path -LiteralPath $hostExe -PathType Leaf)) { throw 'Missing published host.' }
  $looseFiles = @(Get-ChildItem -LiteralPath $published -File -Recurse | Where-Object { $_.FullName -ne $hostExe -and $_.Extension -ne '.xml' })
  if ($looseFiles.Count) { throw ('Unbundled dependency: ' + ($looseFiles.Name -join ', ')) }
  if ($WindowsSigner) { Invoke-WindowsSigning $hostExe }
  New-Item -ItemType Directory -Force $release | Out-Null
  $final = Join-Path $release 'NikkiSync-PC.exe'
  Copy-Item -LiteralPath $hostExe -Destination $final
  if (@(Get-ChildItem -LiteralPath $release -Force).Count -ne 1) { throw 'Portable output must contain exactly one file.' }
  [IO.File]::WriteAllText((Join-Path $build 'build-report.json'), (@{ executable = $final; bytes = (Get-Item -LiteralPath $final).Length; sha256 = (Get-FileHash -LiteralPath $final).Hash; embeddedIconPack = [bool]$FullIconPack; manifest = $manifest } | ConvertTo-Json -Depth 8))
  Write-Output "Portable executable: $final"
  if ($FullIconPack) { Write-Output 'Initial r3 icon pack is embedded in the single EXE.' }
  Write-Output "Build report: $build\build-report.json"
} finally { Pop-Location }
