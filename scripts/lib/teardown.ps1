# Inventory and complete teardown of the Restonex AWS infrastructure.
# Loaded by scripts/restonex.ps1. Run by the human owner only.
#
# Order: database, nodes (this also stops the load balancer controller), load balancer, Terraform roots vault,
# prod and persistent, leftovers, and the Terraform state bucket last. Every step checks what still exists, so an
# interrupted teardown continues when the same command runs again.
# prevent_destroy stays in the repository. Only a private copy without it is used, after the typed confirmation.

$script:ProjectTag = 'RestaurantManagementSystem'
$script:NamePrefix = 'restaurant-prod-'
$script:MonitoringLogGroup = 'RDSOSMetrics'
$script:DestroyRoots = @('environments/vault', 'environments/prod', 'environments/persistent')

function Get-Items {
    param($Response, [string]$Name)

    if ($null -ne $Response -and $Response.PSObject.Properties[$Name]) { $Response.$Name | Where-Object { $null -ne $_ } }
}

function Invoke-Aws2 {
    param([string[]]$Arguments)
    return (Invoke-AwsJson ($Arguments + @('--region', $script:Settings.Region)))
}

function Get-ProjectTagValues {
    param($Item)

    foreach ($list in 'Tags', 'TagSet', 'TagList') {
        foreach ($tag in @(Get-Items $Item $list)) {
            if ($tag.PSObject.Properties['Key'] -and $tag.PSObject.Properties['Value'] -and $tag.Key -ceq 'Project') { [string]$tag.Value }
        }
    }
}

# The current tags of one resource, read directly from its service.
function Get-LiveTags {
    param([string]$Type, [string]$Id)

    $pairs = { param($Map) if ($Map) { @($Map.PSObject.Properties | ForEach-Object { [pscustomobject]@{ Key = $_.Name; Value = $_.Value } }) } }
    $tags = switch ($Type) {
        'S3 bucket' { Get-Items (Invoke-Aws2 @('s3api', 'get-bucket-tagging', '--bucket', $Id)) 'TagSet' }
        'ECR repository' {
            $arn = @((Invoke-Aws2 @('ecr', 'describe-repositories', '--repository-names', $Id)).repositories)[0].repositoryArn
            Get-Items (Invoke-Aws2 @('ecr', 'list-tags-for-resource', '--resource-arn', $arn)) 'tags'
        }
        'RDS instance' { Get-Items (@((Invoke-Aws2 @('rds', 'describe-db-instances', '--db-instance-identifier', $Id)).DBInstances)[0]) 'TagList' }
        'EKS cluster' { & $pairs (@(Get-Items (Invoke-Aws2 @('eks', 'describe-cluster', '--name', $Id)).cluster 'tags')[0]) }
        { $_ -cin 'Load balancer', 'Target group' } { Get-Items (@((Invoke-Aws2 @('elbv2', 'describe-tags', '--resource-arns', $Id)).TagDescriptions)[0]) 'Tags' }
        'Log group' { & $pairs (@(Get-Items (Invoke-Aws2 @('logs', 'list-tags-log-group', '--log-group-name', $Id)) 'tags')[0]) }
        { $_ -cin 'VPC', 'EC2 instance', 'EBS volume', 'EBS snapshot' } { Get-Items (Invoke-Aws2 @('ec2', 'describe-tags', '--filters', "Name=resource-id,Values=$Id")) 'Tags' }
        default { throw "No ownership check exists for: $Type" }
    }
    return [pscustomobject]@{ Tags = @($tags | Where-Object { $null -ne $_ }) }
}

# Runs directly before every deletion. Without proof the resource is kept and the teardown stops.
function Assert-ProjectOwner {
    param([string]$Type, [string]$Id)

    $live = Get-LiveTags -Type $Type -Id $Id
    $foreign = @(Get-ProjectTagValues $live | Where-Object { $_ -cne $script:ProjectTag })
    if ($foreign.Count -gt 0) { throw "$Type $Id belongs to another project ($($foreign -join ', ')). It was not deleted." }
    if ($Type -ceq 'Log group' -and $Id -ceq $script:MonitoringLogGroup) {
        $blocker = Get-MonitoringLogBlocker
        if ($blocker) { throw "Log group $Id was not deleted: $blocker." }
        return
    }
    # AWS services create some log groups without tags; their exact names contain the project name.
    if ($Type -ceq 'Log group' -and (Test-ProjectLogGroup $Id)) { return }
    if (-not (Test-ProjectTags $live)) { throw "$Type $Id has no tag of this project. It was not deleted; please check it." }
}

function Test-ProjectTags {
    param($Item)

    # A Project tag of another project always wins over every other sign.
    if (@(Get-ProjectTagValues $Item | Where-Object { $_ -cne $script:ProjectTag }).Count -gt 0) { return $false }
    foreach ($list in 'Tags', 'TagSet', 'TagList') {
        foreach ($tag in @(Get-Items $Item $list)) {
            if (-not $tag.PSObject.Properties['Key'] -or -not $tag.PSObject.Properties['Value']) { continue }
            if ($tag.Key -ceq 'Project' -and $tag.Value -ceq $script:ProjectTag) { return $true }
            if ($tag.Key -ceq 'Name' -and ([string]$tag.Value).StartsWith($script:NamePrefix, [StringComparison]::Ordinal)) { return $true }
            if ($tag.Key -ceq "kubernetes.io/cluster/$($script:Settings.Cluster)") { return $true }
            if ($tag.Key -cin 'eks:cluster-name', 'aws:eks:cluster-name', 'elbv2.k8s.aws/cluster' -and $tag.Value -ceq $script:Settings.Cluster) { return $true }
        }
    }
    return $false
}

function Test-ProjectName {
    param([string]$Name)
    return $Name.StartsWith($script:NamePrefix, [StringComparison]::Ordinal)
}

function Test-ProjectLogGroup {
    param([string]$Name)
    return ($Name -cmatch '(^|/)restaurant-prod(-|/|$)' -or $Name.StartsWith('/restaurant/prod/', [StringComparison]::Ordinal))
}

