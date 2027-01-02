# Helpers for the Terraform states and sources. Loaded by scripts/restonex.ps1.

$script:PersistentRoot = 'environments/persistent'
$script:StateBucket = 'restaurant-web-tf-state'

function Get-StateAddresses {
    param([string[]]$Arguments)

    return @(Invoke-Native -Command 'terraform' -Arguments $Arguments | Where-Object { $_ -and $_ -notmatch '(^|\.)data\.' } | Sort-Object)
}

function Copy-TerraformSource {
    param([string]$Destination)

    $source = Join-Path $script:RepoRoot 'terraform'
    foreach ($part in 'modules', 'environments\prod', 'environments\vault', 'environments\persistent') {
        foreach ($file in Get-ChildItem -LiteralPath (Join-Path $source $part) -Recurse -File -Force) {
            if ($file.FullName -match '\\\.terraform\\' -or $file.Name -match '\.tfstate|\.tfplan$|\.plan$|^\.env') { continue }
            $target = Join-Path $Destination $file.FullName.Substring($source.Length + 1)
            [IO.Directory]::CreateDirectory((Split-Path -Parent $target)) | Out-Null
            Copy-Item -LiteralPath $file.FullName -Destination $target
        }
    }
}

function Assert-CleanTerraformEnvironment {
    # These variables can redirect module metadata or add arguments that turn off safety checks.
    $overrides = @(Get-ChildItem Env: | Where-Object { $_.Name -match '^TF_(DATA_DIR|WORKSPACE|CLI_ARGS.*)$' } | ForEach-Object { $_.Name })
    if ($overrides.Count -gt 0) { throw "Remove these environment variables first: $($overrides -join ', ')" }
}

function Assert-StateProtection {
    $s = $script:Settings
    $versioning = Invoke-AwsJson @('s3api', 'get-bucket-versioning', '--region', $s.Region, '--bucket', $script:StateBucket)
    if (-not $versioning -or -not $versioning.PSObject.Properties['Status'] -or $versioning.Status -cne 'Enabled') { throw 'State bucket versioning is not enabled.' }

    foreach ($root in $script:PersistentRoot, 'environments/prod', 'environments/vault') {
        $backend = [IO.File]::ReadAllText((Join-Path $script:RepoRoot ('terraform\' + $root.Replace('/', '\') + '\backend.tf')))
        if ($backend -notmatch '(?m)^\s*use_lockfile\s*=\s*true\s*$') { throw "State locking is not enabled for $root." }
        $found = Invoke-AwsJson @('s3api', 'list-objects-v2', '--region', $s.Region, '--bucket', $script:StateBucket, '--prefix', "$root/terraform.tfstate.tflock")
        if ($found -and $found.PSObject.Properties['Contents'] -and @($found.Contents).Count -gt 0) {
            throw "$root is locked by another Terraform operation. Find out who holds the lock; do not force it."
        }
    }
    Write-Host 'PASS: state versioning and locking are on; no active lock'
}
