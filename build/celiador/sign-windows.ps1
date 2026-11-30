# Celiador: Authenticode-sign the files a catalog lists, with a code-signing
# certificate file (.pfx) and signtool. Used by the Release (Windows) workflow
# when the CELIADOR_WIN_CERT_PFX secret is set; with Azure Artifact (Trusted)
# Signing configured instead, the workflow hands the same catalog to
# Azure/artifact-signing-action and this script is not used.
#
# A catalog is a text file with one path per line, relative to the catalog's own
# directory (the format artifact-signing-action's `files-catalog` reads too).
#
#   pwsh build/celiador/sign-windows.ps1 -Catalog <file> [-Description Celiador]
#
# Environment:
#   CELIADOR_WIN_CERT_PFX           base64 of the .pfx (certificate + private key)
#   CELIADOR_WIN_CERT_PASSWORD      its password
#   CELIADOR_WIN_TIMESTAMP_URL      RFC 3161 timestamp server (default http://timestamp.digicert.com)
param(
	[Parameter(Mandatory = $true)][string] $Catalog,
	[string] $Description = "Celiador"
)
$ErrorActionPreference = "Stop"

if (-not $env:CELIADOR_WIN_CERT_PFX) { throw "CELIADOR_WIN_CERT_PFX is not set" }
$timestamp = if ($env:CELIADOR_WIN_TIMESTAMP_URL) { $env:CELIADOR_WIN_TIMESTAMP_URL } else { "http://timestamp.digicert.com" }

# The newest Windows SDK signtool on the machine (hosted Windows images ship several).
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
	Sort-Object { [version]($_.Directory.Parent.Name) } -ErrorAction SilentlyContinue |
	Select-Object -Last 1
if (-not $signtool) { throw "signtool.exe not found under the Windows 10 SDK" }

$base = Split-Path -Parent (Resolve-Path $Catalog)
$files = @(Get-Content $Catalog | Where-Object { $_.Trim() } | ForEach-Object { Join-Path $base $_.Trim() })
if ($files.Count -eq 0) { Write-Host "Nothing to sign in $Catalog"; exit 0 }

$pfx = Join-Path $env:RUNNER_TEMP ("celiador-sign-" + [guid]::NewGuid() + ".pfx")
[IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:CELIADOR_WIN_CERT_PFX))
try {
	Write-Host "Signing $($files.Count) file(s) with $($signtool.FullName)"
	# Batches keep the command line well under Windows' 32k character limit.
	for ($i = 0; $i -lt $files.Count; $i += 40) {
		$batch = $files[$i..([Math]::Min($i + 39, $files.Count - 1))]
		& $signtool.FullName sign /f $pfx /p $env:CELIADOR_WIN_CERT_PASSWORD /fd SHA256 /tr $timestamp /td SHA256 /d $Description @batch
		if ($LASTEXITCODE) { throw "signtool sign failed with exit code $LASTEXITCODE" }
	}
} finally {
	Remove-Item -Force $pfx -ErrorAction SilentlyContinue
}