# RDS Enhanced Monitoring writes the metrics of every database of the region into one untagged log group, with one
# stream per database. Returns why the group must be kept, or nothing when it belongs only to this project.
# The proof is in the log itself, so it does not need the database or the Terraform states.
function Get-MonitoringLogBlocker {
    $group = @('--log-group-name', $script:MonitoringLogGroup)
    $foreign = @(Get-ProjectTagValues (Get-LiveTags -Type 'Log group' -Id $script:MonitoringLogGroup) | Where-Object { $_ -cne $script:ProjectTag })
    if ($foreign.Count -gt 0) { return "it carries the tag of another project ($($foreign -join ', '))" }

    # Only an explicit interval of 0 proves that a database does not write here.
    $others = @(
        Get-Items (Invoke-Aws2 @('rds', 'describe-db-instances')) 'DBInstances' | Where-Object { $_.DBInstanceIdentifier -cne $script:Settings.DbInstance -and "$(Get-Items $_ 'MonitoringInterval')" -cne '0' } | ForEach-Object { $_.DBInstanceIdentifier }
        Get-Items (Invoke-Aws2 @('rds', 'describe-db-clusters')) 'DBClusters' | Where-Object { "$(Get-Items $_ 'MonitoringInterval')" -cne '0' } | ForEach-Object { $_.DBClusterIdentifier }
    )
    if ($others.Count -gt 0) { return "other databases use it ($($others -join ', '))" }

    $streams = @(Get-Items (Invoke-Aws2 (@('logs', 'describe-log-streams') + $group)) 'logStreams' | ForEach-Object { $_.logStreamName })
    if ($streams.Count -eq 0) { return 'it has no log stream that proves the owner' }
    foreach ($stream in $streams) {
        if ($stream -cnotmatch '^db-[A-Z0-9]+$') { return "log stream $stream is not from a known database" }
        $events = @(Get-Items (Invoke-Aws2 (@('logs', 'filter-log-events') + $group + @('--log-stream-names', $stream, '--page-size', '50', '--max-items', '1'))) 'events')
        if ($events.Count -eq 0) { return "log stream $stream has no entry that proves the owner" }
        try { $entry = $events[0].message | ConvertFrom-Json } catch { return "log stream $stream has an unreadable entry" }
        if ("$(Get-Items $entry 'instanceID')" -cne $script:Settings.DbInstance -or "$(Get-Items $entry 'instanceResourceID')" -cne $stream) { return "log stream $stream belongs to another database" }
    }
}

# Names only; the values are never read.
function Get-ProjectParameters {
    return @(Get-Items (Invoke-Aws2 @('ssm', 'describe-parameters', '--parameter-filters', 'Key=Name,Option=BeginsWith,Values=/restaurant/prod/')) 'Parameters' |
            Where-Object { $_.Name.StartsWith('/restaurant/prod/', [StringComparison]::Ordinal) } | ForEach-Object { $_.Name })
}

function Get-ProjectVpcIds {
    return @(Get-Items (Invoke-Aws2 @('ec2', 'describe-vpcs')) 'Vpcs' | Where-Object { Test-ProjectTags $_ } | ForEach-Object { $_.VpcId })
}

# ---------------------------------------------------------------------------
# Inventory (read-only)
# ---------------------------------------------------------------------------

