<#
.SYNOPSIS
  Restonex infrastructure operations. Run by the human owner only.

.EXAMPLE
  .\scripts\restonex.ps1 -Action Verify
  .\scripts\restonex.ps1 -Action Drift
  .\scripts\restonex.ps1 -Action RefreshAdminIp
  .\scripts\restonex.ps1 -Action Backup -OfflineOnly
  .\scripts\restonex.ps1 -Action Inventory
  .\scripts\restonex.ps1 -Action Down -PlanOnly
  .\scripts\restonex.ps1 -Action Down
  .\scripts\restonex.ps1 -Action Down -DiscardData
  .\scripts\restonex.ps1 -Action Up
  .\scripts\restonex.ps1 -Action Up -BackupName 20270102120000
  .\scripts\restonex.ps1 -Action Up -EmptyDatabase
  .\scripts\restonex.ps1 -Action Up -UseBackupImages
  .\scripts\restonex.ps1 -Action VaultAccess
  .\scripts\restonex.ps1 -Action Backup -RecoveryMaterial -RecoveryPath 'X:\private\vault-ca.key'

.NOTES
  Windows PowerShell 5.1. Keep this file ASCII-only.
  Down deletes the complete project infrastructure after a typed confirmation. Up builds it again from nothing and
  continues where it stopped when the same command runs again. Up builds, tests and scans new images from the main
  branch on GitHub; only -UseBackupImages deploys the older images of the backup, after its own confirmation. VaultAccess shows the new Vault accounts.
  Extra approved administrator addresses (individual /32 only) are read from
  %LOCALAPPDATA%\Restonex\config.json:  { "approvedAdminCidrs": ["x.x.x.x/32"] }
#>
[CmdletBinding()]
param(
    [ValidateSet('Verify', 'Drift', 'RefreshAdminIp', 'Backup', 'Inventory', 'Down', 'Up', 'VaultAccess')]
    [string]$Action,

    [switch]$OfflineOnly,

    # Backup: n8n data and the given Vault recovery files or folders.
    [switch]$RecoveryMaterial,

    [string[]]$RecoveryPath = @(),

    # Down: only inventory and destroy plans; nothing is changed.
    [switch]$PlanOnly,

    # Down: no backup is required; all application data is lost permanently.
    [switch]$DiscardData,

    # Up: folder name of the offline backup. Default: the newest verified one.
    [string]$BackupName,

    # Up: the database and the pictures start empty.
    [switch]$EmptyDatabase,

    # Up: deploy the older images of the backup instead of building the approved source code.
    [switch]$UseBackupImages,

    [string]$BackupRoot = 'D:\RestonexBackups'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:RepoRoot = Split-Path -Parent $PSScriptRoot
$script:Settings = @{
    Region          = 'us-east-2'
    ApiName         = 'restaurant-prod-api'
    Cluster         = 'restaurant-prod-eks'
    Namespace       = 'restaurant-prod'
    DbInstance      = 'restaurant-prod-postgres'
    DbName          = 'restaurant_prod'
    DbDumpUser      = 'restaurant_migrator'
    VaultNameTag    = 'restaurant-prod-vault'
    KmsAliases      = @('alias/restaurant-prod-vault', 'alias/restaurant-prod-eks', 'alias/restaurant-prod-rds-logs')
    ClusterAddress  = 'module.eks.aws_eks_cluster.main'
    TerraformRoots  = @('bootstrap/remote-state', 'environments/persistent', 'environments/prod', 'environments/vault', 'environments/prod-addons')
    CreditReserve   = 20
    GitBash         = 'C:\Program Files\Git\bin\bash.exe'
    Curl            = (Join-Path $env:SystemRoot 'System32\curl.exe')
    PostgresBin     = 'C:\Program Files\PostgreSQL\17\bin'
    N8nContainer    = 'restaurant-n8n'
    RestoreImage    = 'postgres:17'
    AdminConfigPath = (Join-Path $env:LOCALAPPDATA 'Restonex\config.json')
    RebuildRecord   = (Join-Path $env:LOCALAPPDATA 'Restonex\rebuild.json')
    ClientFolder    = (Join-Path $env:LOCALAPPDATA 'Restonex')
    DbAdmin         = 'restaurant_admin'
    WslDistribution = 'Ubuntu-24.04'
}

# ---------------------------------------------------------------------------
# Native commands
# ---------------------------------------------------------------------------

# Runs a program, returns stdout lines and throws on any unexpected exit code.
# Arguments must never contain secrets.
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [switch]$ShowOutput
    )

    $output = $null
    if ($ShowOutput) {
        & $Command @Arguments | Out-Host
    }
    else {
        $output = & $Command @Arguments
    }

    $code = $LASTEXITCODE
    if ($code -ne 0) {
        throw "$Command $($Arguments[0]) failed with exit code $code."
    }
    return $output
}

function Invoke-AwsJson {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)

    $text = (Invoke-Native -Command 'aws' -Arguments ($Arguments + @('--output', 'json', '--no-cli-pager'))) -join "`n"
    if ([string]::IsNullOrWhiteSpace($text)) { return $null }
    return ($text | ConvertFrom-Json)
}

function Invoke-KubectlJson {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)

    # The context is always explicit: the current kubeconfig context is never trusted.
    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    $context = "arn:aws:eks:$($script:Settings.Region):${account}:cluster/$($script:Settings.Cluster)"
    $all = @('--context', $context, '--request-timeout=20s') + $Arguments + @('-o', 'json')
    return (((Invoke-ClusterCall { Invoke-Native -Command 'kubectl' -Arguments $all }) -join "`n") | ConvertFrom-Json)
}

# ---------------------------------------------------------------------------
# Private temporary files and confirmation
# ---------------------------------------------------------------------------

function Protect-Directory {
    param([Parameter(Mandatory = $true)][string]$Path)

    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Invoke-Native -Command 'icacls.exe' -Arguments @($Path, '/inheritance:r', '/grant:r', "*${sid}:(OI)(CI)F", '/Q') | Out-Null
}

function New-PrivateDirectory {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (Test-Path -LiteralPath $Path) { throw "Directory already exists: $Path" }
    New-Item -ItemType Directory -Path $Path | Out-Null
    Protect-Directory -Path $Path
    return $Path
}

