# ─── CAO Azure App Registration Setup ────────────────────────────────────────
# Run once after creating your Azure account at portal.azure.com
#
# Prerequisites:
#   Install-Module -Name Az -Scope CurrentUser -Force
#
# Usage:
#   .\setup-azure-app.ps1
#   .\setup-azure-app.ps1 -AppName "CAO Platform" -CloudRunUrl "https://your-service.run.app"
# ──────────────────────────────────────────────────────────────────────────────

param(
    [string]$AppName = "CAO - Login with Microsoft",
    [string]$LocalPort = "3100",
    [string]$CloudRunUrl = "https://cao-agents-we53kffunq-uc.a.run.app"
)

# ── 1. Ensure Az module is installed ──────────────────────────────────────────
if (-not (Get-Module -ListAvailable -Name Az.Accounts)) {
    Write-Host "Installing Az module..." -ForegroundColor Yellow
    Install-Module -Name Az -Scope CurrentUser -Force -AllowClobber
}
if (-not (Get-Module -ListAvailable -Name Az.Resources)) {
    Install-Module -Name Az.Resources -Scope CurrentUser -Force
}

Import-Module Az.Accounts -ErrorAction Stop
Import-Module Az.Resources -ErrorAction Stop

# ── 2. Login ───────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "Connecting to Azure — browser will open for login..." -ForegroundColor Cyan
Connect-AzAccount | Out-Null
$context = Get-AzContext
$tenantId = $context.Tenant.Id
Write-Host "Logged in as: $($context.Account.Id)" -ForegroundColor Green
Write-Host "Tenant ID:    $tenantId" -ForegroundColor Green

# ── 3. Redirect URIs ───────────────────────────────────────────────────────────
$redirectUris = @(
    "http://localhost:$LocalPort/auth/microsoft/callback",
    "$CloudRunUrl/auth/microsoft/callback"
)

Write-Host ""
Write-Host "Creating App Registration: '$AppName'..." -ForegroundColor Cyan

# ── 4. Create App Registration ─────────────────────────────────────────────────
# Microsoft Graph permission IDs (delegated)
$graphAppId = "00000003-0000-0000-c000-000000000000"
$requiredPermissions = @(
    "e1fe6dd8-ba31-4d61-89e7-88639da4683d", # User.Read
    "64a6cdd6-aab1-4aff-b8bf-3b942b2d84ba", # email
    "14dad69e-099b-42c9-810b-d002981feec1", # profile
    "37f7f235-527c-4136-accd-4a02d197296e", # openid
    "570282fd-fa5c-430d-a7fd-fc8dc98a9dca", # Mail.Read
    "e383f46e-2787-4529-855e-0e479a3ffac0", # Mail.Send
    "024d486e-b451-40bb-833d-3e66d98c5c73", # Mail.ReadWrite
    "7427e0e9-2fba-42fe-b0c0-848c9e6a8182"  # offline_access
)

$resourceAccess = $requiredPermissions | ForEach-Object {
    @{ id = $_; type = "Scope" }
}

$requiredResourceAccess = @(
    @{
        resourceAppId  = $graphAppId
        resourceAccess = $resourceAccess
    }
)

$app = New-AzADApplication `
    -DisplayName $AppName `
    -ReplyUrls $redirectUris `
    -SignInAudience "AzureADandPersonalMicrosoftAccount" `
    -RequiredResourceAccess $requiredResourceAccess

Write-Host "App created: $($app.DisplayName) (AppId: $($app.AppId))" -ForegroundColor Green

# ── 5. Create Service Principal ────────────────────────────────────────────────
Write-Host "Creating service principal..." -ForegroundColor Cyan
$sp = New-AzADServicePrincipal -ApplicationId $app.AppId
Write-Host "Service principal created: $($sp.Id)" -ForegroundColor Green

# ── 6. Create Client Secret (2 year expiry) ────────────────────────────────────
Write-Host "Creating client secret..." -ForegroundColor Cyan
$secretExpiry = (Get-Date).AddYears(2)
$credential = New-AzADAppCredential `
    -ApplicationId $app.AppId `
    -EndDate $secretExpiry

Write-Host "Client secret created (expires $($secretExpiry.ToString('yyyy-MM-dd')))" -ForegroundColor Green

# ── 7. Output env vars ─────────────────────────────────────────────────────────
Write-Host ""
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Cyan
Write-Host " Add these to your .env file:" -ForegroundColor Cyan
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Cyan
Write-Host ""
Write-Host "MICROSOFT_CLIENT_ID=$($app.AppId)"
Write-Host "MICROSOFT_CLIENT_SECRET=$($credential.SecretText)"
Write-Host "MICROSOFT_TENANT_ID=$tenantId"
Write-Host "MICROSOFT_REDIRECT_URI=http://localhost:$LocalPort/auth/microsoft/callback"
Write-Host ""
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Cyan
Write-Host ""
Write-Host "IMPORTANT: Save MICROSOFT_CLIENT_SECRET now — it cannot be retrieved later." -ForegroundColor Red
Write-Host ""

# ── 8. Next step reminder ──────────────────────────────────────────────────────
Write-Host "Next: In Azure Portal → App registrations → '$AppName'" -ForegroundColor Yellow
Write-Host "      → API permissions → Grant admin consent" -ForegroundColor Yellow
Write-Host "      (required for Mail permissions to work)" -ForegroundColor Yellow
Write-Host ""

# ── 9. Save to file as backup ──────────────────────────────────────────────────
$outputFile = Join-Path $PSScriptRoot "azure-credentials.txt"
@"
# Generated $(Get-Date -Format 'yyyy-MM-dd HH:mm')
# DELETE THIS FILE after copying to .env

MICROSOFT_CLIENT_ID=$($app.AppId)
MICROSOFT_CLIENT_SECRET=$($credential.SecretText)
MICROSOFT_TENANT_ID=$tenantId
MICROSOFT_REDIRECT_URI=http://localhost:$LocalPort/auth/microsoft/callback
"@ | Out-File -FilePath $outputFile -Encoding utf8

Write-Host "Credentials also saved to: $outputFile" -ForegroundColor Green
Write-Host "Delete that file after copying to .env." -ForegroundColor Red