# Class: Billable, Free, Pending (AWS deletes it later, no charge) or Review (owner unclear, never deleted here).
function Get-ProjectInventory {
    $add = { param($Class, $Type, $Id, $Detail) [pscustomobject]@{ Class = $Class; Type = $Type; Id = [string]$Id; Detail = [string]$Detail } }
    $cluster = $script:Settings.Cluster
    $vpcs = @(Get-ProjectVpcIds)
    foreach ($id in $vpcs) { & $add 'Free' 'VPC' $id '' }

    foreach ($reservation in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-instances')) 'Reservations')) {
        foreach ($i in @(Get-Items $reservation 'Instances')) {
            if ($i.State.Name -cne 'terminated' -and (Test-ProjectTags $i)) { & $add 'Billable' 'EC2 instance' $i.InstanceId $i.State.Name }
        }
    }
    foreach ($v in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-volumes')) 'Volumes')) {
        if (Test-ProjectTags $v) { & $add 'Billable' 'EBS volume' $v.VolumeId "$($v.Size) GB $($v.State)" }
        elseif ($v.State -ceq 'available') { & $add 'Review' 'EBS volume' $v.VolumeId "$($v.Size) GB, unused, no project tag" }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-snapshots', '--owner-ids', 'self')) 'Snapshots')) {
        if (Test-ProjectTags $x) { & $add 'Billable' 'EBS snapshot' $x.SnapshotId $x.State } else { & $add 'Review' 'EBS snapshot' $x.SnapshotId 'no project tag' }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-nat-gateways')) 'NatGateways')) {
        if ($x.State -cne 'deleted' -and ($vpcs -ccontains $x.VpcId -or (Test-ProjectTags $x))) { & $add 'Billable' 'NAT gateway' $x.NatGatewayId $x.State }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-addresses')) 'Addresses')) {
        if (Test-ProjectTags $x) { & $add 'Billable' 'Elastic IP' $x.AllocationId '' }
        elseif (-not $x.PSObject.Properties['AssociationId']) { & $add 'Review' 'Elastic IP' $x.AllocationId 'unused, no project tag' }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-vpc-endpoints')) 'VpcEndpoints')) {
        if ($x.State -cne 'deleted' -and ($vpcs -ccontains $x.VpcId -or (Test-ProjectTags $x))) {
            & $add $(if ($x.VpcEndpointType -ceq 'Gateway') { 'Free' } else { 'Billable' }) 'VPC endpoint' $x.VpcEndpointId $x.ServiceName
        }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('elbv2', 'describe-load-balancers')) 'LoadBalancers')) {
        if ((Test-ProjectName $x.LoadBalancerName) -or $vpcs -ccontains $x.VpcId) { & $add 'Billable' 'Load balancer' $x.LoadBalancerArn $x.LoadBalancerName }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('elbv2', 'describe-target-groups')) 'TargetGroups')) {
        if ($x.PSObject.Properties['VpcId'] -and $vpcs -ccontains $x.VpcId) { & $add 'Free' 'Target group' $x.TargetGroupArn $x.TargetGroupName }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('eks', 'list-clusters')) 'clusters' | Where-Object { $_ -ceq $cluster })) { & $add 'Billable' 'EKS cluster' $x '' }

    $database = $script:Settings.DbInstance
    foreach ($x in @(Get-Items (Invoke-Aws2 @('rds', 'describe-db-instances')) 'DBInstances' | Where-Object { $_.DBInstanceIdentifier -ceq $database })) {
        & $add 'Billable' 'RDS instance' $x.DBInstanceIdentifier $x.DBInstanceStatus
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('rds', 'describe-db-snapshots')) 'DBSnapshots' | Where-Object { $_.DBInstanceIdentifier -ceq $database })) {
        & $add 'Billable' 'RDS snapshot' $x.DBSnapshotIdentifier $x.SnapshotType
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('rds', 'describe-db-instance-automated-backups')) 'DBInstanceAutomatedBackups' | Where-Object { $_.DBInstanceIdentifier -ceq $database })) {
        & $add 'Billable' 'RDS automated backup' $x.DbiResourceId $x.Status
    }

    foreach ($x in @(Get-Items (Invoke-AwsJson @('s3api', 'list-buckets')) 'Buckets')) {
        if ((Test-ProjectName $x.Name) -or $x.Name -ceq $script:StateBucket) { & $add 'Billable' 'S3 bucket' $x.Name '' }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ecr', 'describe-repositories')) 'repositories' | Where-Object { Test-ProjectName $_.repositoryName })) { & $add 'Billable' 'ECR repository' $x.repositoryName '' }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('apigatewayv2', 'get-apis')) 'Items' | Where-Object { Test-ProjectName $_.Name })) { & $add 'Billable' 'API Gateway' $x.ApiId $x.Name }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('apigatewayv2', 'get-vpc-links')) 'Items' | Where-Object { Test-ProjectName $_.Name })) { & $add 'Free' 'API VPC link' $x.VpcLinkId $x.Name }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('lambda', 'list-functions')) 'Functions' | Where-Object { Test-ProjectName $_.FunctionName })) { & $add 'Billable' 'Lambda function' $x.FunctionName '' }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('sqs', 'list-queues', '--queue-name-prefix', $script:NamePrefix)) 'QueueUrls')) { & $add 'Billable' 'SQS queue' $x '' }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('logs', 'describe-log-groups')) 'logGroups')) {
        if (Test-ProjectLogGroup $x.logGroupName) { & $add 'Billable' 'Log group' $x.logGroupName '' }
        elseif ($x.logGroupName -ceq $script:MonitoringLogGroup) {
            $blocker = Get-MonitoringLogBlocker
            if ($blocker) { & $add 'Review' 'Log group' $x.logGroupName $blocker }
            else { & $add 'Billable' 'Log group' $x.logGroupName 'all log streams are from the database of this project' }
        }
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('cloudwatch', 'describe-alarms')) 'MetricAlarms' | Where-Object { Test-ProjectName $_.AlarmName })) { & $add 'Billable' 'CloudWatch alarm' $x.AlarmName '' }
    # Not used by this project. A restricted account may refuse these calls, which is reported and not hidden.
    try { foreach ($x in @(Get-Items (Invoke-Aws2 @('codebuild', 'list-projects')) 'projects' | Where-Object { Test-ProjectName $_ })) { & $add 'Free' 'CodeBuild project' $x '' } }
    catch { & $add 'Review' 'CodeBuild' 'not checked' $_.Exception.Message }
    try { foreach ($x in @(Get-Items (Invoke-AwsJson @('cloudfront', 'list-distributions')) 'DistributionList' | ForEach-Object { Get-Items $_ 'Items' })) { & $add 'Review' 'CloudFront distribution' $x.Id 'not managed by this project' } }
    catch { & $add 'Review' 'CloudFront' 'not checked' $_.Exception.Message }

    foreach ($x in @(Get-Items (Invoke-Aws2 @('secretsmanager', 'list-secrets', '--include-planned-deletion')) 'SecretList')) {
        $ours = @(Get-Items $x 'Tags' | Where-Object { $_.Key -ceq 'aws:rds:primaryDBInstanceArn' -and $_.Value.EndsWith(":db:$database", [StringComparison]::Ordinal) }).Count -gt 0
        if ($ours -or (Test-ProjectTags $x)) { & $add $(if ($x.PSObject.Properties['DeletedDate']) { 'Pending' } else { 'Billable' }) 'Secret' $x.Name '' }
    }
    foreach ($key in @(Get-Items (Invoke-Aws2 @('kms', 'list-keys')) 'Keys')) {
        $meta = (Invoke-Aws2 @('kms', 'describe-key', '--key-id', $key.KeyId)).KeyMetadata
        if ($meta.KeyManager -cne 'CUSTOMER') { continue }
        $tags = @(Get-Items (Invoke-Aws2 @('kms', 'list-resource-tags', '--key-id', $key.KeyId)) 'Tags')
        if (@($tags | Where-Object { $_.TagKey -ceq 'Project' -and $_.TagValue -ceq $script:ProjectTag }).Count -eq 0) { continue }
        if ($meta.KeyState -ceq 'PendingDeletion') { & $add 'Pending' 'KMS key' $key.KeyId "deleted on $($meta.DeletionDate)" }
        else { & $add 'Billable' 'KMS key' $key.KeyId $meta.KeyState }
    }

    foreach ($name in @(Get-ProjectParameters)) { & $add 'Free' 'SSM parameter' $name '' }
    foreach ($x in @(Get-Items (Invoke-AwsJson @('iam', 'list-roles')) 'Roles' | Where-Object { Test-ProjectName $_.RoleName })) { & $add 'Free' 'IAM role' $x.RoleName '' }
    foreach ($x in @(Get-Items (Invoke-AwsJson @('iam', 'list-policies', '--scope', 'Local')) 'Policies' | Where-Object { Test-ProjectName $_.PolicyName })) { & $add 'Free' 'IAM policy' $x.PolicyName '' }

    # Tagged resources of services that are not listed above. This API also shows recently deleted resources.
    $known = 'ec2', 'elasticloadbalancing', 'eks', 'rds', 's3', 'ecr', 'apigateway', 'lambda', 'sqs', 'logs', 'cloudwatch', 'codebuild', 'secretsmanager', 'kms', 'iam'
    foreach ($x in @(Get-Items (Invoke-Aws2 @('resourcegroupstaggingapi', 'get-resources', '--tag-filters', "Key=Project,Values=$script:ProjectTag")) 'ResourceTagMappingList')) {
        if ($known -cnotcontains $x.ResourceARN.Split(':')[2]) { & $add 'Review' 'Other tagged resource' $x.ResourceARN '' }
    }
}

