# Automatic rebuild (-Action Up). Loaded by scripts/restonex.ps1. Run by the human owner only.
#
# Order: state bucket, Terraform roots, Vault server (Ansible), Vault and database, pictures and container images,
# application, deployment check, monitoring. New images are built and checked before all of them (release.ps1). Every step checks what exists already, so an interrupted rebuild
# continues when the same command runs again. Addresses and IDs come only from Terraform outputs and AWS.

# Creates the Terraform state bucket with the controls of terraform/bootstrap/remote-state. It may run again.
function New-StateBucket {
    param([string]$WorkDirectory)

    $name = $script:StateBucket
    $region = $script:Settings.Region
    $target = @('--region', $region, '--bucket', $name)
    if (-not (Test-StateBucket)) {
        # Fails when another account took the name in the meantime. No other bucket is used silently.
        Invoke-AwsJson (@('s3api', 'create-bucket') + $target + @('--object-ownership', 'BucketOwnerEnforced', '--create-bucket-configuration', "LocationConstraint=$region")) | Out-Null
    }

    $settings = [ordered]@{
        'put-public-access-block'            = @('--public-access-block-configuration', @{ BlockPublicAcls = $true; IgnorePublicAcls = $true; BlockPublicPolicy = $true; RestrictPublicBuckets = $true })
        'put-bucket-ownership-controls'      = @('--ownership-controls', @{ Rules = @(@{ ObjectOwnership = 'BucketOwnerEnforced' }) })
        'put-bucket-versioning'              = @('--versioning-configuration', @{ Status = 'Enabled' })
        'put-bucket-encryption'              = @('--server-side-encryption-configuration', @{ Rules = @(@{ ApplyServerSideEncryptionByDefault = @{ SSEAlgorithm = 'AES256' } }) })
        'put-bucket-policy'                  = @('--policy', @{ Version = '2012-10-17'; Statement = @(@{
                        Sid = 'DenyInsecureTransport'; Effect = 'Deny'; Principal = '*'; Action = 's3:*'
                        Resource = @("arn:aws:s3:::$name", "arn:aws:s3:::$name/*"); Condition = @{ Bool = @{ 'aws:SecureTransport' = 'false' } } }) })
        'put-bucket-lifecycle-configuration' = @('--lifecycle-configuration', @{ Rules = @(@{
                        ID = 'expire-noncurrent-state-versions'; Status = 'Enabled'; Filter = @{}
                        NoncurrentVersionExpiration = @{ NoncurrentDays = 30 }; AbortIncompleteMultipartUpload = @{ DaysAfterInitiation = 7 } }) })
        'put-bucket-tagging'                 = @('--tagging', @{ TagSet = @(
                    @{ Key = 'Name'; Value = $name }, @{ Key = 'Project'; Value = $script:ProjectTag }, @{ Key = 'Environment'; Value = 'shared' }
                    @{ Key = 'ManagedBy'; Value = 'Terraform' }, @{ Key = 'Component'; Value = 'RemoteState' }) })
    }
    $file = Join-Path $WorkDirectory 'bucket-setting.json'
    foreach ($command in $settings.Keys) {
        [IO.File]::WriteAllText($file, ($settings[$command][1] | ConvertTo-Json -Depth 8 -Compress))
        Invoke-AwsJson (@('s3api', $command) + $target + @($settings[$command][0], ('file://' + $file.Replace('\', '/')))) | Out-Null
    }

    $access = (Invoke-AwsJson (@('s3api', 'get-public-access-block') + $target)).PublicAccessBlockConfiguration
    $open = @('BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets' | Where-Object { $access.$_ -ne $true })
    $versioning = Invoke-AwsJson (@('s3api', 'get-bucket-versioning') + $target)
    if ($open.Count -gt 0 -or $versioning.Status -cne 'Enabled') { throw 'The state bucket is not private and versioned. No state was written.' }
    Write-Host "PASS: private, versioned and encrypted state bucket $name"
}

# Copies pictures from a verified offline backup into the new storage; container images only with -RestoreImages.
function Restore-OfflineStorage {
    param([string]$BackupName, [string]$Passphrase, [string]$WorkDirectory, [bool]$RestoreData = $true, [switch]$RestoreImages)

    $folder = Join-Path $BackupRoot $BackupName
    $manifest = Assert-IntactBackup -Folder $folder
    if ($manifest.release -cnotmatch '^[a-f0-9]{40}-[0-9]+-[0-9]+$') { throw 'The backup has no valid release name.' }
    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    if ($account -notmatch '^\d{12}$') { throw 'The AWS account could not be identified.' }
    Invoke-BackupWorker -WorkDirectory $WorkDirectory -Environment @{
        RX_MODE           = 'restore-storage'
        RX_RESTORE_DATA   = $(if ($RestoreData) { 'true' } else { 'false' })
        RX_RESTORE_IMAGES = $(if ($RestoreImages) { 'true' } else { 'false' })
        RX_PASSPHRASE     = $Passphrase
        RX_WORK           = $WorkDirectory.Replace('\', '/')
        RX_DEST           = $folder.Replace('\', '/')
        RX_REGION         = $script:Settings.Region
        RX_PUBLIC_BUCKET  = "restaurant-prod-public-images-$account-$($script:Settings.Region)"
        RX_PRIVATE_BUCKET = "restaurant-prod-private-images-$account-$($script:Settings.Region)"
        RX_REGISTRY       = "$account.dkr.ecr.$($script:Settings.Region).amazonaws.com"
        RX_RELEASE        = $manifest.release
    }
    return $manifest.release
}

# ---------------------------------------------------------------------------
# Record of an unfinished or finished rebuild: no secrets, only what is needed to continue.
# ---------------------------------------------------------------------------

function Read-RebuildRecord {
    param([string]$Account)

    $path = $script:Settings.RebuildRecord
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $record = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if ($record.Account -cne $Account) { throw "The rebuild record belongs to another AWS account: $path" }
    # Records of earlier versions of this script do not have it.
    if (-not $record.PSObject.Properties['Release']) { $record | Add-Member -NotePropertyName Release -NotePropertyValue $null }
    return $record
}

function Save-RebuildRecord {
    param($Record)

    $path = $script:Settings.RebuildRecord
    [IO.Directory]::CreateDirectory((Split-Path -Parent $path)) | Out-Null
    [IO.File]::WriteAllText($path, ($Record | ConvertTo-Json -Depth 5))
}

# A given backup, or the newest complete one. Its age does not matter; damaged files do.
function Select-RebuildBackup {
    param([string]$Name)

    if ($Name) {
        if ($Name -cnotmatch '^\d{14}$') { throw 'BackupName must be the 14-digit folder name of an offline backup.' }
        Assert-IntactBackup -Folder (Join-Path $BackupRoot $Name) | Out-Null
        return $Name
    }
    if (Test-Path -LiteralPath $BackupRoot) {
        foreach ($folder in @(Get-ChildItem -LiteralPath $BackupRoot -Directory | Where-Object { $_.Name -cmatch '^\d{14}$' } | Sort-Object Name -Descending)) {
            $file = Join-Path $folder.FullName 'manifest.json'
            if (-not (Test-Path -LiteralPath $file)) { continue }
            $manifest = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
            if ($manifest.status -cne 'COMPLETE' -or $manifest.restoreTest -cne 'PASS') { continue }
            Assert-IntactBackup -Folder $folder.FullName | Out-Null
            return $folder.Name
        }
    }
    throw "No verified offline backup in $BackupRoot. A rebuild needs one."
}

# ---------------------------------------------------------------------------
# WSL (Ansible)
# ---------------------------------------------------------------------------

# Secrets reach Linux only as environment variables. Scripts must not contain double quotes.
function Invoke-Wsl {
    param([string]$Script, [hashtable]$Secrets = @{}, [switch]$ShowOutput)

    $names = @($Secrets.Keys)
    $before = $env:WSLENV
    try {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, [string]$Secrets[$name], 'Process') }
        if ($names.Count -gt 0) { $env:WSLENV = (@($before) + $names | Where-Object { $_ }) -join ':' }
        return (Invoke-Native -Command 'wsl.exe' -ShowOutput:$ShowOutput -Arguments @(
                '-d', $script:Settings.WslDistribution, '--cd', (Join-Path $script:RepoRoot 'ansible'), '--exec', 'bash', '-c', $Script))
    }
    finally {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
        $env:WSLENV = $before
    }
}

function Assert-RebuildTools {
    param([string]$Account)

    foreach ($path in $script:Settings.GitBash, $script:Settings.Curl, (Join-Path $script:Settings.PostgresBin 'pg_restore.exe'), (Join-Path $script:Settings.PostgresBin 'psql.exe')) {
        if (-not (Test-Path -LiteralPath $path)) { throw "Required program not found: $path" }
    }
    foreach ($check in @(@('terraform', 'version'), @('node', '--version'), @('kubectl', 'version', '--client'), @('git', '--version'), @('session-manager-plugin', '--version'))) {
        Invoke-Native -Command $check[0] -Arguments @($check | Select-Object -Skip 1) | Out-Null
    }
    try { Invoke-Native -Command 'docker' -Arguments @('version', '--format', '{{.Server.Version}}') | Out-Null }
    catch { throw 'Docker is not running. Start Docker Desktop, wait until it is ready and run the same command again.' }

    $linux = @(Invoke-Wsl -Script '~/.venvs/restaurant-ansible/bin/ansible-playbook --version >/dev/null && terraform version >/dev/null && session-manager-plugin --version >/dev/null && aws sts get-caller-identity --query Account --output text')
    if (($linux -join '').Trim() -cne $Account) { throw 'The AWS identity in WSL belongs to another account.' }
    Write-Host 'PASS: required programs, Docker, and the same AWS account in Windows and WSL'
}

# ---------------------------------------------------------------------------
# Access to the cluster API while the own public address can change
# ---------------------------------------------------------------------------

# Only Up turns this on, after its typed confirmation. Other actions never change the cluster by themselves.
$script:KeepClusterAccess = $false

# A connection that just changed can fail or give different answers for a moment. Every attempt is a complete new discovery
# with two agreeing sources; without one the last error stops everything.
function Get-SettledAdminCidrs {
    for ($try = 1; $try -le 6; $try++) {
        try { return @(Get-DesiredAdminCidrs) }
        catch {
            if ($try -eq 6) { throw }
            Write-Warning "$($_.Exception.Message) Trying again in 15 seconds ($try of 5)."
            Start-Sleep -Seconds 15
        }
    }
}

function Test-ClusterAccess {
    try {
        $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
        $answer = Invoke-Native -Command 'kubectl' -Arguments @('--context', "arn:aws:eks:$($script:Settings.Region):${account}:cluster/$($script:Settings.Cluster)", '--request-timeout=10s', 'get', '--raw=/readyz')
        return (($answer -join '').Trim() -ceq 'ok')
    }
    catch { return $false }
}

# Plans only the cluster and applies only when nothing but its allowed addresses changes. The same guard as RefreshAdminIp.
# Returns false when the apply was interrupted; the caller then starts again with a new discovery and a new plan.
function Update-ClusterAddresses {
    param([string[]]$AdminCidrs)

    $work = New-WorkDirectory
    try {
        $plan = New-ProdPlan -WorkDirectory $work -AdminCidrs $AdminCidrs -ExtraArguments "-target=$($script:Settings.ClusterAddress)" -Quiet
        Assert-AdminIpOnlyPlan -Plan $plan.Content -AdminCidrs $AdminCidrs
        try { Invoke-Native -Command 'terraform' -ShowOutput -Arguments @($plan.Chdir, 'apply', '-input=false', '-lock-timeout=60s', $plan.Path) | Out-Null }
        catch { Write-Warning "The address update was interrupted: $($_.Exception.Message)"; return $false }
        return $true
    }
    finally { Remove-WorkDirectory -Path $work }
}

# Returns only when the cluster allows exactly the current address and its API answers.
function Confirm-ClusterAccess {
    for ($round = 1; $round -le 4; $round++) {
        $wanted = @(Get-SettledAdminCidrs)
        # Also waits for an address update that an interrupted run left behind.
        Invoke-Native -Command 'aws' -Arguments @('eks', 'wait', 'cluster-active', '--region', $script:Settings.Region, '--name', $script:Settings.Cluster) | Out-Null
        $live = Get-LiveEndpointConfig
        if ($live.endpointPrivateAccess -ne $true) { throw 'Private endpoint access is disabled. Investigate before continuing.' }
        if (-not (Test-SameSet -Left @($live.publicAccessCidrs) -Right $wanted)) {
            Write-Host "The public address changed. Cluster access: $(@($live.publicAccessCidrs) -join ', ') -> $($wanted -join ', ')"
            if (-not (Update-ClusterAddresses -AdminCidrs $wanted)) { continue }
            if (-not (Test-SameSet -Left @((Get-LiveEndpointConfig).publicAccessCidrs) -Right $wanted)) { throw 'The cluster does not have the planned administrator addresses.' }
        }
        for ($try = 1; $try -le 12; $try++) {
            if (Test-ClusterAccess) { Write-Host "PASS: cluster API reachable, only from $($wanted -join ', ')"; return }
            if ($try -eq 1) { Write-Host 'Waiting for the cluster API' }
            Start-Sleep -Seconds 10
        }
        Write-Warning "The cluster API does not answer (round $round of 4). The public address is checked again."
    }
    throw 'The cluster API could not be reached. Everything that was built is kept. Check the internet connection and VPN, then run the same command again.'
}

# Runs one repeatable call against the cluster, at most three times. When the API is unreachable the access is repaired
# first. When it is reachable the error is probably real: it gets one more chance, or none after a long wait.
function Invoke-ClusterCall {
    param([scriptblock]$Call, [switch]$LongWait)

    if (-not $script:KeepClusterAccess) { return (& $Call) }
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try { return (& $Call) }
        catch {
            $failure = $_
            if ($attempt -eq 3) { throw $failure }
            if (Test-ClusterAccess) {
                if ($LongWait -or $attempt -eq 2) { throw $failure }
                Start-Sleep -Seconds 10
            }
            else { Confirm-ClusterAccess }
            Write-Warning "Trying again after: $($failure.Exception.Message)"
        }
    }
}

# ---------------------------------------------------------------------------
# Terraform
# ---------------------------------------------------------------------------

$script:ControllerAddress = 'helm_release.load_balancer_controller'

function Assert-BuildPlan {
    param([Parameter(Mandatory = $true)]$Plan, [string]$Root)

    if ($Plan.PSObject.Properties['errored'] -and $Plan.errored) { throw "$Root plan has errors." }
    # A lost connection can leave the installation of the load balancer controller unfinished. Only Terraform's own mark for
    # an unfinished creation allows this one replacement; the controller holds no data.
    $unfinished = @(Get-Items $Plan 'resource_changes' | Where-Object { $Root -ceq 'environments/prod-addons' -and $_.address -ceq $script:ControllerAddress -and "$(Get-Items $_ 'action_reason')" -ceq 'replace_because_tainted' } |
            ForEach-Object { "$(@($_.change.actions) -join '+') $($_.address)" })
    $bad = @(Get-PlanChanges -Plan $Plan | Where-Object { $_ -cnotmatch ' output\.' -and $_ -cmatch '^\S*(delete|forget)' -and $unfinished -cnotcontains $_ })
    if ($bad.Count -gt 0) { throw "$Root plan would remove or replace resources: $($bad -join '; ')" }
}

function Build-TerraformRoot {
    param([string]$Root, [string]$WorkDirectory)

    Write-Host "Terraform: $Root"
    if (Test-Path -LiteralPath (Join-Path $script:RepoRoot "terraform\$($Root.Replace('/', '\'))\errored.tfstate")) {
        throw "$Root has a file errored.tfstate: an earlier run could not save its state to AWS. Nothing was changed. Ask for help before continuing; do not delete this file."
    }
    Invoke-Native -Command 'terraform' -Arguments @((Get-ChdirArgument -Root $Root), 'init', '-input=false', '-lockfile=readonly') | Out-Null
    if ($Root -ceq 'environments/prod') {
        $plan = New-ProdPlan -WorkDirectory $WorkDirectory -AdminCidrs @(Get-SettledAdminCidrs) -Quiet
    }
    elseif ($Root -ceq 'bootstrap/remote-state') {
        $file = Join-Path $WorkDirectory 'state-bucket.tfvars.json'
        [IO.File]::WriteAllText($file, (@{ state_bucket_name = $script:StateBucket } | ConvertTo-Json -Compress))
        $plan = New-SavedPlan -Root $Root -WorkDirectory $WorkDirectory -ExtraArguments "-var-file=$file" -Quiet
    }
    else { $plan = New-SavedPlan -Root $Root -WorkDirectory $WorkDirectory -Quiet }

    Assert-BuildPlan -Plan $plan.Content -Root $Root
    $changes = @(Get-PlanChanges -Plan $plan.Content)
    $imports = @(Get-Items $plan.Content 'resource_changes' | Where-Object { @(Get-Items $_.change 'importing').Count -gt 0 })
    if ($changes.Count + $imports.Count -eq 0) { Write-Host "PASS: $Root is already built"; return }
    Write-Host "  $($changes.Count) change(s), $($imports.Count) import(s), nothing is removed"
    if ($Root -ceq 'environments/prod-addons' -and $changes -ccontains "create $script:ControllerAddress") {
        # An interrupted installation leaves a Helm record that Terraform does not know and that blocks the name. Only this
        # record is removed; the new installation takes over the objects that already exist.
        Invoke-Kubectl -Arguments @('delete', 'secret', '-n', 'kube-system', '-l', 'owner=helm,name=aws-load-balancer-controller', '--ignore-not-found') | Out-Null
    }
    Invoke-Native -Command 'terraform' -ShowOutput -Arguments @($plan.Chdir, 'apply', '-input=false', '-lock-timeout=60s', $plan.Path)
    Write-Host "PASS: $Root"
}

# Outputs stay in memory and are never printed.
function Get-TerraformOutputs {
    param([string]$Root)

    $json = (Invoke-Native -Command 'terraform' -Arguments @((Get-ChdirArgument -Root $Root), 'output', '-json')) -join "`n"
    $values = @{}
    foreach ($x in ($json | ConvertFrom-Json).PSObject.Properties) { $values[$x.Name] = $x.Value.value }
    return $values
}

# The only source of generated addresses. Every value is checked before it is used anywhere.
function Get-RuntimeValues {
    $prod = Get-TerraformOutputs -Root 'environments/prod'
    $vault = Get-TerraformOutputs -Root 'environments/vault'
    $values = [ordered]@{
        PublicOrigin  = $prod['api_gateway_url']
        DatabaseHost  = $prod['rds_address']
        MasterSecret  = $prod['rds_master_secret_arn']
        Issuer        = $prod['eks_oidc_issuer']
        TargetGroup   = $prod['frontend_target_group_arn']
        PublicBucket  = $prod['public_images_bucket_name']
        PrivateBucket = $prod['private_images_bucket_name']
        AlertQueue    = $prod['security_alerts_queue_url']
        DeployLambda  = $prod['cd_lambda_function_name']
        VaultInstance = $vault['vault_instance_id']
        VaultAddress  = "https://$($vault['vault_private_ip']):8200"
    }
    $patterns = @{
        PublicOrigin  = '^https://[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$'
        DatabaseHost  = '^[a-z0-9.-]+\.rds\.amazonaws\.com$'
        MasterSecret  = '^arn:aws:secretsmanager:[a-z0-9-]+:\d{12}:secret:\S+$'
        Issuer        = '^https://oidc\.eks\.[a-z0-9-]+\.amazonaws\.com/id/[A-Z0-9]+$'
        TargetGroup   = '^arn:aws:elasticloadbalancing:[a-z0-9-]+:\d{12}:targetgroup/[A-Za-z0-9/-]+$'
        PublicBucket  = '^restaurant-prod-public-images-[a-z0-9-]+$'
        PrivateBucket = '^restaurant-prod-private-images-[a-z0-9-]+$'
        AlertQueue    = '^https://sqs\.[a-z0-9-]+\.amazonaws\.com/\d{12}/restaurant-prod-security-alerts$'
        DeployLambda  = '^restaurant-prod-[a-z0-9-]+$'
        VaultInstance = '^i-[0-9a-f]+$'
        VaultAddress  = '^https://10(\.\d{1,3}){3}:8200$'
    }
    foreach ($name in $values.Keys) { if ([string]$values[$name] -cnotmatch $patterns[$name]) { throw "Terraform returned no valid value for $name." } }
    return [pscustomobject]$values
}

# ---------------------------------------------------------------------------
# Vault server and database
# ---------------------------------------------------------------------------

function Wait-VaultInstance {
    param([string]$Expected)

    for ($try = 1; $try -le 40; $try++) {
        $info = Invoke-Aws2 @('ssm', 'describe-instance-information', '--filters', "Key=InstanceIds,Values=$Expected")
        if (@(Get-Items $info 'InstanceInformationList' | Where-Object { $_.PingStatus -ceq 'Online' }).Count -eq 1) { Write-Host "PASS: Vault server $Expected is online"; return }
        if ($try -eq 1) { Write-Host 'Waiting for the new Vault server (up to 10 minutes)' }
        Start-Sleep -Seconds 15
    }
    throw 'The Vault server did not connect to Systems Manager within 10 minutes. Run the same command again.'
}

# The one-time network key exists in AWS only while the server is configured.
# Every call creates a new certificate authority with a generated passphrase in a folder of its own. An older one is never
# read or changed. After an interruption the next run creates another one and signs the server certificate again.
function Initialize-VaultServer {
    param([string]$TailscaleKey, $Record, [string]$Passphrase, [string]$WorkDirectory)

    $ca = Get-Date -Format 'yyyyMMddHHmmss'
    $caPassphrase = New-DatabasePassword

    $name = '/restaurant/prod/vault/tailscale-auth-key'
    $file = Join-Path $WorkDirectory 'network-key.json'
    try {
        [IO.File]::WriteAllText($file, (@{ Name = $name; Type = 'SecureString'; Overwrite = $true; Value = $TailscaleKey } | ConvertTo-Json -Compress))
        Invoke-Aws2 @('ssm', 'put-parameter', '--cli-input-json', ('file://' + $file.Replace('\', '/'))) | Out-Null
        [IO.File]::Delete($file)
        Write-Host 'Ansible: configuring the Vault server'
        Invoke-Wsl -ShowOutput -Secrets @{ VAULT_CA_PASSPHRASE = $caPassphrase; VAULT_CA_BOOTSTRAP = 'true' } -Script (
            "export VAULT_CA_DIR=`$HOME/.restonex-vault-pki/$ca && test ! -e `$VAULT_CA_DIR && " +
            'export ANSIBLE_CONFIG=$PWD/ansible.cfg ANSIBLE_COLLECTIONS_PATH=$HOME/.venvs/restaurant-ansible/collections && ' +
            'export PATH=$HOME/.venvs/restaurant-ansible/bin:$PATH && ansible-playbook playbooks/vault.yml </dev/null')
    }
    finally {
        [IO.File]::Delete($file)
        foreach ($x in @(Get-ProjectParameters | Where-Object { $_ -ceq $name })) { Invoke-Aws2 @('ssm', 'delete-parameter', '--name', $x) | Out-Null }
    }
    $key = (Invoke-Wsl -Script "cat ~/.restonex-vault-pki/$ca/ca.key") -join "`n"
    Invoke-BackupWorker -WorkDirectory $WorkDirectory -Environment @{ RX_MODE = 'save-vault-ca'; RX_PASSPHRASE = $Passphrase; RX_WORK = $WorkDirectory.Replace('\', '/')
        RX_DEST = $Record.Folder.Replace('\', '/'); RX_CA_PASSPHRASE = $caPassphrase; RX_CA_KEY = $key }
    $Record.VaultCa = $ca
    Write-Host 'PASS: Vault server configured with a new certificate authority; the network key was deleted from AWS'
}

# Points the Vault client of this Windows user to the new server. Files of an older Vault stay as they are.
function Set-UserVariable { param([string]$Name, [string]$Value) [Environment]::SetEnvironmentVariable($Name, $Value, 'User') }

function Set-VaultClient {
    param([string]$CaId, [string]$Address, [string]$WorkDirectory)

    $file = Join-Path $script:Settings.ClientFolder "vault-ca-$CaId.crt"
    [IO.Directory]::CreateDirectory($script:Settings.ClientFolder) | Out-Null
    [IO.File]::WriteAllText($file, [IO.File]::ReadAllText((Join-Path $WorkDirectory 'vault-ca.crt')))
    if ($Address -cnotmatch '^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$') { Write-Warning "The Tailscale address of Vault is unknown. Set VAULT_ADDR yourself and VAULT_CACERT to $file."; return }
    Set-UserVariable -Name 'VAULT_ADDR' -Value "https://${Address}:8200"
    Set-UserVariable -Name 'VAULT_CACERT' -Value $file
    Write-Host "PASS: VAULT_ADDR and VAULT_CACERT of this Windows user point to the new Vault (new terminals only). Public certificate for other developers: $file"
}

function Save-PublicCertificates {
    param([string]$CaId, [string]$WorkDirectory)

    if ($CaId -cnotmatch '^\d{14}$') { throw 'The certificate authority of this rebuild is unknown. Run Down and then Up.' }
    $ca = (Invoke-Wsl -Script "cat ~/.restonex-vault-pki/$CaId/ca.crt") -join "`n"
    $region = $script:Settings.Region
    $rds = (Invoke-Native -Command $script:Settings.Curl -Arguments @('--disable', '--silent', '--show-error', '--fail', '--proto', '=https', '--tlsv1.2', '--max-time', '30',
            '--url', "https://truststore.pki.rds.amazonaws.com/$region/$region-bundle.pem")) -join "`n"
    foreach ($text in $ca, $rds) { if ($text -cnotmatch '^-----BEGIN CERTIFICATE-----' -or $text -cmatch 'PRIVATE KEY') { throw 'A certificate authority could not be read.' } }
    [IO.File]::WriteAllText((Join-Path $WorkDirectory 'vault-ca.crt'), "$ca`n")
    [IO.File]::WriteAllText((Join-Path $WorkDirectory 'rds-ca.crt'), "$rds`n")
}

function New-DatabasePassword {
    $bytes = New-Object byte[] 24
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Initialize-VaultAndDatabase {
    param($Values, $Record, [string]$Passphrase, [string]$WorkDirectory)

    $unix = $WorkDirectory.Replace('\', '/')
    $statusFile = Join-Path $WorkDirectory 'vault-status'
    $vaultTunnel = $null
    $databaseTunnel = $null
    try {
        $vaultPort = Get-FreeTcpPort
        $vaultTunnel = Start-DatabaseTunnel -InstanceId $Values.VaultInstance -DatabaseHost '127.0.0.1' -RemotePort 8200 -LocalPort $vaultPort -WorkDirectory $WorkDirectory
        $base = @{
            RX_MODE = 'vault-setup'; RX_PASSPHRASE = $Passphrase; RX_WORK = $unix; RX_DEST = $Record.Folder.Replace('\', '/')
            RX_REPO = $script:RepoRoot.Replace('\', '/'); RX_RECORD = "$($Record.Folder.Replace('\', '/'))/vault-record.json.gpg"
            RX_VAULT_PORT = $vaultPort; RX_VAULT_CA = "$unix/vault-ca.crt"
            RX_ADDRESS_FILE = "$unix/vault-address"
        }
        Invoke-BackupWorker -WorkDirectory $WorkDirectory -Environment ($base + @{ RX_VAULT_TASK = 'check'; RX_STATUS_FILE = "$unix/vault-status" })
        $status = [IO.File]::ReadAllText($statusFile)
        if ($status -ceq 'complete') { Write-Host 'PASS: Vault and the database logins are already configured'; return }

        $secrets = @{}
        if ($status -ceq 'open') {
            $master = (Invoke-Aws2 @('secretsmanager', 'get-secret-value', '--secret-id', $Values.MasterSecret)).SecretString | ConvertFrom-Json
            if ($master.username -cne $script:Settings.DbAdmin) { throw 'Unexpected database administrator.' }
            $secrets = @{ RX_ROTATOR_PASSWORD = (New-DatabasePassword); RX_MIGRATOR_PASSWORD = (New-DatabasePassword) }
            $databasePort = Get-FreeTcpPort
            $databaseTunnel = Start-DatabaseTunnel -InstanceId $Values.VaultInstance -DatabaseHost $Values.DatabaseHost -LocalPort $databasePort -WorkDirectory $WorkDirectory
            Invoke-BackupWorker -WorkDirectory $WorkDirectory -Environment ($secrets + @{
                    RX_MODE = 'provision-database'; RX_PASSPHRASE = $Passphrase; RX_WORK = $unix; RX_REPO = $base.RX_REPO
                    RX_DEST = (Join-Path $BackupRoot $Record.Backup).Replace('\', '/'); RX_RESTORE_DATA = $(if ($Record.RestoreData) { 'true' } else { 'false' })
                    RX_PG_BIN = $script:Settings.PostgresBin.Replace('\', '/'); RX_DB_HOST = $Values.DatabaseHost; RX_DB_PORT = $databasePort
                    RX_ADMIN_USER = $script:Settings.DbAdmin; RX_ADMIN_PASSWORD = $master.password
                })
        }
        Invoke-BackupWorker -WorkDirectory $WorkDirectory -Environment ($base + $secrets + @{ RX_VAULT_TASK = 'setup'; RX_DB_HOST = $Values.DatabaseHost; RX_ISSUER = $Values.Issuer })
    }
    finally {
        Stop-DatabaseTunnel -Process $databaseTunnel
        Stop-DatabaseTunnel -Process $vaultTunnel
    }
    Write-Host 'PASS: Vault initialized, fresh database logins, root token revoked'
}

# ---------------------------------------------------------------------------
# Application
# ---------------------------------------------------------------------------

function Invoke-Kubectl {
    param([string[]]$Arguments, [switch]$ShowOutput)

    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    $context = "arn:aws:eks:$($script:Settings.Region):${account}:cluster/$($script:Settings.Cluster)"
    return (Invoke-ClusterCall -LongWait:($Arguments[0] -cin 'rollout', 'wait') { Invoke-Native -Command 'kubectl' -ShowOutput:$ShowOutput -Arguments (@('--context', $context) + $Arguments) })
}

# Fills the placeholders of a manifest in the private work directory. The repository stays unchanged.
function Publish-Manifest {
    param([string]$Path, [hashtable]$Replace = @{}, [string]$WorkDirectory)

    $text = [IO.File]::ReadAllText((Join-Path $script:RepoRoot "kubernetes\$Path"))
    foreach ($name in $Replace.Keys) {
        if (-not $text.Contains($name)) { throw "$Path does not contain $name." }
        $text = $text.Replace($name, $Replace[$name])
    }
    if ($text -cmatch 'RESTONEX_[A-Z_]+') { throw "$Path still contains $($Matches[0])." }
    $file = Join-Path $WorkDirectory 'manifest.yml'
    [IO.File]::WriteAllText($file, $text)
    Invoke-Kubectl -Arguments @('apply', '-f', $file) | Out-Null
}

function Publish-ConfigMap {
    param([string]$Name, [System.Collections.IDictionary]$Data, [string]$WorkDirectory)

    $map = [ordered]@{ apiVersion = 'v1'; kind = 'ConfigMap'; metadata = [ordered]@{ name = $Name; namespace = $script:Settings.Namespace }; data = $Data }
    $file = Join-Path $WorkDirectory 'configmap.json'
    [IO.File]::WriteAllText($file, ($map | ConvertTo-Json -Depth 5))
    # Server-side: the certificate bundle is too large for the annotation of a normal apply.
    Invoke-Kubectl -Arguments @('apply', '--server-side', '--force-conflicts', '-f', $file) | Out-Null
}

function Get-KubernetesText {
    param([string]$Path)
    return [IO.File]::ReadAllText((Join-Path $script:RepoRoot "kubernetes\$Path")).Replace("`r`n", "`n")
}

# Starts a job again from nothing and returns only after it succeeded.
function Invoke-ClusterJob {
    param([string]$Path, [string]$Name, [hashtable]$Replace, [string]$WorkDirectory)

    $n = @('-n', $script:Settings.Namespace)
    Invoke-Kubectl -Arguments (@('delete', 'job', $Name, '--ignore-not-found', '--wait', '--timeout=120s') + $n) | Out-Null
    Publish-Manifest -Path $Path -Replace $Replace -WorkDirectory $WorkDirectory
    for ($try = 1; $try -le 130; $try++) {
        $job = Invoke-KubectlJson (@('get', 'job', $Name) + $n)
        $done = @(Get-Items $job.status 'conditions' | Where-Object { $_.status -ceq 'True' } | ForEach-Object { $_.type })
        if ($done -ccontains 'Complete' -or $done -ccontains 'Failed') { break }
        Start-Sleep -Seconds 5
    }
    # These programs print only fixed results, never data or credentials.
    Invoke-Kubectl -ShowOutput -Arguments (@('logs', "job/$Name") + $n)
    if ($done -cnotcontains 'Complete') { throw "$Name did not succeed. Its output is shown above." }
}

function Publish-Application {
    param($Values, $Images, [bool]$RestoreData, [string]$WorkDirectory)

    $n = @('-n', $script:Settings.Namespace)
    $work = @{ WorkDirectory = $WorkDirectory }
    foreach ($path in 'base\namespace.yml', 'base\service-accounts.yml', 'base\migrator-service-account.yml', 'cd\deployer-rbac.yml') { Publish-Manifest -Path $path @work }

    Publish-ConfigMap @work -Name 'restaurant-runtime' -Data ([ordered]@{
            PUBLIC_ORIGIN = $Values.PublicOrigin; VAULT_ADDR = $Values.VaultAddress; DB_HOST = $Values.DatabaseHost
            AWS_REGION = $script:Settings.Region; PUBLIC_BUCKET = $Values.PublicBucket; PRIVATE_BUCKET = $Values.PrivateBucket
        })
    Publish-ConfigMap @work -Name 'restaurant-vault-ca' -Data @{ 'ca.crt' = [IO.File]::ReadAllText((Join-Path $WorkDirectory 'vault-ca.crt')) }
    Publish-ConfigMap @work -Name 'restaurant-rds-ca' -Data @{ 'ca.pem' = [IO.File]::ReadAllText((Join-Path $WorkDirectory 'rds-ca.crt')) }
    Publish-ConfigMap @work -Name 'restaurant-backend-supervisor' -Data @{ 'vault-supervisor.cjs' = (Get-KubernetesText 'backend\vault-supervisor.cjs') }
    Publish-ConfigMap @work -Name 'restaurant-migration-runner' -Data @{ 'migration-runner.cjs' = (Get-KubernetesText 'migrations\migration-runner.cjs') }

    # Checks first without changing anything, then applies pending migrations. Any failure stops before the application changes.
    $migration = @{ RESTONEX_MIGRATION_IMAGE = $Images['migration']; RESTONEX_DATABASE_SOURCE = $(if ($RestoreData) { 'restored' } else { 'empty' }) }
    Invoke-ClusterJob @work -Path 'migrations\preflight-job.yml' -Name 'restaurant-db-preflight' -Replace $migration
    Invoke-ClusterJob @work -Path 'migrations\deploy-job.yml' -Name 'restaurant-db-migrate' -Replace $migration
    Write-Host 'PASS: database structure and migration history'

    foreach ($path in 'backend\service.yml', 'frontend\service.yml') { Publish-Manifest -Path $path @work }
    Publish-Manifest @work -Path 'frontend\target-group-binding.yml' -Replace @{ RESTONEX_TARGET_GROUP_ARN = $Values.TargetGroup }
    Publish-Manifest @work -Path 'backend\deployment.yml' -Replace @{ RESTONEX_BACKEND_IMAGE = $Images['backend'] }
    Publish-Manifest @work -Path 'frontend\deployment.yml' -Replace @{ RESTONEX_FRONTEND_IMAGE = $Images['frontend'] }
    foreach ($name in 'restaurant-backend', 'restaurant-frontend') { Invoke-Kubectl -ShowOutput -Arguments (@('rollout', 'status', "deployment/$name", '--timeout=600s') + $n) }
    Confirm-RunningImages -Images $Images
}

# Only for an empty database: the owner types the name, e-mail address and password of the first account.
function New-FirstOwner {
    param($Images, [string]$WorkDirectory)

    $pod = 'restaurant-owner-bootstrap'
    $n = @('-n', $script:Settings.Namespace)
    Publish-ConfigMap -Name $pod -Data @{ 'owner-bootstrap.mjs' = (Get-KubernetesText 'bootstrap\owner-bootstrap.mjs') } -WorkDirectory $WorkDirectory
    Invoke-Kubectl -Arguments (@('delete', 'pod', $pod, '--ignore-not-found', '--wait', '--timeout=120s') + $n) | Out-Null
    try {
        Publish-Manifest -Path 'bootstrap\owner-bootstrap.yml' -Replace @{ RESTONEX_MIGRATION_IMAGE = $Images['migration'] } -WorkDirectory $WorkDirectory
        Invoke-Kubectl -Arguments (@('wait', "pod/$pod", '--for=condition=Ready', '--timeout=180s') + $n) | Out-Null
        $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
        # Needs the real console, so the output is not redirected.
        & kubectl --context "arn:aws:eks:$($script:Settings.Region):${account}:cluster/$($script:Settings.Cluster)" exec -it $pod -n $script:Settings.Namespace -- /nodejs/bin/node /bootstrap/owner-bootstrap.mjs
        if ($LASTEXITCODE -ne 0) { throw 'The first owner account was not created. Run the same command again.' }
    }
    finally {
        Invoke-Kubectl -Arguments (@('delete', 'pod', $pod, '--ignore-not-found', '--wait', '--timeout=120s') + $n) | Out-Null
        Invoke-Kubectl -Arguments (@('delete', 'configmap', $pod, '--ignore-not-found') + $n) | Out-Null
    }
}

function Wait-Website {
    param([string]$Origin)

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    for ($try = 1; $try -le 30; $try++) {
        try {
            $health = Invoke-RestMethod -Uri "$Origin/api/v1/health" -TimeoutSec 20
            if ($health.status -ceq 'ok' -and $health.database -ceq 'up') { Write-Host 'PASS: the website answers through the new address'; return }
            $reason = 'the application is unhealthy'
        }
        catch { $reason = $_.Exception.Message }
        Start-Sleep -Seconds 10
    }
    throw "The website did not become healthy within 5 minutes: $reason"
}

# The deployment function of the CI pipeline checks its cluster access, both images and the lock without changing them.
function Assert-Deployment {
    param([string]$Name, [string]$WorkDirectory)

    $payload = Join-Path $WorkDirectory 'preflight.json'
    $answer = Join-Path $WorkDirectory 'preflight-answer.json'
    [IO.File]::WriteAllText($payload, '{"mode":"preflight"}')
    $result = Invoke-Aws2 @('lambda', 'invoke', '--function-name', $Name, '--cli-binary-format', 'raw-in-base64-out', '--payload', ('file://' + $payload.Replace('\', '/')), $answer)
    if ($result.PSObject.Properties['FunctionError'] -or ([IO.File]::ReadAllText($answer) | ConvertFrom-Json).status -cne 'CD-PREFLIGHT-PASS') { throw 'The deployment pipeline check failed. See the log group of the deployment function.' }
    Write-Host 'PASS: CI/CD can deploy to the new cluster'
}

# n8n keeps its workflow, e-mail login and encryption key in the local Docker volume. Only its temporary AWS access is
# renewed. The values go through standard input and exist in the container only until the import is finished.
function Update-Monitoring {
    param([string]$Queue, [string]$Account)

    $workflow = [IO.File]::ReadAllText((Join-Path $script:RepoRoot 'monitoring\n8n\workflows\restonex-security-incidents.json'))
    if (-not $workflow.Contains($Queue)) { throw 'The n8n workflow uses another queue address than the one that was created.' }
    $container = $script:Settings.N8nContainer
    if (@(Invoke-Native -Command 'docker' -Arguments @('ps', '--filter', "name=^/$container$", '--format', '{{.Names}}')) -cnotcontains $container) {
        Write-Warning "$container is not running. Alerts wait in the queue. Start it and run the same command again to renew its AWS access."
        return
    }

    # Without --decrypted the secret part stays encrypted; only ID, name and type are used.
    $list = ((Invoke-Native -Command 'docker' -Arguments @('exec', $container, 'n8n', 'export:credentials', '--all')) -join "`n")
    $start = $list.IndexOf('[')
    if ($start -lt 0) { throw 'The n8n credentials could not be listed.' }
    $aws = @($list.Substring($start) | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.type -ceq 'aws' })
    if ($aws.Count -ne 1) { throw "Expected one AWS credential in n8n, found $($aws.Count)." }
    $session = (Invoke-Aws2 @('sts', 'assume-role', '--role-arn', "arn:aws:iam::${Account}:role/restaurant-prod-n8n-security-reader", '--role-session-name', 'n8n', '--duration-seconds', '14400')).Credentials
    $credential = ConvertTo-Json -Compress -Depth 4 -InputObject @(@{
            id = $aws[0].id; name = $aws[0].name; type = 'aws'
            data = @{ region = $script:Settings.Region; accessKeyId = $session.AccessKeyId; secretAccessKey = $session.SecretAccessKey; temporaryCredentials = $true; sessionToken = $session.SessionToken }
        })
    # Windows PowerShell adds invisible bytes at the start in a UTF-8 terminal, and n8n then rejects the file. As base64 text
    # everything that does not belong to the value can be removed on the other side.
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($credential)) |
        & docker exec -i $container sh -c 'umask 077; tr -cd A-Za-z0-9+/= | base64 -d >/tmp/aws-access.json && n8n import:credentials --input=/tmp/aws-access.json >/dev/null 2>&1; code=$?; rm -f /tmp/aws-access.json; exit $code'
    if ($LASTEXITCODE -ne 0) { throw "The AWS access of n8n could not be renewed (exit code $LASTEXITCODE)." }
    Write-Host 'PASS: n8n has new AWS access for 4 hours'
}

# ---------------------------------------------------------------------------
# Up
# ---------------------------------------------------------------------------

function Read-Secret {
    param([string]$Prompt, [string]$Pattern, [string]$Problem)

    $value = ConvertTo-PlainText (Read-Host $Prompt -AsSecureString)
    if ($value -cnotmatch $Pattern) { throw $Problem }
    return $value
}

function Invoke-Up {
    param([string]$Name, [switch]$EmptyDatabase, [switch]$UseBackupImages)

    Assert-CleanTerraformEnvironment
    Assert-BackupLocation -Path $BackupRoot
    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    if ($account -notmatch '^\d{12}$') { throw 'The AWS account could not be identified.' }
    Assert-RebuildTools -Account $account

    $existing = @(Get-ProjectInventory | Where-Object { $_.Class -ceq 'Billable' })
    $record = Read-RebuildRecord -Account $account
    if ($existing.Count -gt 0 -and -not $record) { throw "$($existing.Count) project resource(s) exist that this command did not create. Run -Action Down first. Nothing was changed." }
    if ($existing.Count -eq 0) { $record = $null }
    if ($record) {
        Write-Host "Continuing the rebuild that started at $($record.Started)"
        if (($Name -and $Name -cne $record.Backup) -or ($EmptyDatabase -and $record.RestoreData)) { throw 'The unfinished rebuild uses another backup or database option. Run Down first to change it.' }
    }
    else {
        $stamp = Get-Date -Format 'yyyyMMddHHmmss'
        $record = [pscustomobject]@{ Account = $account; Started = $stamp; Backup = (Select-RebuildBackup -Name $Name); RestoreData = (-not $EmptyDatabase)
            Folder = (Join-Path $BackupRoot "$stamp-rebuild"); ServerReady = ''; VaultCa = ''; OwnerReady = $false; Release = $null }
    }
    Assert-IntactBackup -Folder (Join-Path $BackupRoot $record.Backup) | Out-Null
    # Stops here when the address cannot be verified. It is never stored: the cluster step discovers it again.
    $adminCidrs = @(Get-DesiredAdminCidrs)
    $progress = 'backup'
    if (-not $UseBackupImages) {
        $source = Get-ApprovedSource
        $progress = Get-ReleaseProgress -Release $record.Release -Commit $source.Commit -Account $account
    }

    Write-Host "AWS account $account, region $($script:Settings.Region)"
    Write-Host "Backup:   $($record.Backup) (verified)"
    Write-Host "Database: $(if ($record.RestoreData) { 'restored from this backup' } else { 'empty; the first owner account is created at the end' })"
    if ($UseBackupImages) { Write-Warning 'The OLDER images of the backup are deployed. No source code is built, tested or scanned.' }
    else {
        Write-Host "Source:   $($source.Commit) (main on GitHub, $($source.Details))"
        Write-Host "Images:   $(@{ none = 'new; built, tested and scanned before anything changes in AWS'; built = 'built by the last run; scanned again'; pushed = 'already in the registry, tested by the last run' }[$progress])"
        if ($source.Ignored.Count -gt 0) { Write-Warning "$($source.Ignored.Count) local file(s) in backend or frontend differ from this commit and are NOT part of the release: $(@($source.Ignored | Select-Object -First 5) -join ', ')" }
    }
    Write-Host "Cluster access: only $($adminCidrs -join ', '). If your address changes, the cluster is updated to the new /32 automatically."
    Write-Host 'This creates billable AWS resources (about 11 USD per day) until Down runs. The website gets a new address.'
    Write-Host 'Do not push to GitHub until this is finished.'
    if (-not (Confirm-Typed -Phrase "$(if ($UseBackupImages) { 'DEPLOY-BACKUP-IMAGES' } else { 'BUILD-RESTONEX' })-$account")) { Write-Host 'Cancelled. Nothing was changed.'; return }

    $passphrase = Read-Secret -Prompt "Passphrase of backup $($record.Backup)" -Pattern '^.{20,}$' -Problem 'The passphrase must contain at least 20 characters.'
    $token = ''
    if ($progress -ceq 'none') { $token = Read-Secret -Prompt 'GitHub token that can only read packages (read:packages)' -Pattern '^[A-Za-z0-9_]{20,}$' -Problem 'This is not a GitHub token.' }
    $networkKey = ''
    if (-not $record.ServerReady) {
        $networkKey = Read-Secret -Prompt 'New one-time Tailscale auth key with tag:restaurant-vault (tskey-auth-...)' -Pattern '^tskey-auth-[A-Za-z0-9-]+$' -Problem 'This is not a Tailscale auth key.'
    }

    $website = ''
    $images = $null
    $releaseName = ''
    $state = 'the address exists, but this run did not finish the deployment'
    $problems = @()
    $finished = $false
    $work = New-WorkDirectory
    try {
        # A running website keeps its address while new images are checked.
        if ($existing.Count -gt 0) { try { $website = (Get-LiveApi).ApiEndpoint } catch { Write-Host 'The website address does not exist yet.' } }
        $unix = $work.Replace('\', '/')
        Invoke-BackupWorker -WorkDirectory $work -Environment @{ RX_MODE = 'check-backup'; RX_PASSPHRASE = $passphrase; RX_WORK = $unix; RX_DEST = (Join-Path $BackupRoot $record.Backup).Replace('\', '/') }
        if (-not (Test-Path -LiteralPath $record.Folder)) { New-PrivateDirectory -Path $record.Folder | Out-Null }
        Save-RebuildRecord -Record $record

        # A failed build, test or scan stops here. Nothing in AWS was changed and no older image is used instead.
        if ($progress -cin 'none', 'built') {
            $record.Release = Build-Release -Source $source -Release $record.Release -Token $token -WorkDirectory $work -ScanOnly:($progress -ceq 'built')
            Save-RebuildRecord -Record $record
        }

        New-StateBucket -WorkDirectory $work
        foreach ($root in 'bootstrap/remote-state', 'environments/persistent', 'environments/prod', 'environments/vault') { Build-TerraformRoot -Root $root -WorkDirectory $work }
        Invoke-Native -Command 'aws' -Arguments @('eks', 'update-kubeconfig', '--region', $script:Settings.Region, '--name', $script:Settings.Cluster) | Out-Null
        $script:KeepClusterAccess = $true
        Confirm-ClusterAccess
        Invoke-ClusterCall { Build-TerraformRoot -Root 'environments/prod-addons' -WorkDirectory $work }
        $values = Get-RuntimeValues
        $website = $values.PublicOrigin

        Wait-VaultInstance -Expected $values.VaultInstance
        if ($record.ServerReady -cne $values.VaultInstance) {
            if (-not $networkKey) { throw 'The Vault server was replaced since the last run. Run Down and then Up.' }
            Initialize-VaultServer -TailscaleKey $networkKey -Record $record -Passphrase $passphrase -WorkDirectory $work
            $record.ServerReady = $values.VaultInstance
            Save-RebuildRecord -Record $record
        }
        Save-PublicCertificates -CaId $record.VaultCa -WorkDirectory $work
        Initialize-VaultAndDatabase -Values $values -Record $record -Passphrase $passphrase -WorkDirectory $work
        Set-VaultClient -CaId $record.VaultCa -Address ([IO.File]::ReadAllText((Join-Path $work 'vault-address'))) -WorkDirectory $work

        $releaseName = Restore-OfflineStorage -BackupName $record.Backup -Passphrase $passphrase -WorkDirectory $work -RestoreData $record.RestoreData -RestoreImages:$UseBackupImages
        if ($UseBackupImages) { $target = Get-RegistryImages -Name $releaseName -Account $account }
        else {
            $releaseName = $record.Release.Name
            if ($progress -ceq 'pushed') { $target = Get-RegistryImages -Name $releaseName -Account $account }
            else {
                $target = Publish-Release -Release $record.Release -Account $account -WorkDirectory $work
                $record.Release.Images = [pscustomobject]$target
                $record.Release.Pushed = $true
                Save-RebuildRecord -Record $record
            }
        }
        # The steps before this one take long enough for another address change.
        Confirm-ClusterAccess
        Publish-Application -Values $values -Images $target -RestoreData $record.RestoreData -WorkDirectory $work
        # Shown as deployed only after the digest of every pod was checked.
        $images = $target
        if (-not $record.RestoreData -and -not $record.OwnerReady) {
            Confirm-ClusterAccess
            New-FirstOwner -Images $target -WorkDirectory $work
            $record.OwnerReady = $true
            Save-RebuildRecord -Record $record
        }
        Wait-Website -Origin $values.PublicOrigin
        $state = 'online'

        # The website works from here on. One failed step does not hide the result of the others, but Up does not pass.
        $steps = [ordered]@{
            'CI/CD check'        = { Assert-Deployment -Name $values.DeployLambda -WorkDirectory $work }
            'n8n AWS access'     = { Update-Monitoring -Queue $values.AlertQueue -Account $account }
            'Final verification' = { Confirm-ClusterAccess; Invoke-Verify }
        }
        foreach ($step in $steps.Keys) {
            try { & $steps[$step] }
            catch { Write-Warning "${step}: $($_.Exception.Message)"; $problems += "${step}: $($_.Exception.Message)" }
        }
        if ($problems.Count -gt 0) {
            $state = "online, but $($problems.Count) later step(s) failed"
            throw "The website is online, but not everything is finished. Run the same command again. $($problems -join ' | ')"
        }
        Write-Host "Vault accounts, MFA keys, recovery keys and the certificate authority are encrypted in $($record.Folder). Show them privately with -Action VaultAccess."
        Write-Warning 'Copy that folder to a second private device. Keep the passphrase separately.'
        Write-Host 'RESTONEX-UP-PASS'
        $finished = $true
    }
    finally {
        $script:KeepClusterAccess = $false
        if ($website) { Show-Deployment -Website $website -State $state -Release $releaseName -Images $images -Color $(if ($finished) { 'Green' } else { 'Yellow' }) }
        Remove-WorkDirectory -Path $work
    }
}

# Prints secrets on purpose, in this console only.
function Show-VaultAccess {
    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    $record = Read-RebuildRecord -Account $account
    if (-not $record) { throw 'No rebuild record found. VaultAccess works after Up.' }
    Write-Warning 'The next output contains passwords and recovery keys. Do not copy it into chats, tickets or screenshots.'
    if (-not (Confirm-Typed -Phrase 'SHOW-VAULT-SECRETS')) { Write-Host 'Cancelled.'; return }
    $passphrase = Read-Secret -Prompt "Passphrase of backup $($record.Backup)" -Pattern '^.{20,}$' -Problem 'The passphrase must contain at least 20 characters.'
    $work = New-WorkDirectory
    try {
        $folder = $record.Folder.Replace('\', '/')
        Invoke-BackupWorker -WorkDirectory $work -Environment @{
            RX_MODE = 'vault-setup'; RX_VAULT_TASK = 'show'; RX_PASSPHRASE = $passphrase; RX_WORK = $work.Replace('\', '/'); RX_DEST = $folder
            RX_REPO = $script:RepoRoot.Replace('\', '/'); RX_RECORD = "$folder/vault-record.json.gpg"
        }
    }
    finally { Remove-WorkDirectory -Path $work }
}
