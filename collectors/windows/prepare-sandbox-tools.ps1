[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Installer,
    [Parameter(Mandatory=$true)][string]$WinAppDirectory,
    [string]$QueueDirectory = $env:HUIBEI_QUEUE_HOME,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
if (!$QueueDirectory) { $QueueDirectory = Join-Path $PSScriptRoot '.collector' }
$installerName = 'DoReMi_4KVD_x64_V6.8.86.exe'
$cliHashes = [ordered]@{
    'winapp.exe' = '2F39DE49B8AE37017D1C7B168883834F7A7EB607FACC8C1DE62AB114454892E7'
    'WinApp.DevTools.Managed.dll' = '198E00E7F5107A250435DEE21FE7057FA9CAA223E2B9387969886E7BAE56AB67'
    'WinApp.DevTools.Native.dll' = '7F948369250A44627D688E3DD183657D769651DFA2D7E9A16A9B42A03FF39476'
    'libHarfBuzzSharp.dll' = '9A5AE7EEFC92A2D53F9A394A5B77280C9F4482CF9AEE65A5ACA2D2A775C03D76'
    'libSkiaSharp.dll' = 'A0CCA85EF884BBDA819DB7A532EE93499D282EFC2AE0EBE373241476FE66AE40'
    'winapp-devtools-schema.json' = '30628E9F1302FF704A03C0169421880FB8B720DCFC3E67D54250E2724793D5DD'
}
$files = @([pscustomobject]@{
    Source=$Installer; Subdirectory='sandbox-setup'; Name=$installerName
    Hash='E53E2AC7177A8293E308296F7C0B3BABB9D39A92099D3AA727AA9CF316C219EB'
})
foreach ($entry in $cliHashes.GetEnumerator()) {
    $files += [pscustomobject]@{Source=(Join-Path $WinAppDirectory $entry.Key); Subdirectory='winapp-cli'; Name=$entry.Key; Hash=$entry.Value}
}
foreach ($file in $files) {
    if ((Get-FileHash -LiteralPath $file.Source -Algorithm SHA256).Hash -ne $file.Hash) {
        throw "Unexpected SHA-256 for $($file.Name). Supply the matching installer or CLI distribution."
    }
    if (!$CheckOnly) {
        $destination = Join-Path (Join-Path $QueueDirectory $file.Subdirectory) $file.Name
        if ((Test-Path -LiteralPath $destination) -and (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $file.Hash) {
            throw "A different version of $($file.Name) is already present at the station."
        }
    }
}
if ($CheckOnly) { Write-Output 'Verified the installer and six CLI files.'; return }
foreach ($file in $files) {
    $directory = Join-Path $QueueDirectory $file.Subdirectory
    [IO.Directory]::CreateDirectory($directory) | Out-Null
    $destination = Join-Path $directory $file.Name
    if (!(Test-Path -LiteralPath $destination)) { Copy-Item -LiteralPath $file.Source -Destination $destination }
}
Write-Output 'Sandbox prerequisites are ready.'