function Show-Inventory {
    param([object[]]$Items)

    foreach ($part in @(@('Billable', 'Project resources that can cost money'), @('Free', 'Project resources without cost'),
            @('Pending', 'Waiting for deletion by AWS (no charge)'), @('Review', 'Owner unclear: not touched, please check'))) {
        $found = @($Items | Where-Object { $_.Class -ceq $part[0] })
        Write-Host "$($part[1]): $($found.Count)"
        foreach ($x in $found) { Write-Host ("  {0,-24} {1}  {2}" -f $x.Type, $x.Id, $x.Detail) }
    }
}

function Invoke-Inventory {
    Show-Inventory -Items @(Get-ProjectInventory)
    Write-Host 'RESTONEX-INVENTORY-COMPLETE. Nothing was changed.'
}

# Proves the owner of everything that is deleted directly, before the confirmation. Each deletion checks again.
function Assert-InventoryOwners {
    param([object[]]$Items)

    $types = 'S3 bucket', 'ECR repository', 'RDS instance', 'EKS cluster', 'Load balancer', 'Log group', 'VPC', 'EC2 instance', 'EBS volume', 'EBS snapshot'
    $checked = @($Items | Where-Object { $_.Class -cin 'Billable', 'Free' -and $types -ccontains $_.Type })
    foreach ($x in $checked) { Assert-ProjectOwner -Type $x.Type -Id $x.Id }
    Write-Host "PASS: $($checked.Count) resource(s) carry the tags or exact names of this project"
}

# ---------------------------------------------------------------------------
# Terraform
# ---------------------------------------------------------------------------

# Private copy in which prevent_destroy is off. The repository keeps the protection.
function New-TeardownCopy {
    param([string]$WorkDirectory)

    $base = Join-Path $WorkDirectory 'terraform'
    Copy-TerraformSource -Destination $base
    foreach ($file in Get-ChildItem -LiteralPath $base -Recurse -File -Filter '*.tf') {
        $text = [IO.File]::ReadAllText($file.FullName)
        $open = [regex]::Replace($text, '(?m)^(\s*prevent_destroy\s*=\s*)true\b', '${1}false')
        if ($open -match '(?m)^\s*prevent_destroy\s*=(?!\s*false\b)') { throw "Unexpected prevent_destroy value in $($file.Name)." }
        if ($open -cne $text) { [IO.File]::WriteAllText($file.FullName, $open) }
    }
    return $base
}

