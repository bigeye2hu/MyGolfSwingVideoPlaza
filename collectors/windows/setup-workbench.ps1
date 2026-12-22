[CmdletBinding()]
param(
    [uri]$WorkbenchUrl,
    [switch]$Production,
    [Parameter(Mandatory=$true)][ValidateLength(1,160)][string]$OrgId,
    [Parameter(Mandatory=$true)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_.-]{2,39}$')][string]$Username,
    [uri]$ApiUrl,
    [string]$QueueDirectory = $env:HUIBEI_QUEUE_HOME
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Requires the Windows account that runs the collector.' }
if (!$QueueDirectory) { $QueueDirectory = Join-Path $PSScriptRoot '.collector' }
$OrgId = $OrgId.Trim()
$Username = $Username.Trim().ToLowerInvariant()
if (!$OrgId) { throw 'Specify the collector organization ID.' }
function Test-StagingUri([uri]$Address) {
    if (!$Address.IsAbsoluteUri -or $Address.Scheme -ne 'https' -or $Address.UserInfo -or $Address.Query -or $Address.DnsSafeHost.EndsWith('.')) { return $false }
    $site = $Address.DnsSafeHost.ToLowerInvariant()
    if ($env:HUIBEI_PRODUCTION_ORIGIN -and ($site -replace '^www\.','') -eq (([uri]$env:HUIBEI_PRODUCTION_ORIGIN).DnsSafeHost -replace '^www\.','')) { return $false }
    if ($env:HUIBEI_PRODUCTION_ORG -and $site.Contains($env:HUIBEI_PRODUCTION_ORG)) { return $false }
    return $site.EndsWith('.invalid') -or $Address.GetLeftPart([UriPartial]::Authority) -ceq $env:HUIBEI_STAGING_ORIGIN
}
if ($Production) {
    if (!$env:HUIBEI_PRODUCTION_ORIGIN -or !$env:HUIBEI_PRODUCTION_ORG -or $OrgId -cne $env:HUIBEI_PRODUCTION_ORG) { throw 'Configure the expected production origin and organization for this Windows account.' }
    $targetOrigin = [uri]$env:HUIBEI_PRODUCTION_ORIGIN
    if ($targetOrigin.Scheme -cne 'https' -or $targetOrigin.GetLeftPart([UriPartial]::Authority) -cne $env:HUIBEI_PRODUCTION_ORIGIN) { throw 'Production origin must be an HTTPS origin without a path.' }
    $expectedPage = [uri]::new($targetOrigin,'/plaza/content-workbench.html')
    if (!$WorkbenchUrl) { $WorkbenchUrl = $expectedPage }
    if ($WorkbenchUrl.AbsoluteUri -cne $expectedPage.AbsoluteUri) { throw 'Unexpected production workbench URL.' }
} elseif (!$WorkbenchUrl -or !(Test-StagingUri $WorkbenchUrl)) { throw 'Specify the isolated HTTPS workbench URL, or select -Production.' }
$origin = $WorkbenchUrl.GetLeftPart([UriPartial]::Authority)
if (!$ApiUrl) { $ApiUrl = [uri]::new($WorkbenchUrl, '/plaza-api/videoPlaza') }
if ($Production) {
    if ($ApiUrl.AbsoluteUri -cne [uri]::new($targetOrigin,'/plaza-api/videoPlaza').AbsoluteUri) { throw 'Unexpected production API URL.' }
} elseif (!(Test-StagingUri $ApiUrl) -or $ApiUrl.Fragment -or $ApiUrl.GetLeftPart([UriPartial]::Authority) -ne $origin) {
    throw 'The API must be an HTTPS endpoint on the exact same staging origin.'
}
$bindingId = [guid]::NewGuid().ToString()
$config = [ordered]@{version=1;origin=$origin;endpoint=$ApiUrl.AbsoluteUri;orgId=$OrgId;username=$Username;bindingId=$bindingId}
if ($Production) { $config.version=2; $config.environment='production' }
Add-Type -AssemblyName System.Security
Write-Host ('Binding collector {0} to {1}, organization {2}.' -f $Username,$origin,$OrgId)
$password = Read-Host 'Collector password (hidden)' -AsSecureString
if (!$password.Length) { throw 'No password provided.' }
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try {
    $secret = @{} + $config
    $secret.password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes(($secret | ConvertTo-Json -Compress))
        try { $encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser) }
        finally { [Array]::Clear($bytes,0,$bytes.Length) }
        $config.sealed = [Convert]::ToBase64String($encrypted)
    } finally { $secret.Remove('password') }
} finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); $password.Dispose() }
$directory = [IO.Directory]::CreateDirectory($QueueDirectory).FullName
$destination = Join-Path $directory 'workbench.json'
$tempFile = Join-Path $directory ('workbench.' + $bindingId + '.tmp')
try {
    [IO.File]::WriteAllText($tempFile,($config | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($destination)) { [IO.File]::Replace($tempFile,$destination,[Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move($tempFile,$destination) }
} finally { if ([IO.File]::Exists($tempFile)) { [IO.File]::Delete($tempFile) } }
Write-Host 'Saved for this Windows account. The next scheduled sync verifies the collector identity and organization.'
