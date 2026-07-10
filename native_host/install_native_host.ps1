param(
    [string]$ExtensionId = "nmdilmmnfmdjjklfjoliphbbnhbnagfl"
)

$ErrorActionPreference = "Stop"

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$HostName = "com.web_ai_agent.host"
$Launcher = Join-Path $PSScriptRoot "web_ai_agent_host.bat"
$ManifestPath = Join-Path $PSScriptRoot "$HostName.json"

$Manifest = @{
    name = $HostName
    description = "Web AI Agent native host"
    path = $Launcher
    type = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}

$Json = $Manifest | ConvertTo-Json -Depth 5
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ManifestPath, $Json, $Utf8NoBom)

$RegistryKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Yandex\YandexBrowser\NativeMessagingHosts\$HostName"
)

foreach ($Key in $RegistryKeys) {
    New-Item -Path $Key -Force | Out-Null
    $RegPath = $Key -replace "^HKCU:\\", "HKCU\"
    & reg.exe add $RegPath /ve /d $ManifestPath /f | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to write registry key: $RegPath"
    }
}

Write-Output "Native host installed: $HostName"
Write-Output "Extension ID: $ExtensionId"
Write-Output "Manifest: $ManifestPath"
Write-Output "Extension folder: $(Join-Path $Root 'extension')"