function Initialize-TeardownRoot {
    param([string]$Root, [string]$Base)

    $arguments = @((Get-ChdirArgument -Root $Root -Base $Base), 'init', '-input=false', '-lockfile=readonly')
    foreach ($source in $Root, 'environments/prod') {
        $providers = Join-Path $script:RepoRoot ('terraform\' + $source.Replace('/', '\') + '\.terraform\providers')
        if (Test-Path -LiteralPath $providers) { $arguments += "-plugin-dir=$providers"; break }
    }
    Invoke-Native -Command 'terraform' -Arguments $arguments | Out-Null
}

function Assert-DestroyOnlyPlan {
    param([Parameter(Mandatory = $true)]$Plan, [string]$Root)

    if ($Plan.PSObject.Properties['errored'] -and $Plan.errored) { throw "$Root plan has errors." }
    $other = @(Get-PlanChanges -Plan $Plan | Where-Object { $_ -cnotmatch '^delete ' })
    if ($other.Count -gt 0) { throw "$Root plan must only delete; it contains: $($other -join '; ')" }
    foreach ($item in @(Get-Items $Plan 'resource_changes')) {
        foreach ($before in @(Get-Items $item.change 'before')) {
            foreach ($tags in @(Get-Items $before 'tags_all')) {
                $owner = @(Get-Items $tags 'Project')
                if ($owner.Count -gt 0 -and $owner[0] -cne $script:ProjectTag) { throw "$Root plan deletes $($item.address), which belongs to another project ($($owner[0]))." }
            }
        }
    }
}

# The plan does not refresh: resources that were already deleted must not stop it, and prod looks up a load
# balancer that no longer exists. The provider accepts missing resources while deleting.
# Every prod plan needs the administrator addresses, which are not stored in a file. The live cluster has the
# current list; after the cluster is gone the own address is discovered. Only /32 addresses are accepted.
function Get-TeardownAdminCidrs {
    if (@(Get-Items (Invoke-Aws2 @('eks', 'list-clusters')) 'clusters') -ccontains $script:Settings.Cluster) { return @((Get-LiveEndpointConfig).publicAccessCidrs) }
    return @(Get-DesiredAdminCidrs)
}

function New-DestroyPlan {
    param([string]$Root, [string]$Base, [string]$WorkDirectory)

    $options = @('-destroy', '-refresh=false')
    if ($Root -ceq 'environments/prod') {
        $plan = New-ProdPlan -WorkDirectory $WorkDirectory -AdminCidrs @(Get-TeardownAdminCidrs) -ExtraArguments $options -Base $Base -Quiet
    }
    else { $plan = New-SavedPlan -Root $Root -WorkDirectory $WorkDirectory -ExtraArguments $options -Base $Base -Quiet }
    Assert-DestroyOnlyPlan -Plan $plan.Content -Root $Root
    return $plan
}

function Get-RootResources {
    param([string]$Root, [string]$Base)

    if (@(Get-StateKeys | Where-Object { $_ -ceq "$Root/terraform.tfstate" }).Count -eq 0) { return @() }
    Initialize-TeardownRoot -Root $Root -Base $Base
    return @(Get-StateAddresses -Arguments @((Get-ChdirArgument -Root $Root -Base $Base), 'state', 'list'))
}

# At most three attempts: AWS releases network interfaces and delivers log files with a delay.
function Remove-TerraformRoot {
    param([string]$Root, [string]$Base, [string]$WorkDirectory, [scriptblock]$Prepare)

    for ($try = 1; $try -le 3; $try++) {
        $left = @(Get-RootResources -Root $Root -Base $Base)
        if ($left.Count -eq 0) { Write-Host "PASS: $Root is empty"; return }
        Write-Host "Destroying $Root ($($left.Count) resources), attempt $try of 3"
        if ($Prepare) { & $Prepare }
        $plan = New-DestroyPlan -Root $Root -Base $Base -WorkDirectory $WorkDirectory
        try { Invoke-Native -Command 'terraform' -ShowOutput -Arguments @($plan.Chdir, 'apply', '-input=false', '-lock-timeout=60s', $plan.Path) }
        catch {
            if ($try -eq 3) { throw "$Root could not be destroyed completely. Read the Terraform error above, then run the same command again." }
            Write-Warning "$Root is not finished: $($_.Exception.Message) Trying again in 60 seconds."
            Start-Sleep -Seconds 60
        }
    }
    $left = @(Get-RootResources -Root $Root -Base $Base)
    if ($left.Count -gt 0) { throw "$Root still contains: $($left -join ', ')" }
    Write-Host "PASS: $Root is empty"
}

# ---------------------------------------------------------------------------
# Direct deletions. Each function returns when there is nothing left to do.
# ---------------------------------------------------------------------------

function Get-LiveDatabase {
    return @(Get-Items (Invoke-Aws2 @('rds', 'describe-db-instances')) 'DBInstances' | Where-Object { $_.DBInstanceIdentifier -ceq $script:Settings.DbInstance })
}

function Start-DatabaseDeletion {
    $live = @(Get-LiveDatabase)
    if ($live.Count -eq 0 -or $live[0].DBInstanceStatus -ceq 'deleting') { return }
    Assert-ProjectOwner -Type 'RDS instance' -Id $script:Settings.DbInstance
    $id = @('--db-instance-identifier', $script:Settings.DbInstance)
    if ($live[0].DeletionProtection) {
        Invoke-Aws2 (@('rds', 'modify-db-instance') + $id + @('--no-deletion-protection', '--apply-immediately')) | Out-Null
        Invoke-Native -Command 'aws' -Arguments (@('rds', 'wait', 'db-instance-available', '--region', $script:Settings.Region) + $id)
    }
    Invoke-Aws2 (@('rds', 'delete-db-instance') + $id + @('--skip-final-snapshot', '--delete-automated-backups')) | Out-Null
    Write-Host 'Database deletion started'
}

function Complete-DatabaseDeletion {
    if (@(Get-LiveDatabase).Count -gt 0) {
        Write-Host 'Waiting for the database deletion (up to 30 minutes)'
        Invoke-Native -Command 'aws' -Arguments @('rds', 'wait', 'db-instance-deleted', '--region', $script:Settings.Region, '--db-instance-identifier', $script:Settings.DbInstance)
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('rds', 'describe-db-snapshots', '--snapshot-type', 'manual')) 'DBSnapshots' | Where-Object { $_.DBInstanceIdentifier -ceq $script:Settings.DbInstance })) {
        # Snapshots do not inherit tags, but they name their database. Only a foreign tag excludes them.
        if (@(Get-ProjectTagValues $x | Where-Object { $_ -cne $script:ProjectTag }).Count -gt 0) { throw "RDS snapshot $($x.DBSnapshotIdentifier) belongs to another project." }
        Invoke-Aws2 @('rds', 'delete-db-snapshot', '--db-snapshot-identifier', $x.DBSnapshotIdentifier) | Out-Null
    }
    Write-Host 'PASS: database and its snapshots deleted'
}

# Without nodes no controller runs in the cluster that could create the load balancer again.
function Remove-ClusterNodes {
    $cluster = $script:Settings.Cluster
    if (@(Get-Items (Invoke-Aws2 @('eks', 'list-clusters')) 'clusters') -cnotcontains $cluster) { return }
    Assert-ProjectOwner -Type 'EKS cluster' -Id $cluster
    foreach ($group in @(Get-Items (Invoke-Aws2 @('eks', 'list-nodegroups', '--cluster-name', $cluster)) 'nodegroups')) {
        $id = @('--cluster-name', $cluster, '--nodegroup-name', $group)
        if ((Invoke-Aws2 (@('eks', 'describe-nodegroup') + $id)).nodegroup.status -cne 'DELETING') { Invoke-Aws2 (@('eks', 'delete-nodegroup') + $id) | Out-Null }
        Write-Host "Waiting for the deletion of node group $group"
        Invoke-Native -Command 'aws' -Arguments (@('eks', 'wait', 'nodegroup-deleted', '--region', $script:Settings.Region) + $id)
    }
    Write-Host 'PASS: cluster nodes deleted'
}

# Load balancers that Terraform manages are left to Terraform, which also knows their listeners.
function Test-TerraformManaged {
    param([string]$Type, [string]$Id)

    return (@((Get-LiveTags -Type $Type -Id $Id).Tags | Where-Object { $_.Key -ceq 'ManagedBy' -and $_.Value -ceq 'Terraform' }).Count -gt 0)
}

function Remove-LoadBalancers {
    $vpcs = @(Get-ProjectVpcIds)
    $arns = @(Get-Items (Invoke-Aws2 @('elbv2', 'describe-load-balancers')) 'LoadBalancers' | Where-Object { $vpcs -ccontains $_.VpcId } | ForEach-Object { $_.LoadBalancerArn } | Where-Object { -not (Test-TerraformManaged -Type 'Load balancer' -Id $_) })
    foreach ($arn in $arns) { Assert-ProjectOwner -Type 'Load balancer' -Id $arn; Invoke-Aws2 @('elbv2', 'delete-load-balancer', '--load-balancer-arn', $arn) | Out-Null }
    if ($arns.Count -gt 0) { Invoke-Native -Command 'aws' -Arguments (@('elbv2', 'wait', 'load-balancers-deleted', '--region', $script:Settings.Region, '--load-balancer-arns') + $arns) }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('elbv2', 'describe-target-groups')) 'TargetGroups' | Where-Object { $_.PSObject.Properties['VpcId'] -and $vpcs -ccontains $_.VpcId })) {
        if (Test-TerraformManaged -Type 'Target group' -Id $x.TargetGroupArn) { continue }
        Assert-ProjectOwner -Type 'Target group' -Id $x.TargetGroupArn
        Invoke-Aws2 @('elbv2', 'delete-target-group', '--target-group-arn', $x.TargetGroupArn) | Out-Null
    }
    Write-Host 'PASS: load balancers of the cluster controller deleted'
}