function New-WorkDirectory {
    return (New-PrivateDirectory -Path (Join-Path ([IO.Path]::GetTempPath()) ('restonex-' + [Guid]::NewGuid().ToString('N'))))
}

function Remove-WorkDirectory {
    param([string]$Path)

    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return }
    if ((Split-Path -Leaf $Path) -notmatch '^restonex-[0-9a-f]{32}$') {
        throw "Refusing to remove an unexpected directory: $Path"
    }
    # Terraform may link provider folders: remove only the links, never the files behind them.
    Get-ChildItem -LiteralPath $Path -Recurse -Directory -Force |
        Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } |
        ForEach-Object { [IO.Directory]::Delete($_.FullName, $false) }
    Remove-Item -LiteralPath $Path -Recurse -Force -Confirm:$false
}

function Confirm-Typed {
    param([Parameter(Mandatory = $true)][string]$Phrase)

    $answer = Read-Host "Type $Phrase to continue (anything else cancels)"
    return ($answer -ceq $Phrase)
}

# ---------------------------------------------------------------------------
# Administrator IP
# ---------------------------------------------------------------------------

function Test-PublicIPv4 {
    param([string]$Address)

    if ($Address -notmatch '^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$') { return $false }
    $o = @($Address.Split('.') | ForEach-Object { [int]$_ })
    if (@($o | Where-Object { $_ -gt 255 }).Count -gt 0) { return $false }

    # Private, shared (CGNAT), loopback, link-local, documentation, benchmark, multicast, reserved.
    if ($o[0] -eq 0 -or $o[0] -eq 10 -or $o[0] -eq 127 -or $o[0] -ge 224) { return $false }
    if ($o[0] -eq 100 -and $o[1] -ge 64 -and $o[1] -le 127) { return $false }
    if ($o[0] -eq 169 -and $o[1] -eq 254) { return $false }
    if ($o[0] -eq 172 -and $o[1] -ge 16 -and $o[1] -le 31) { return $false }
    if ($o[0] -eq 192 -and $o[1] -eq 168) { return $false }
    if ($o[0] -eq 192 -and $o[1] -eq 0 -and ($o[2] -eq 0 -or $o[2] -eq 2)) { return $false }
    if ($o[0] -eq 198 -and ($o[1] -eq 18 -or $o[1] -eq 19)) { return $false }
    if ($o[0] -eq 198 -and $o[1] -eq 51 -and $o[2] -eq 100) { return $false }
    if ($o[0] -eq 203 -and $o[1] -eq 0 -and $o[2] -eq 113) { return $false }
    return $true
}

function Test-AdminCidr {
    param([string]$Cidr)

    if (-not $Cidr -or -not $Cidr.EndsWith('/32')) { return $false }
    return (Test-PublicIPv4 -Address $Cidr.Substring(0, $Cidr.Length - 3))
}

# api.ipify.org closes connections from the .NET client in Windows PowerShell 5.1, so the curl.exe included
# with Windows is used. It validates certificates; --disable (first) ignores any user curl configuration,
# and redirects are not followed.
function Get-IpFromSource {
    param([Parameter(Mandatory = $true)][string]$Uri)

    try {
        $content = Invoke-Native -Command $script:Settings.Curl -Arguments @(
            '--disable', '--silent', '--show-error', '--fail', '--ipv4', '--proto', '=https', '--tlsv1.2',
            '--max-time', '15', '--max-filesize', '64', '--url', $Uri)
    }
    catch { throw "Public IP lookup failed for ${Uri}: $($_.Exception.Message)" }
    return ($content -join "`n").Trim()
}

# Two independent operators must report the same address. Amazon is always the first one. The next second source is used
# only when no verified answer arrives from the previous one; an invalid or different address always stops.
function Get-CurrentPublicIp {
    $first = Get-IpFromSource -Uri 'https://checkip.amazonaws.com/'
    $second = $null
    foreach ($uri in 'https://api.ipify.org/', 'https://ipv4.icanhazip.com/', 'https://ipinfo.io/ip') {
        try { $second = Get-IpFromSource -Uri $uri; break }
        catch { Write-Warning $_.Exception.Message }
    }
    if ($null -eq $second) { throw 'Public IP lookup failed: no second independent source could be reached.' }

    if (-not (Test-PublicIPv4 -Address $first) -or -not (Test-PublicIPv4 -Address $second)) {
        throw 'Public IP discovery returned an invalid or non-public IPv4 address.'
    }
    if ($first -cne $second) {
        throw 'Public IP sources disagree. Check any VPN or proxy and retry.'
    }
    return $first
}

function Get-ApprovedAdminCidrs {
    $path = $script:Settings.AdminConfigPath
    if (-not (Test-Path -LiteralPath $path)) { return @() }

    $config = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if (-not $config -or -not $config.PSObject.Properties['approvedAdminCidrs']) {
        throw "approvedAdminCidrs is missing in $path."
    }

    $cidrs = @($config.approvedAdminCidrs | Where-Object { $null -ne $_ })
    foreach ($cidr in $cidrs) {
        if (-not (Test-AdminCidr -Cidr $cidr)) {
            throw "Only individual public IPv4 /32 addresses are allowed in ${path}: $cidr"
        }
    }
    return $cidrs
}

function Get-DesiredAdminCidrs {
    $current = "$(Get-CurrentPublicIp)/32"
    return @(@($current) + @(Get-ApprovedAdminCidrs) | Sort-Object -Unique)
}

function Test-SameSet {
    param([string[]]$Left, [string[]]$Right)

    return ((@($Left | Sort-Object -Unique) -join ',') -ceq (@($Right | Sort-Object -Unique) -join ','))
}

function Get-LiveEndpointConfig {
    $response = Invoke-AwsJson @('eks', 'describe-cluster', '--region', $script:Settings.Region, '--name', $script:Settings.Cluster)
    return $response.cluster.resourcesVpcConfig
}

# ---------------------------------------------------------------------------
# Terraform (prod). Every prod plan must go through New-ProdPlan.
# ---------------------------------------------------------------------------

