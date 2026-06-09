<#
.SYNOPSIS
  Dev helper: simulate a browser message to a running playground server.
.EXAMPLE
  .\scripts\send-message.ps1 -Type feedback -Text "make the header blue"
.EXAMPLE
  .\scripts\send-message.ps1 -Type action -DataJson '{"action":"next-lesson"}' -Dir ..\my-project\.playground
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('feedback', 'action', 'answer', 'regenerate', 'done')]
  [string]$Type,

  [string]$Text,
  [string]$Target,
  [string]$DataJson,

  # Session dir containing server.json; defaults to .playground in the current directory.
  [string]$Dir = (Join-Path (Get-Location) '.playground')
)

$serverJson = Join-Path $Dir 'server.json'
if (-not (Test-Path $serverJson)) {
  Write-Error "No server.json found in $Dir - is the playground server running?"
  exit 1
}

$server = Get-Content $serverJson -Raw | ConvertFrom-Json
$port = $server.port

$msg = @{ type = $Type; nonce = "ps-$([guid]::NewGuid().ToString('N').Substring(0, 12))" }
if ($Text) { $msg.text = $Text }
if ($Target) { $msg.target = $Target }
if ($DataJson) { $msg.data = $DataJson | ConvertFrom-Json }

$body = $msg | ConvertTo-Json -Depth 10 -Compress
Write-Host "POST http://127.0.0.1:$port/api/message" -ForegroundColor DarkGray
Write-Host $body -ForegroundColor DarkGray

$response = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/message" -Method Post `
  -ContentType 'application/json' -Body $body

$response | ConvertTo-Json -Compress