function Unlock-VaultInstance {
    foreach ($reservation in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-instances', '--filters', "Name=tag:Name,Values=$($script:Settings.VaultNameTag)", 'Name=instance-state-name,Values=pending,running,stopping,stopped')) 'Reservations')) {
        foreach ($i in @($reservation.Instances)) { Assert-ProjectOwner -Type 'EC2 instance' -Id $i.InstanceId; Invoke-Aws2 @('ec2', 'modify-instance-attribute', '--instance-id', $i.InstanceId, '--no-disable-api-termination') | Out-Null }
    }
}

# Unused interfaces that the cluster network plugin or Lambda left in the project network.
function Remove-UnusedInterfaces {
    foreach ($vpc in @(Get-ProjectVpcIds)) {
        Assert-ProjectOwner -Type 'VPC' -Id $vpc
        foreach ($x in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-network-interfaces', '--filters', "Name=vpc-id,Values=$vpc", 'Name=status,Values=available')) 'NetworkInterfaces')) {
            Invoke-Aws2 @('ec2', 'delete-network-interface', '--network-interface-id', $x.NetworkInterfaceId) | Out-Null
        }
    }
}

function Clear-Bucket {
    param([string]$Name, [string]$WorkDirectory)

    Assert-ProjectOwner -Type 'S3 bucket' -Id $Name
    $file = Join-Path $WorkDirectory 'delete-objects.json'
    $total = 0
    while ($true) {
        $page = Invoke-Aws2 @('s3api', 'list-object-versions', '--bucket', $Name, '--max-keys', '1000', '--no-paginate')
        $objects = @(@(Get-Items $page 'Versions') + @(Get-Items $page 'DeleteMarkers') | ForEach-Object { @{ Key = $_.Key; VersionId = $_.VersionId } })
        if ($objects.Count -eq 0) { break }
        # The request limit is 1000 objects.
        $batch = @($objects | Select-Object -First 1000)
        [IO.File]::WriteAllText($file, (@{ Objects = $batch; Quiet = $true } | ConvertTo-Json -Depth 4 -Compress))
        $result = Invoke-Aws2 @('s3api', 'delete-objects', '--bucket', $Name, '--delete', ('file://' + $file.Replace('\', '/')))
        $errors = @(Get-Items $result 'Errors')
        if ($errors.Count -gt 0) { throw "$($errors.Count) object(s) in $Name could not be deleted: $($errors[0].Code)" }
        $total += $batch.Count
    }
    Write-Host "  ${Name}: $total object version(s) deleted"
}

function Get-ProjectBuckets {
    return @(Get-Items (Invoke-AwsJson @('s3api', 'list-buckets')) 'Buckets' | Where-Object { Test-ProjectName $_.Name } | ForEach-Object { $_.Name })
}

function Clear-PersistentStorage {
    param([string]$WorkDirectory)

    foreach ($name in @(Get-ProjectBuckets)) { Clear-Bucket -Name $name -WorkDirectory $WorkDirectory }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ecr', 'describe-repositories')) 'repositories' | Where-Object { Test-ProjectName $_.repositoryName })) {
        Assert-ProjectOwner -Type 'ECR repository' -Id $x.repositoryName
        Invoke-Aws2 @('ecr', 'delete-repository', '--repository-name', $x.repositoryName, '--force') | Out-Null
    }
}

# Runs after the database is gone, because a running database would create the group again.
function Remove-MonitoringLogs {
    $group = $script:MonitoringLogGroup
    if (@(Get-Items (Invoke-Aws2 @('logs', 'describe-log-groups', '--log-group-name-prefix', $group)) 'logGroups' | Where-Object { $_.logGroupName -ceq $group }).Count -eq 0) { return }
    if (@(Get-LiveDatabase).Count -gt 0) { throw "Log group $group is still used by the database of this project." }
    $blocker = Get-MonitoringLogBlocker
    if ($blocker) { Write-Warning "Log group $group was kept: $blocker."; return }
    Invoke-Aws2 @('logs', 'delete-log-group', '--log-group-name', $group) | Out-Null
    Write-Host "PASS: log group $group deleted"
}

# Resources that no Terraform state owns: unused disks, snapshots, late log groups and parameters.
function Remove-Leftovers {
    foreach ($v in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-volumes', '--filters', 'Name=status,Values=available')) 'Volumes' | Where-Object { Test-ProjectTags $_ })) {
        Assert-ProjectOwner -Type 'EBS volume' -Id $v.VolumeId
        Invoke-Aws2 @('ec2', 'delete-volume', '--volume-id', $v.VolumeId) | Out-Null
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('ec2', 'describe-snapshots', '--owner-ids', 'self')) 'Snapshots' | Where-Object { Test-ProjectTags $_ })) {
        Assert-ProjectOwner -Type 'EBS snapshot' -Id $x.SnapshotId
        Invoke-Aws2 @('ec2', 'delete-snapshot', '--snapshot-id', $x.SnapshotId) | Out-Null
    }
    foreach ($x in @(Get-Items (Invoke-Aws2 @('logs', 'describe-log-groups')) 'logGroups' | Where-Object { Test-ProjectLogGroup $_.logGroupName })) {
        Assert-ProjectOwner -Type 'Log group' -Id $x.logGroupName
        Invoke-Aws2 @('logs', 'delete-log-group', '--log-group-name', $x.logGroupName) | Out-Null
    }
    Remove-MonitoringLogs
    foreach ($name in @(Get-ProjectParameters)) { Invoke-Aws2 @('ssm', 'delete-parameter', '--name', $name) | Out-Null }
    Write-Host 'PASS: leftover volumes, snapshots, log groups and parameters deleted'
}