function Get-ChdirArgument {
    param([Parameter(Mandatory = $true)][string]$Root, [string]$Base)

    if (-not $Base) { $Base = Join-Path $script:RepoRoot 'terraform' }
    return '-chdir=' + (Join-Path $Base $Root.Replace('/', '\'))
}

# The persistent root uses the prod variable files, in the order Terraform loads them for prod.
function Get-PersistentVarArguments {
    param([string]$Base)

    if (-not $Base) { $Base = Join-Path $script:RepoRoot 'terraform' }
    $folder = Join-Path $Base 'environments\prod'
    $files = @(Get-ChildItem -LiteralPath $folder -File -Filter 'terraform.tfvars') +
        @(Get-ChildItem -LiteralPath $folder -File | Where-Object { $_.Name -match '\.auto\.tfvars$' } | Sort-Object Name)
    return @($files | ForEach-Object { "-var-file=$($_.FullName)" })
}

function Get-RequiredVariables {
    param([string]$Folder)

    foreach ($file in Get-ChildItem -LiteralPath $Folder -File -Filter '*.tf') {
        $text = [IO.File]::ReadAllText($file.FullName).Replace("`r", '')
        foreach ($block in [regex]::Matches($text, '(?ms)^variable\s+"(?<name>[^"]+)"\s*\{(?<body>.*?)^\}')) {
            if ($block.Groups['body'].Value -notmatch '(?m)^\s{2}default\s*=') { $block.Groups['name'].Value }
        }
    }
}

# Names of the top-level assignments in a variable file. Values are never returned or shown.
function Get-AssignedVariables {
    param([string]$Path)

    $text = [IO.File]::ReadAllText($Path)
    if ($Path -match '\.json$') { return @(($text | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $_.Name }) }
    $depth = 0
    foreach ($line in $text.Replace("`r", '').Split("`n")) {
        $plain = [regex]::Replace($line, '"(\\.|[^"\\])*"', '""') -replace '(#|//).*$', ''
        if ($depth -eq 0 -and $plain -match '^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=') { $Matches[1] }
        $depth += [regex]::Matches($plain, '[\[{(]').Count - [regex]::Matches($plain, '[\]})]').Count
    }
}

# Stops before Terraform when a required variable has no value. Terraform reports this only root by root.
function Assert-RootInputs {
    param([Parameter(Mandatory = $true)][string]$Root, [string]$Base, [string[]]$Arguments = @())

    if (-not $Base) { $Base = Join-Path $script:RepoRoot 'terraform' }
    $folder = Join-Path $Base $Root.Replace('/', '\')
    $required = @(Get-RequiredVariables -Folder $folder)
    if ($required.Count -eq 0) { return }
    $files = @(Get-ChildItem -LiteralPath $folder -File | Where-Object { $_.Name -match '^terraform\.tfvars(\.json)?$|\.auto\.tfvars(\.json)?$' } | ForEach-Object { $_.FullName }) +
        @($Arguments | Where-Object { $_ -match '^-var-file=' } | ForEach-Object { $_.Substring(10) })
    $assigned = @($files | ForEach-Object { Get-AssignedVariables -Path $_ }) +
        @(Get-ChildItem Env: | Where-Object { $_.Name -cmatch '^TF_VAR_' } | ForEach-Object { $_.Name.Substring(7) })
    $missing = @($required | Where-Object { $assigned -cnotcontains $_ })
    if ($missing.Count -gt 0) { throw "$Root has no value for: $($missing -join ', ')" }
}

function New-SavedPlan {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][string]$WorkDirectory,
        [string[]]$ExtraArguments = @(),
        [string]$Base,
        [switch]$Quiet
    )

    $planFile = Join-Path $WorkDirectory (($Root -replace '/', '-') + '.tfplan')
    $chdir = Get-ChdirArgument -Root $Root -Base $Base
    if ($Root -ceq 'environments/persistent') { $ExtraArguments = @(Get-PersistentVarArguments -Base $Base) + $ExtraArguments }
    Assert-RootInputs -Root $Root -Base $Base -Arguments $ExtraArguments
    Invoke-Native -Command 'terraform' -ShowOutput:(-not $Quiet) -Arguments (@(
            $chdir, 'plan', '-input=false', '-lock-timeout=60s') + $ExtraArguments + @("-out=$planFile")) | Out-Null

    # Plan JSON can contain sensitive values: it stays in memory and is never printed.
    $json = (Invoke-Native -Command 'terraform' -Arguments @($chdir, 'show', '-json', $planFile)) -join "`n"
    return [pscustomobject]@{ Path = $planFile; Chdir = $chdir; Content = ($json | ConvertFrom-Json) }
}

# A command-line -var-file overrides terraform.tfvars and *.auto.tfvars, so a stale
# address stored there can never be applied. TF_VAR_* would NOT override them.
function New-ProdPlan {
    param(
        [Parameter(Mandatory = $true)][string]$WorkDirectory,
        [Parameter(Mandatory = $true)][string[]]$AdminCidrs,
        [string[]]$ExtraArguments = @(),
        [string]$Base,
        [switch]$Quiet
    )

    if ($AdminCidrs.Count -eq 0) { throw 'At least one administrator address is required.' }
    foreach ($cidr in $AdminCidrs) {
        if (-not (Test-AdminCidr -Cidr $cidr)) { throw "Rejected administrator CIDR: $cidr" }
    }

    $varFile = Join-Path $WorkDirectory 'admin-access.tfvars.json'
    [IO.File]::WriteAllText($varFile, (@{ eks_admin_cidrs = @($AdminCidrs) } | ConvertTo-Json -Compress))

    return (New-SavedPlan -Root 'environments/prod' -WorkDirectory $WorkDirectory -ExtraArguments (@("-var-file=$varFile") + $ExtraArguments) -Base $Base -Quiet:$Quiet)
}

# Action and address only; values are never returned.
function Get-PlanChanges {
    param([Parameter(Mandatory = $true)]$Plan)

    if ($Plan.PSObject.Properties['resource_changes']) {
        foreach ($item in @($Plan.resource_changes)) {
            $actions = @($item.change.actions) -join '+'
            if ($actions -notin 'no-op', 'read') { "$actions $($item.address)" }
        }
    }
    if ($Plan.PSObject.Properties['output_changes'] -and $Plan.output_changes) {
        foreach ($output in $Plan.output_changes.PSObject.Properties) {
            $actions = @($output.Value.actions) -join '+'
            if ($actions -cne 'no-op') { "$actions output.$($output.Name)" }
        }
    }
}

# Plans every root without applying. prod always receives the current administrator address.
function Invoke-Drift {
    $desired = @(Get-DesiredAdminCidrs)
    if (-not (Test-SameSet -Left @((Get-LiveEndpointConfig).publicAccessCidrs) -Right $desired)) {
        throw 'The live EKS administrator address is not current. Run -Action RefreshAdminIp first.'
    }

    $changed = 0
    $failed = @()
    $work = New-WorkDirectory
    try {
        foreach ($root in $script:Settings.TerraformRoots) {
            Write-Host "=== $root"
            try {
                $chdir = Get-ChdirArgument -Root $root
                Invoke-Native -Command 'terraform' -Arguments @($chdir, 'state', 'list') |
                    Where-Object { $_ -notmatch '(^|\.)data\.' } | ForEach-Object { Write-Host "  $_" }

                if ($root -ceq 'environments/prod') {
                    $plan = New-ProdPlan -WorkDirectory $work -AdminCidrs $desired -Quiet
                }
                else {
                    $plan = New-SavedPlan -Root $root -WorkDirectory $work -Quiet
                }

                $changes = @(Get-PlanChanges -Plan $plan.Content)
                $changed += $changes.Count
                if ($changes.Count -eq 0) { Write-Host '  NO CHANGES' }
                foreach ($change in $changes) { Write-Host "  CHANGE $change" }
            }
            catch {
                $failed += $root
                Write-Host "  ERROR $($_.Exception.Message)"
            }
        }
    }
    finally {
        Remove-WorkDirectory -Path $work
    }

    if ($failed.Count -gt 0) { throw "Drift check incomplete for: $($failed -join ', ')" }
    Write-Host "RESTONEX-DRIFT-COMPLETE: $changed planned change(s). Nothing was applied."
}

function ConvertTo-ComparableCluster {
    param($Values)

    $copy = $Values | ConvertTo-Json -Depth 50 | ConvertFrom-Json
    $copy.vpc_config[0].public_access_cidrs = $null
    return ($copy | ConvertTo-Json -Depth 50 -Compress)
}

# Throws unless the plan changes public_access_cidrs on the cluster and nothing else.
function Assert-AdminIpOnlyPlan {
    param(
        [Parameter(Mandatory = $true)]$Plan,
        [Parameter(Mandatory = $true)][string[]]$AdminCidrs
    )

    if ($Plan.PSObject.Properties['errored'] -and $Plan.errored) { throw 'The Terraform plan has errors.' }
    # Terraform always reports a plan that is limited to one resource as incomplete; the checks below decide.

    $changes = @()
    if ($Plan.PSObject.Properties['resource_changes']) {
        $changes = @($Plan.resource_changes | Where-Object { @('no-op', 'read') -notcontains (@($_.change.actions) -join ',') })
    }

    $unrelated = @($changes | Where-Object { $_.address -cne $script:Settings.ClusterAddress })
    if ($unrelated.Count -gt 0) {
        throw ('Unrelated changes rejected: ' + (@($unrelated | ForEach-Object { $_.address }) -join ', '))
    }
    if ($Plan.PSObject.Properties['output_changes'] -and $Plan.output_changes) {
        foreach ($output in $Plan.output_changes.PSObject.Properties) {
            # A new output only records a value in the state. Changed or removed outputs are still rejected.
            if ((@($output.Value.actions) -join ',') -cnotin 'no-op', 'create') { throw "Unrelated output change rejected: $($output.Name)" }
        }
    }
    if ($changes.Count -ne 1) { throw "Expected exactly one cluster change, found $($changes.Count)." }

    $change = $changes[0].change
    if ((@($change.actions) -join ',') -cne 'update') { throw 'The cluster would not be updated in place.' }

    $after = $change.after.vpc_config[0]
    if ($after.endpoint_private_access -ne $true) { throw 'Private endpoint access must stay enabled.' }
    if ($after.endpoint_public_access -ne $true) { throw 'Unexpected public endpoint access change.' }
    if (-not (Test-SameSet -Left @($after.public_access_cidrs) -Right $AdminCidrs)) {
        throw 'Planned administrator addresses differ from the approved addresses.'
    }
    if ((ConvertTo-ComparableCluster $change.before) -cne (ConvertTo-ComparableCluster $change.after)) {
        throw 'The cluster has changes other than public_access_cidrs.'
    }
}

function Invoke-RefreshAdminIp {
    $desired = @(Get-DesiredAdminCidrs)
    $live = Get-LiveEndpointConfig
    $liveCidrs = @($live.publicAccessCidrs)

    if ($live.endpointPrivateAccess -ne $true) { throw 'Private endpoint access is disabled. Investigate before continuing.' }

    Write-Host "Live allowed addresses:    $($liveCidrs -join ', ')"
    Write-Host "Desired allowed addresses: $($desired -join ', ')"

    if (Test-SameSet -Left $liveCidrs -Right $desired) {
        Write-Host 'PASS: administrator address is already current. No plan created.'
        return
    }

    $removed = @($liveCidrs | Where-Object { $desired -notcontains $_ })
    if ($removed.Count -gt 0) { Write-Warning "Access will be REMOVED for: $($removed -join ', ')" }

    $work = New-WorkDirectory
    try {
        # Limited to the cluster: the rebuild code contains changes that must not reach a running environment.
        $plan = New-ProdPlan -WorkDirectory $work -AdminCidrs $desired -ExtraArguments "-target=$($script:Settings.ClusterAddress)"
        Assert-AdminIpOnlyPlan -Plan $plan.Content -AdminCidrs $desired
        Write-Host 'PASS: the plan changes only the EKS administrator addresses.'

        if (-not (Confirm-Typed -Phrase 'UPDATE-ADMIN-IP')) {
            Write-Host 'Cancelled. Nothing was applied.'
            return
        }

        # Applies exactly the reviewed plan; Terraform rejects it if the state has changed.
        Invoke-Native -Command 'terraform' -ShowOutput -Arguments @(
            $plan.Chdir, 'apply', '-input=false', '-lock-timeout=60s', $plan.Path)
    }
    finally {
        Remove-WorkDirectory -Path $work
    }

    $verified = Get-LiveEndpointConfig
    if (-not (Test-SameSet -Left @($verified.publicAccessCidrs) -Right $desired) -or $verified.endpointPrivateAccess -ne $true) {
        throw 'Live verification failed after apply. Check the cluster endpoint settings.'
    }
    Write-Host 'PASS: live EKS administrator addresses verified.'
}

# ---------------------------------------------------------------------------
# Read-only status
# ---------------------------------------------------------------------------

function Get-CreditStatus {
    $plan = Invoke-AwsJson @('freetier', 'get-account-plan-state', '--region', 'us-east-1')
    return [pscustomobject]@{
        Status     = $plan.accountPlanStatus
        Plan       = $plan.accountPlanType
        Remaining  = [double]$plan.accountPlanRemainingCredits.amount
        Expiration = $plan.accountPlanExpirationDate
    }
}

# Resolves the running images by digest, the release tag they share and its migration image.
function Get-LiveRelease {
    $deployments = Invoke-KubectlJson @('get', 'deployments', '-n', $script:Settings.Namespace)
    $images = @{}
    $tags = @{}

    foreach ($component in 'backend', 'frontend') {
        $deployment = @($deployments.items | Where-Object { $_.metadata.name -ceq "restaurant-$component" })
        if ($deployment.Count -ne 1) { throw "Deployment not found: $component" }

        $status = $deployment[0].status
        $ready = if ($status.PSObject.Properties['readyReplicas']) { $status.readyReplicas } else { 0 }
        if ($ready -lt 1 -or $ready -ne $deployment[0].spec.replicas) { throw "Deployment is not ready: $component ($ready)" }

        $image = @($deployment[0].spec.template.spec.containers | Where-Object { $_.name -ceq $component })[0].image
        if ($image -notmatch '^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/(?<repo>restaurant-prod-[a-z]+)@(?<digest>sha256:[a-f0-9]{64})$') {
            throw "Running image is not pinned by digest: $component"
        }
        $repo = $Matches.repo
        $digest = $Matches.digest

        $detail = Invoke-AwsJson @('ecr', 'describe-images', '--region', $script:Settings.Region, '--repository-name', $repo, '--image-ids', "imageDigest=$digest")
        $item = @($detail.imageDetails)[0]
        $itemTags = if ($item.PSObject.Properties['imageTags']) { @($item.imageTags) } else { @() }
        $images[$component] = $image
        $tags[$component] = @($itemTags | Where-Object { $_ -cmatch '^app-[a-f0-9]{40}-[0-9]+-[0-9]+$' })
        if ($tags[$component].Count -eq 0) { throw "Running image has no release tag and could expire: $component" }
    }

    $shared = @($tags['backend'] | Where-Object { $tags['frontend'] -ccontains $_ })
    if ($shared.Count -ne 1) { throw 'Backend and frontend are not from one shared release.' }

    $release = $shared[0].Substring(4)
    $backendRepo = $images['backend'].Split('@')[0]
    $migration = Invoke-AwsJson @('ecr', 'describe-images', '--region', $script:Settings.Region, '--repository-name', 'restaurant-prod-backend', '--image-ids', "imageTag=migration-$release")
    $images['migration'] = "$backendRepo@$(@($migration.imageDetails)[0].imageDigest)"

    return [pscustomobject]@{ Release = $release; Images = $images }
}

# Every running pod of both deployments must use exactly the expected digest: the wanted image and the one that was started.
function Assert-RunningImages {
    param($Images)

    $n = @('-n', $script:Settings.Namespace)
    foreach ($component in 'backend', 'frontend') {
        $name = "restaurant-$component"
        $digest = $Images[$component].Split('@')[1]
        if ($digest -cnotmatch '^sha256:[a-f0-9]{64}$') { throw "No expected digest for $component." }
        $wanted = (Invoke-KubectlJson (@('get', 'deployment', $name) + $n)).spec.replicas
        $pods = @((Invoke-KubectlJson (@('get', 'pods', '-l', "app=$name") + $n)).items | Where-Object { $_ -and -not $_.metadata.PSObject.Properties['deletionTimestamp'] })
        $bad = @(foreach ($pod in $pods) {
                $spec = @($pod.spec.containers | Where-Object { $_.name -ceq $component })
                $state = @(Get-Items $pod.status 'containerStatuses' | Where-Object { $_.name -ceq $component })
                if ($spec.Count -ne 1 -or $state.Count -ne 1 -or $spec[0].image -cne $Images[$component] -or -not ([string]$state[0].imageID).EndsWith("@$digest") -or $state[0].ready -ne $true) { $pod.metadata.name }
            })
        if ($bad.Count -gt 0) { throw "These pods do not run the expected $component image: $($bad -join ', ')" }
        if ($wanted -lt 1 -or $pods.Count -ne $wanted) { throw "Expected $wanted $component pod(s), found $($pods.Count)." }
        "$($pods.Count) $component"
    }
}

function Get-VaultInstanceId {
    $info = Invoke-AwsJson @('ssm', 'describe-instance-information', '--region', $script:Settings.Region, '--filters', "Key=tag:Name,Values=$($script:Settings.VaultNameTag)")
    $online = @($info.InstanceInformationList | Where-Object { $_.PingStatus -ceq 'Online' })
    if ($online.Count -ne 1) { throw "Expected exactly one online Vault instance, found $($online.Count)." }
    return $online[0].InstanceId
}

function Get-Database {
    $response = Invoke-AwsJson @('rds', 'describe-db-instances', '--region', $script:Settings.Region, '--db-instance-identifier', $script:Settings.DbInstance)
    return @($response.DBInstances)[0]
}

function Invoke-Check {
    param([string]$Name, [scriptblock]$Test)

    try { $detail = & $Test; $result = 'PASS' }
    catch { $detail = $_.Exception.Message; $result = 'FAIL' }
    return [pscustomobject]@{ Check = $Name; Result = $result; Detail = [string]$detail }
}

# The address of the website changes with every rebuild, so the API is found by its name.
function Get-LiveApi {
    $found = @(@((Invoke-AwsJson @('apigatewayv2', 'get-apis', '--region', $script:Settings.Region)).Items) | Where-Object { $_ -and $_.Name -ceq $script:Settings.ApiName })
    if ($found.Count -ne 1) { throw "Expected exactly one API named $($script:Settings.ApiName), found $($found.Count)." }
    if ($found[0].ApiEndpoint -cnotmatch '^https://[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$') { throw 'The API has an unexpected address.' }
    return $found[0]
}

function Invoke-Verify {
    $s = $script:Settings
    $results = @(
        Invoke-Check 'AWS credits' {
            $credit = Get-CreditStatus
            if ($credit.Status -cne 'ACTIVE') { throw "Account plan status: $($credit.Status)" }
            if ($credit.Remaining -lt $s.CreditReserve) { throw "Below the reserve: $($credit.Remaining)" }
            "$([math]::Round($credit.Remaining, 2)) USD, $($credit.Plan), expires $($credit.Expiration)"
        }
        Invoke-Check 'Website address' { (Get-LiveApi).ApiEndpoint }
        Invoke-Check 'Website health' {
            $uri = "$((Get-LiveApi).ApiEndpoint)/api/v1/health"
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $health = Invoke-RestMethod -Uri $uri -TimeoutSec 20
            if ($health.status -cne 'ok' -or $health.database -cne 'up') { throw 'Application is unhealthy.' }
            'application ok, database up'
        }
        Invoke-Check 'EKS endpoint' {
            $live = Get-LiveEndpointConfig
            if ($live.endpointPrivateAccess -ne $true) { throw 'Private access is disabled.' }
            $bad = @($live.publicAccessCidrs | Where-Object { -not (Test-AdminCidr -Cidr $_) })
            if ($bad.Count -gt 0) { throw "Not an individual address: $($bad -join ', ')" }
            "private access on, $(@($live.publicAccessCidrs).Count) administrator address(es)"
        }
        Invoke-Check 'Live release' { (Get-LiveRelease).Release }
        Invoke-Check 'Image of every pod' { "$(@(Assert-RunningImages -Images (Get-LiveRelease).Images) -join ', ') pod(s) run the digests of the live release" }
        Invoke-Check 'Database' {
            $db = Get-Database
            if ($db.DBInstanceStatus -cne 'available') { throw "Status: $($db.DBInstanceStatus)" }
            if ($db.PubliclyAccessible -or -not $db.DeletionProtection -or -not $db.StorageEncrypted) { throw 'A database protection is disabled.' }
            "PostgreSQL $($db.EngineVersion), private, encrypted, protected"
        }
        Invoke-Check 'Encryption keys' {
            foreach ($alias in $s.KmsAliases) {
                $key = (Invoke-AwsJson @('kms', 'describe-key', '--region', $s.Region, '--key-id', $alias)).KeyMetadata
                if ($key.KeyState -cne 'Enabled') { throw "$alias is $($key.KeyState)" }
            }
            "$($s.KmsAliases.Count) customer keys enabled"
        }
        Invoke-Check 'Database snapshots' {
            $snapshots = @((Invoke-AwsJson @('rds', 'describe-db-snapshots', '--region', $s.Region, '--db-instance-identifier', $s.DbInstance)).DBSnapshots |
                    Where-Object { $_.Status -ceq 'available' })
            if ($snapshots.Count -eq 0) { throw 'No available snapshot.' }
            "$($snapshots.Count) available, $(@($snapshots | Where-Object { $_.SnapshotType -ceq 'manual' }).Count) manual"
        }
        Invoke-Check 'Vault instance' { "$(Get-VaultInstanceId) online" }
        Invoke-Check 'Vault disk' {
            $volumes = @((Invoke-AwsJson @('ec2', 'describe-volumes', '--region', $s.Region, '--filters', "Name=attachment.instance-id,Values=$(Get-VaultInstanceId)")).Volumes)
            if ($volumes.Count -eq 0 -or @($volumes | Where-Object { -not $_.Encrypted }).Count -gt 0) { throw 'Missing or unencrypted Vault volume.' }
            (@($volumes | ForEach-Object { "$($_.VolumeId) $($_.Size) GB encrypted in $($_.AvailabilityZone)" }) -join '; ')
        }
        Invoke-Check 'Security alert queues' {
            foreach ($name in 'restaurant-prod-security-dlq', 'restaurant-prod-security-ingest-dlq') {
                $url = (Invoke-AwsJson @('sqs', 'get-queue-url', '--region', $s.Region, '--queue-name', $name)).QueueUrl
                $count = [int](Invoke-AwsJson @('sqs', 'get-queue-attributes', '--region', $s.Region, '--queue-url', $url, '--attribute-names', 'ApproximateNumberOfMessages')).Attributes.ApproximateNumberOfMessages
                if ($count -gt 0) { throw "$name holds $count failed message(s)." }
            }
            'no failed messages'
        }
        Invoke-Check 'Unused billable resources' {
            $found = @()
            $found += @((Invoke-AwsJson @('ec2', 'describe-volumes', '--region', $s.Region, '--filters', 'Name=status,Values=available')).Volumes | ForEach-Object { $_.VolumeId })
            $found += @((Invoke-AwsJson @('ec2', 'describe-addresses', '--region', $s.Region)).Addresses | Where-Object { -not $_.PSObject.Properties['AssociationId'] } | ForEach-Object { $_.AllocationId })
            $found += @((Invoke-AwsJson @('elbv2', 'describe-load-balancers', '--region', $s.Region)).LoadBalancers | Where-Object { $_.LoadBalancerName -cne 'restaurant-prod-alb' } | ForEach-Object { $_.LoadBalancerName })
            if ($found.Count -gt 0) { throw "Review: $($found -join ', ')" }
            'none found (volumes, addresses, load balancers)'
        }
    )

    $results | Format-Table -AutoSize -Wrap | Out-Host
    $failed = @($results | Where-Object { $_.Result -ne 'PASS' })
    if ($failed.Count -gt 0) { throw "$($failed.Count) verification check(s) failed." }
    Write-Host 'RESTONEX-VERIFY-PASS'
}

# ---------------------------------------------------------------------------
# Encrypted offline backup
# ---------------------------------------------------------------------------

function Assert-BackupLocation {
    param([Parameter(Mandatory = $true)][string]$Path)

    if ($Path -notmatch '^[A-Za-z]:\\') { throw 'The backup location must be an absolute local path.' }
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\') + '\'
    $repo = [IO.Path]::GetFullPath($script:RepoRoot).TrimEnd('\') + '\'
    if ($full.StartsWith($repo, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Backups must be stored outside the repository.'
    }
}

function ConvertTo-PlainText {
    param([Parameter(Mandatory = $true)][Security.SecureString]$Secure)
    return (New-Object Net.NetworkCredential('', $Secure)).Password
}

function Read-BackupPassphrase {
    $first = ConvertTo-PlainText (Read-Host 'New backup passphrase (at least 20 characters)' -AsSecureString)
    if ($first.Length -lt 20) { throw 'The passphrase must contain at least 20 characters.' }
    $second = ConvertTo-PlainText (Read-Host 'Repeat backup passphrase' -AsSecureString)
    if ($first -cne $second) { throw 'Passphrases do not match.' }
    return $first
}

function Get-FreeTcpPort {
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}

function Start-DatabaseTunnel {
    param([string]$InstanceId, [string]$DatabaseHost, [int]$LocalPort, [string]$WorkDirectory, [int]$RemotePort = 5432)

    $aws = (Get-Command aws -CommandType Application | Select-Object -First 1).Source
    $process = Start-Process -FilePath $aws -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $WorkDirectory "tunnel-$RemotePort.out") `
        -RedirectStandardError (Join-Path $WorkDirectory "tunnel-$RemotePort.err") `
        -ArgumentList @('ssm', 'start-session', '--region', $script:Settings.Region, '--target', $InstanceId,
            '--document-name', 'AWS-StartPortForwardingSessionToRemoteHost',
            '--parameters', "host=$DatabaseHost,portNumber=$RemotePort,localPortNumber=$LocalPort")

    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        if ($process.HasExited) { throw 'The tunnel stopped. Check Session Manager permissions.' }
        $client = New-Object Net.Sockets.TcpClient
        try { $client.Connect('127.0.0.1', $LocalPort); return $process }
        catch { Start-Sleep -Milliseconds 500 }
        finally { $client.Close() }
    }
    Stop-DatabaseTunnel -Process $process
    throw 'The tunnel did not become ready within 60 seconds.'
}

function Stop-DatabaseTunnel {
    param($Process)

    # /T also ends the session-manager-plugin child process.
    if ($Process -and -not $Process.HasExited) {
        & taskkill.exe /PID $Process.Id /T /F | Out-Null
    }
}

# Secrets are passed only through the child process environment.
function Invoke-BackupWorker {
    param(
        [Parameter(Mandatory = $true)][string]$WorkDirectory,
        [Parameter(Mandatory = $true)][hashtable]$Environment,
        [ValidateSet('offline-backup.sh', 'build-release.sh')][string]$Script = 'offline-backup.sh'
    )

    # Run a normalized copy so a CRLF checkout cannot break the script.
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot "lib\$Script")).Replace("`r`n", "`n")
    $worker = Join-Path $WorkDirectory $Script
    [IO.File]::WriteAllText($worker, $source)

    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $script:Settings.GitBash
    $info.Arguments = '"' + $worker.Replace('\', '/') + '"'
    $info.WorkingDirectory = $WorkDirectory
    $info.UseShellExecute = $false
    foreach ($name in $Environment.Keys) { $info.EnvironmentVariables[$name] = [string]$Environment[$name] }

    $process = [Diagnostics.Process]::Start($info)
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "$Script failed with exit code $($process.ExitCode). The reason is shown above." }
}

