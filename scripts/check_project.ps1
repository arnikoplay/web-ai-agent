$ErrorActionPreference = "Stop"

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

Write-Output "Checking JavaScript syntax..."
$JsFiles = Get-ChildItem -Path "extension" -Filter "*.js" -File
foreach ($File in $JsFiles) {
    node --check $File.FullName | Out-Null
}

Write-Output "Running agent_core tests..."
node "tests\agent_core.test.js"

Write-Output "Checking Python syntax..."
python -m py_compile "native_host\web_ai_agent_native_host.py"

Write-Output "Running Python smoke tests..."
python "tests\test_native_host.py"

Write-Output "Checking PowerShell script syntax..."
$PowerShellScripts = @(
    "setup_windows.ps1",
    "native_host\install_native_host.ps1",
    "scripts\check_project.ps1"
)
foreach ($Script in $PowerShellScripts) {
    $Tokens = $null
    $Errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $Root $Script),
        [ref]$Tokens,
        [ref]$Errors
    ) | Out-Null
    if ($Errors.Count -gt 0) {
        $Errors | ForEach-Object { Write-Error "$Script`: $($_.Message)" }
        throw "PowerShell parser found errors."
    }
}

Write-Output "Checking manifest JSON..."
$Manifest = Get-Content -Raw -Encoding UTF8 "extension\manifest.json" | ConvertFrom-Json
if (-not $Manifest.manifest_version -or -not $Manifest.name) {
    throw "Invalid extension manifest."
}

Write-Output "Checking native host ping framing..."
$PingScript = @'
import json
import struct
import subprocess
import sys

process = subprocess.Popen(
    [sys.executable, "native_host/web_ai_agent_native_host.py"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
payload = json.dumps({"id": "smoke-1", "type": "ping"}).encode("utf-8")
process.stdin.write(struct.pack("<I", len(payload)) + payload)
process.stdin.flush()
length_raw = process.stdout.read(4)
if len(length_raw) != 4:
    raise SystemExit("native host did not return a length frame")
length = struct.unpack("<I", length_raw)[0]
response = json.loads(process.stdout.read(length).decode("utf-8"))
process.kill()
if not response.get("ok"):
    raise SystemExit(response)
print(response)
'@
$PingScript | python -

Write-Output "Checking installed Python packages..."
python -m pip check

Write-Output "Project checks passed."