# ---------------------------------------------------------------------------
# Guards
# ---------------------------------------------------------------------------

function Test-StateBucket {
    return (@(Get-Items (Invoke-AwsJson @('s3api', 'list-buckets')) 'Buckets' | Where-Object { $_.Name -ceq $script:StateBucket }).Count -eq 1)
}

function Get-StateKeys {
    return @(Get-Items (Invoke-Aws2 @('s3api', 'list-objects-v2', '--bucket', $script:StateBucket)) 'Contents' | ForEach-Object { $_.Key })
}

function Assert-OnlyProjectStates {
    $allowed = @($script:Settings.TerraformRoots | ForEach-Object { "$_/terraform.tfstate"; "$_/terraform.tfstate.tflock" })
    $page = Invoke-Aws2 @('s3api', 'list-object-versions', '--bucket', $script:StateBucket)
    $keys = @(@(Get-Items $page 'Versions') + @(Get-Items $page 'DeleteMarkers') | ForEach-Object { $_.Key } | Sort-Object -Unique)
    $foreign = @($keys | Where-Object { $allowed -cnotcontains $_ })
    if ($foreign.Count -gt 0) { throw "The state bucket holds files that are not from this project: $($foreign -join ', ')" }
}

# One GitHub identity provider exists per account; another project could depend on it.
function Assert-UnsharedGitHubIdentity {
    $other = @(Get-Items (Invoke-AwsJson @('iam', 'list-roles')) 'Roles' | Where-Object {
            -not (Test-ProjectName $_.RoleName) -and ($_.AssumeRolePolicyDocument | ConvertTo-Json -Depth 20 -Compress) -match 'token\.actions\.githubusercontent\.com'
        } | ForEach-Object { $_.RoleName })
    if ($other.Count -gt 0) { throw "Other roles use the GitHub identity provider of this project: $($other -join ', ')" }
}

# Returns the manifest of a complete, restore-tested backup after checking the hash of every file.
function Assert-IntactBackup {
    param([string]$Folder)

    $file = Join-Path $Folder 'manifest.json'
    if (-not (Test-Path -LiteralPath $file)) { throw 'The backup is not complete and verified.' }
    $manifest = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    if ($manifest.status -cne 'COMPLETE' -or $manifest.restoreTest -cne 'PASS' -or @($manifest.files).Count -eq 0) { throw 'The backup is not complete and verified.' }
    foreach ($entry in $manifest.files) {
        $path = Join-Path $Folder $entry.path.Replace('/', '\')
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $entry.sha256) { throw "Damaged backup file: $($entry.path)" }
    }
    return $manifest
}

# The newest complete offline backup of the last 24 hours, restored in a test and with intact files.
function Get-TeardownBackup {
    $oldest = (Get-Date).AddHours(-24).ToString('yyyyMMddHHmmss')
    if (Test-Path -LiteralPath $BackupRoot) {
        foreach ($folder in @(Get-ChildItem -LiteralPath $BackupRoot -Directory | Where-Object { $_.Name -match '^\d{14}$' -and $_.Name -ge $oldest } | Sort-Object Name -Descending)) {
            $file = Join-Path $folder.FullName 'manifest.json'
            if (-not (Test-Path -LiteralPath $file)) { continue }
            $manifest = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
            if ($manifest.status -cne 'COMPLETE' -or $manifest.restoreTest -cne 'PASS' -or @($manifest.files).Count -eq 0) { continue }
            Assert-IntactBackup -Folder $folder.FullName | Out-Null
            return $folder.Name
        }
    }
    throw 'No verified offline backup from the last 24 hours. Run -Action Backup -OfflineOnly first, or add -DiscardData to lose the application data permanently.'
}