function Write-BackupManifest {
    param([string]$Directory, [string]$Status, $Release, [string]$Type = 'release', [string[]]$NotIncluded = @())

    $files = @(Get-ChildItem -LiteralPath $Directory -Recurse -File -Filter '*.gpg' | Sort-Object FullName | ForEach-Object {
            [ordered]@{
                path   = $_.FullName.Substring($Directory.Length + 1).Replace('\', '/')
                bytes  = $_.Length
                sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            }
        })
    $manifest = [ordered]@{
        type        = $Type
        status      = $Status
        createdUtc  = (Get-Date).ToUniversalTime().ToString('o')
        release     = $(if ($Release) { $Release.Release })
        images      = $(if ($Release) { $Release.Images })
        restoreTest = $(if ($Status -ceq 'COMPLETE') { 'PASS' } else { 'NOT PASSED' })
        notIncluded = $NotIncluded
        files       = $files
    }
    [IO.File]::WriteAllText((Join-Path $Directory 'manifest.json'), ($manifest | ConvertTo-Json -Depth 6))
}

function Invoke-OfflineBackup {
    Assert-BackupLocation -Path $BackupRoot
    foreach ($path in $script:Settings.GitBash, (Join-Path $script:Settings.PostgresBin 'pg_dump.exe')) {
        if (-not (Test-Path -LiteralPath $path)) { throw "Required program not found: $path" }
    }
    Invoke-Native -Command 'node' -Arguments @('--version') | Out-Null
    Invoke-Native -Command 'docker' -Arguments @('version', '--format', '{{.Server.Version}}') | Out-Null

    $release = Get-LiveRelease
    $database = Get-Database
    $instance = Get-VaultInstanceId
    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    $ca = (Invoke-KubectlJson @('get', 'configmap', 'restaurant-rds-ca', '-n', $script:Settings.Namespace)).data.'ca.pem'
    if ($ca -notmatch 'BEGIN CERTIFICATE') { throw 'The RDS certificate authority is missing.' }

    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
    $destination = Join-Path $BackupRoot $stamp

    Write-Host "Release:      $($release.Release)"
    Write-Host "Destination:  $destination"
    Write-Host "Restore test: temporary in-memory $($script:Settings.RestoreImage) container (removed automatically afterwards)"
    Write-Host 'Production is only read. Nothing is uploaded.'
    if (-not (Confirm-Typed -Phrase 'START-OFFLINE-BACKUP')) { Write-Host 'Cancelled.'; return }

    $passphrase = Read-BackupPassphrase
    $sourcePassword = ConvertTo-PlainText (Read-Host "Production password for $($script:Settings.DbDumpUser) (from Vault)" -AsSecureString)

    if (-not (Test-Path -LiteralPath $BackupRoot)) { New-PrivateDirectory -Path $BackupRoot | Out-Null }
    New-PrivateDirectory -Path $destination | Out-Null
    $missing = @('Vault CA key and passphrase', 'Vault recovery keys', 'n8n volume and encryption key')
    Write-BackupManifest -Directory $destination -Status 'INCOMPLETE' -Release $release -NotIncluded $missing

    $work = New-WorkDirectory
    $tunnel = $null
    try {
        [IO.File]::WriteAllText((Join-Path $work 'rds-ca.crt'), $ca)
        $port = Get-FreeTcpPort
        $tunnel = Start-DatabaseTunnel -InstanceId $instance -DatabaseHost $database.Endpoint.Address -LocalPort $port -WorkDirectory $work

        $migrations = @(Get-ChildItem -LiteralPath (Join-Path $script:RepoRoot 'backend\prisma\migrations') -Directory).Count
        Invoke-BackupWorker -WorkDirectory $work -Environment @{
            RX_PASSPHRASE   = $passphrase
            RX_SRC_PASSWORD = $sourcePassword
            RX_WORK         = $work.Replace('\', '/')
            RX_DEST         = $destination.Replace('\', '/')
            RX_REPO         = $script:RepoRoot.Replace('\', '/')
            RX_PG_BIN       = $script:Settings.PostgresBin.Replace('\', '/')
            RX_REGION       = $script:Settings.Region
            RX_DB_HOST      = $database.Endpoint.Address
            RX_DB_PORT      = $port
            RX_DB_NAME      = $script:Settings.DbName
            RX_DB_USER      = $script:Settings.DbDumpUser
            RX_RESTORE_IMAGE = $script:Settings.RestoreImage
            RX_MIGRATIONS   = $migrations
            RX_BUCKETS      = (@('public', 'private') | ForEach-Object { "restaurant-prod-$_-images-$account-$($script:Settings.Region)" }) -join ' '
            RX_IMAGES       = (@('backend', 'frontend', 'migration') | ForEach-Object { "$_=$($release.Images[$_])" }) -join ' '
            RX_STATE_BUCKET = $script:StateBucket
            RX_TF_ROOTS     = (@($script:Settings.TerraformRoots) -join ' ')
        }

        Write-BackupManifest -Directory $destination -Status 'COMPLETE' -Release $release -NotIncluded $missing
    }
    finally {
        Stop-DatabaseTunnel -Process $tunnel
        Remove-WorkDirectory -Path $work
    }

    Write-Host "RESTONEX-OFFLINE-BACKUP-PASS: $destination"
    Write-Warning 'Copy this folder to a second private device. Keep the passphrase separately.'
    Write-Warning 'Not included: Vault CA key and passphrase, Vault recovery keys, n8n volume and encryption key.'
}

function Resolve-RecoveryFiles {
    param([string[]]$Path)

    $files = @(foreach ($item in $Path) {
            if (-not (Test-Path -LiteralPath $item)) { throw "Recovery path not found: $item" }
            Get-ChildItem -LiteralPath $item -Recurse -File -Force | ForEach-Object { $_.FullName }
        })
    if ($files.Count -eq 0) { throw 'Specify the Vault recovery files with -RecoveryPath.' }
    return @($files | Sort-Object -Unique)
}

function Invoke-RecoveryMaterialBackup {
    Assert-BackupLocation -Path $BackupRoot
    $files = @(Resolve-RecoveryFiles -Path $RecoveryPath)
    Invoke-Native -Command 'docker' -Arguments @('inspect', '--format', '{{.State.Status}}', $script:Settings.N8nContainer) | Out-Null

    $destination = Join-Path $BackupRoot ((Get-Date -Format 'yyyyMMddHHmmss') + '-recovery')
    Write-Host "Destination: $destination"
    Write-Host 'Recovery files (content is never shown):'
    foreach ($file in $files) { Write-Host "  $file" }
    Write-Host 'n8n stops briefly; new security alerts wait in the queue. Nothing is uploaded.'
    if (-not (Confirm-Typed -Phrase 'START-RECOVERY-BACKUP')) { Write-Host 'Cancelled.'; return }

    $passphrase = Read-BackupPassphrase
    if (-not (Test-Path -LiteralPath $BackupRoot)) { New-PrivateDirectory -Path $BackupRoot | Out-Null }
    New-PrivateDirectory -Path $destination | Out-Null
    Write-BackupManifest -Directory $destination -Status 'INCOMPLETE' -Type 'recovery'

    $work = New-WorkDirectory
    try {
        # UTF-8 without BOM, one path per line.
        [IO.File]::WriteAllText((Join-Path $work 'recovery-files.txt'), ((@($files | ForEach-Object { $_.Replace('\', '/') }) -join "`n") + "`n"))
        Invoke-BackupWorker -WorkDirectory $work -Environment @{
            RX_MODE          = 'recovery'
            RX_PASSPHRASE    = $passphrase
            RX_WORK          = $work.Replace('\', '/')
            RX_DEST          = $destination.Replace('\', '/')
            RX_N8N_CONTAINER = $script:Settings.N8nContainer
        }
        Write-BackupManifest -Directory $destination -Status 'COMPLETE' -Type 'recovery'
    }
    finally {
        Remove-WorkDirectory -Path $work
    }

    Write-Host "RESTONEX-RECOVERY-BACKUP-PASS: $destination"
    Write-Warning 'Keep the passphrase, and the Vault CA key passphrase, separately from this folder.'
}

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

function Invoke-RestonexAction {
    param([string]$Name)

    switch ($Name) {
        'Verify' { Invoke-Verify }
        'Drift' { Invoke-Drift }
        'RefreshAdminIp' { Invoke-RefreshAdminIp }
        'Backup' {
            if ($OfflineOnly -eq $RecoveryMaterial) { throw 'Use -Action Backup with either -OfflineOnly or -RecoveryMaterial.' }
            if ($OfflineOnly) { Invoke-OfflineBackup } else { Invoke-RecoveryMaterialBackup }
        }
        'Inventory' { Invoke-Inventory }
        'Down' { Invoke-Down -PlanOnly:$PlanOnly -DiscardData:$DiscardData }
        'Up' { Invoke-Up -Name $BackupName -EmptyDatabase:$EmptyDatabase -UseBackupImages:$UseBackupImages }
        'VaultAccess' { Show-VaultAccess }
        default { throw 'Specify -Action: Verify, Inventory, Drift, RefreshAdminIp, Backup, Down, Up or VaultAccess.' }
    }
}

. (Join-Path $PSScriptRoot 'lib\terraform-state.ps1')
. (Join-Path $PSScriptRoot 'lib\teardown.ps1')
. (Join-Path $PSScriptRoot 'lib\release.ps1')
. (Join-Path $PSScriptRoot 'lib\rebuild.ps1')

# Dot-sourcing (tests) only loads the functions.
if ($MyInvocation.InvocationName -ne '.') {
    try {
        Invoke-RestonexAction -Name $Action
        exit 0
    }
    catch {
        Write-Host "STOPPED: $($_.Exception.Message)" -ForegroundColor Red
        exit 1
    }
}
