# ─── CAO Azure Service Account Setup ─────────────────────────────────────────
# Run once. Creates a service principal Claude can use to manage Azure AD.
#
# Prerequisites:
#   Install-Module -Name Az -Scope CurrentUser -Force
#
# Usage:
#   .\setup-azure-sa.ps1
# ──────────────────────────────────────────────────────────────────────────────

if (-not (Get-Module -ListAvailable -Name Az.Accounts)) {
    Write-Host "Installing Az module..." -ForegroundColor Yellow
    Install-Module -Name Az -Scope CurrentUser -Force -AllowClobber
}

Import-Module Az.Accounts -ErrorAction Stop
Import-Module Az.Resources -ErrorAction Stop

# ── Login ──────────────────────────────────────────────────────────────────────
Write-Host "Connecting to Azure — browser will open for login..." -ForegroundColor Cyan
Connect-AzAccount | Out-Null
$context = Get-AzContext
$tenantId = $context.Tenant.Id
$subscriptionId = $context.Subscription.Id
Write-Host "Logged in as: $($context.Account.Id)" -ForegroundColor Green

# ── Create Service Principal ───────────────────────────────────────────────────
Write-Host "Creating service principal 'cao-claude-sa'..." -ForegroundColor Cyan

$sp = New-AzADServicePrincipal `
    -DisplayName "cao-claude-sa" `
    -Role "Owner" `
    -Scope "/subscriptions/$subscriptionId"

# Wait for propagation
Start-Sleep -Seconds 10

# Get the auto-created secret
$secretText = $sp.PasswordCredentials.SecretText

# ── Output ─────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Cyan
Write-Host " Service account credentials — give these to Claude:" -ForegroundColor Cyan
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Cyan
Write-Host ""
Write-Host "AZURE_CLIENT_ID=$($sp.AppId)"
Write-Host "AZURE_CLIENT_SECRET=$secretText"
Write-Host "AZURE_TENANT_ID=$tenantId"
Write-Host "AZURE_SUBSCRIPTION_ID=$subscriptionId"
Write-Host ""
Write-Host "IMPORTANT: Save AZURE_CLIENT_SECRET now — it cannot be retrieved later." -ForegroundColor Red
Write-Host ""

# Save backup
$outputFile = Join-Path $PSScriptRoot "azure-sa-credentials.txt"
@"
# Generated $(Get-Date -Format 'yyyy-MM-dd HH:mm')
# DELETE THIS FILE after handing credentials to Claude

AZURE_CLIENT_ID=$($sp.AppId)
AZURE_CLIENT_SECRET=$secretText
AZURE_TENANT_ID=$tenantId
AZURE_SUBSCRIPTION_ID=$subscriptionId
"@ | Out-File -FilePath $outputFile -Encoding utf8

Write-Host "Also saved to: $outputFile — delete after use." -ForegroundColor Yellow