# Encrypted copy of every state and variable file, and a plain list of resource names.
function Save-TeardownRecord {
    param([object[]]$Inventory, [string]$WorkDirectory)

    Assert-BackupLocation -Path $BackupRoot
    $passphrase = Read-BackupPassphrase
    if (-not (Test-Path -LiteralPath $BackupRoot)) { New-PrivateDirectory -Path $BackupRoot | Out-Null }
    $destination = New-PrivateDirectory -Path (Join-Path $BackupRoot ((Get-Date -Format 'yyyyMMddHHmmss') + '-teardown'))
    [IO.File]::WriteAllText((Join-Path $destination 'inventory-before.json'), (ConvertTo-Json -InputObject @($Inventory) -Depth 4))
    Write-BackupManifest -Directory $destination -Status 'INCOMPLETE' -Type 'teardown'
    $keys = @(Get-StateKeys)
    Invoke-BackupWorker -WorkDirectory $WorkDirectory -Environment @{
        RX_MODE         = 'states'
        RX_PASSPHRASE   = $passphrase
        RX_WORK         = $WorkDirectory.Replace('\', '/')
        RX_DEST         = $destination.Replace('\', '/')
        RX_REPO         = $script:RepoRoot.Replace('\', '/')
        RX_REGION       = $script:Settings.Region
        RX_STATE_BUCKET = $script:StateBucket
        RX_TF_ROOTS     = (@($script:Settings.TerraformRoots | Where-Object { $keys -ccontains "$_/terraform.tfstate" }) -join ' ')
    }
    Write-BackupManifest -Directory $destination -Status 'COMPLETE' -Type 'teardown'
    return $destination
}

# ---------------------------------------------------------------------------
# Down
# ---------------------------------------------------------------------------

function Remove-StateBucket {
    param([string]$WorkDirectory)

    # AWS lists keep showing deleted resources for a short time.
    for ($try = 1; $try -le 6; $try++) {
        $left = @(Get-ProjectInventory | Where-Object { $_.Class -ceq 'Billable' -and $_.Id -cne $script:StateBucket })
        if ($left.Count -eq 0) { break }
        if ($try -lt 6) { Start-Sleep -Seconds 30 }
    }
    if ($left.Count -gt 0) {
        Show-Inventory -Items $left
        throw 'Project resources remain, so the Terraform states were kept. Run the same command again.'
    }
    Assert-OnlyProjectStates
    Clear-Bucket -Name $script:StateBucket -WorkDirectory $WorkDirectory
    Invoke-Native -Command 'aws' -Arguments @('s3api', 'delete-bucket', '--region', $script:Settings.Region, '--bucket', $script:StateBucket)
    Write-Host 'PASS: Terraform state bucket deleted'
}

# The states are deleted last, so after a complete teardown only the monitoring log group can be left. Its owner is
# proven by its own content; everything else still needs the states.
function Complete-StatelessTeardown {
    param([object[]]$Inventory, [string]$Account, [switch]$PlanOnly)

    $left = @($Inventory | Where-Object { $_.Class -ceq 'Billable' })
    if (@($left | Where-Object { $_.Type -cne 'Log group' -or $_.Id -cne $script:MonitoringLogGroup }).Count -gt 0) {
        throw 'Project resources exist, but the Terraform states are gone. Nothing was changed; these resources need a manual decision.'
    }
    if ($left.Count -gt 0) {
        if ($PlanOnly) { Write-Host "RESTONEX-DOWN-PLAN-PASS: only log group $script:MonitoringLogGroup would be deleted. Nothing was changed."; return }
        Write-Host "Only log group $script:MonitoringLogGroup is deleted now."
        if (-not (Confirm-Typed -Phrase "DELETE-$($script:MonitoringLogGroup.ToUpperInvariant())-$Account")) { Write-Host 'Cancelled. Nothing was changed.'; return }
        Remove-MonitoringLogs
        $after = @(Get-ProjectInventory)
        Show-Inventory -Items $after
        if (@($after | Where-Object { $_.Class -ceq 'Billable' }).Count -gt 0) { throw 'Project resources that can cost money remain. See the list above.' }
    }
    Write-Host 'RESTONEX-DOWN-PASS: nothing is left to delete.'
}

function Invoke-Down {
    param([switch]$PlanOnly, [switch]$DiscardData)

    Assert-CleanTerraformEnvironment
    $account = (Invoke-AwsJson @('sts', 'get-caller-identity')).Account
    if ($account -notmatch '^\d{12}$') { throw 'The AWS account could not be identified.' }
    $hasStates = Test-StateBucket
    if ($hasStates) {
        Assert-StateProtection
        Assert-OnlyProjectStates
    }
    Assert-UnsharedGitHubIdentity

    Write-Host "AWS account $account, region $($script:Settings.Region)"
    $inventory = @(Get-ProjectInventory)
    Show-Inventory -Items $inventory
    if (-not $hasStates) { Complete-StatelessTeardown -Inventory $inventory -Account $account -PlanOnly:$PlanOnly; return }
    Assert-InventoryOwners -Items $inventory

    $work = New-WorkDirectory
    try {
        $base = New-TeardownCopy -WorkDirectory $work
        foreach ($root in $script:DestroyRoots) {
            if (@(Get-RootResources -Root $root -Base $base).Count -eq 0) { Write-Host "PASS: $root is already empty"; continue }
            $plan = New-DestroyPlan -Root $root -Base $base -WorkDirectory $work
            Write-Host "PASS: $root plan deletes $(@(Get-PlanChanges -Plan $plan.Content | Where-Object { $_ -cnotmatch '^delete output\.' }).Count) resource(s) and changes nothing else"
        }
        if ($PlanOnly) { Write-Host 'RESTONEX-DOWN-PLAN-PASS. Nothing was changed.'; return }

        $databaseExists = @(Get-LiveDatabase).Count -gt 0
        if ($DiscardData) {
            Write-Warning 'The database, images, Vault data and container images are deleted permanently without a new backup.'
            if ($databaseExists -and -not (Confirm-Typed -Phrase 'DISCARD-ALL-DATA')) { Write-Host 'Cancelled. Nothing was changed.'; return }
        }
        elseif ($databaseExists) { Write-Host "PASS: verified offline backup $(Get-TeardownBackup)" }

        Write-Host 'Do not push to GitHub until this is finished. The website goes offline now and its address is lost.'
        if (-not (Confirm-Typed -Phrase "DESTROY-RESTONEX-$account")) { Write-Host 'Cancelled. Nothing was changed.'; return }
        $record = Save-TeardownRecord -Inventory $inventory -WorkDirectory $work
        Write-Host "PASS: encrypted recovery record $record"
        # From here on an unfinished rebuild can no longer be continued.
        if (Test-Path -LiteralPath $script:Settings.RebuildRecord) { Remove-Item -LiteralPath $script:Settings.RebuildRecord -Confirm:$false }

        Start-DatabaseDeletion
        Remove-ClusterNodes
        Remove-LoadBalancers
        Remove-TerraformRoot -Root 'environments/vault' -Base $base -WorkDirectory $work -Prepare {
            Unlock-VaultInstance
            foreach ($name in @(Get-ProjectBuckets | Where-Object { $_ -cmatch '-ansible-transfer-' })) { Clear-Bucket -Name $name -WorkDirectory $work }
        }
        Complete-DatabaseDeletion
        Remove-TerraformRoot -Root 'environments/prod' -Base $base -WorkDirectory $work -Prepare { Remove-LoadBalancers; Remove-UnusedInterfaces }
        Remove-TerraformRoot -Root 'environments/persistent' -Base $base -WorkDirectory $work -Prepare { Clear-PersistentStorage -WorkDirectory $work }
        Remove-Leftovers
        # prod-addons only contains a release inside the deleted cluster; its state goes with the bucket.
        Remove-StateBucket -WorkDirectory $work
    }
    finally {
        Remove-WorkDirectory -Path $work
    }

    $after = @(Get-ProjectInventory)
    [IO.File]::WriteAllText((Join-Path $record 'inventory-after.json'), (ConvertTo-Json -InputObject @($after) -Depth 4))
    Show-Inventory -Items $after
    if (@($after | Where-Object { $_.Class -ceq 'Billable' }).Count -gt 0) { throw 'Project resources that can cost money remain. See the list above.' }
    Write-Host 'RESTONEX-DOWN-PASS: no project resource that costs money is left.'
}
