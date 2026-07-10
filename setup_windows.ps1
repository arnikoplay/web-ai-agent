$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

function Require-Command {
    param([string]$Name, [string]$InstallHint)

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "$Name was not found. $InstallHint"
    }
}

Require-Command "python" "Install Python 3.11+ and enable Add Python to PATH."

if (-not (Test-Path ".env")) {
    if (Test-Path ".env.example") {
        Copy-Item ".env.example" ".env"
        Write-Warning ".env was not found, created from .env.example."
    } else {
        throw ".env was not found."
    }
}

$EnvValues = @{}
Get-Content -Encoding UTF8 ".env" | ForEach-Object {
    if ($_ -match "^\s*([^#=]+)=(.*)$") {
        $EnvValues[$matches[1].Trim()] = $matches[2].Trim()
    }
}

$MissingApiKeys = @()
foreach ($Name in @("AGENT_API_KEY", "VOICE_API_KEY")) {
    if ([string]::IsNullOrWhiteSpace($EnvValues[$Name])) {
        $MissingApiKeys += $Name
    }
}
if ($MissingApiKeys.Count -gt 0) {
    Write-Warning "API keys are empty in .env: $($MissingApiKeys -join ', '). Install will continue, but the agent will not work until keys are inserted."
    Write-Output "Open .env and fill AGENT_API_KEY and VOICE_API_KEY with the key sent separately."
}

Write-Output "Installing Python dependencies..."
python -m pip install --upgrade pip
python -m pip install -r requirements.txt

Write-Output "Installing browser native host..."
powershell -NoProfile -ExecutionPolicy Bypass -File ".\native_host\install_native_host.ps1"

Write-Output "Running project checks..."
powershell -NoProfile -ExecutionPolicy Bypass -File ".\scripts\check_project.ps1"

$ExtensionPath = Join-Path $Root "extension"
Write-Output ""
Write-Output "Setup finished."
Write-Output "Open your browser extensions page, enable Developer Mode, and load this unpacked extension folder:"
Write-Output $ExtensionPath
Write-Output ""
Write-Output "Chrome: chrome://extensions"
Write-Output "Edge:   edge://extensions"

try {
    Start-Process "chrome://extensions"
} catch {
    Write-Output "Could not open the extensions page automatically."
}
