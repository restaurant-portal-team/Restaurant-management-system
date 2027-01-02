# Application images for -Action Up. Loaded by scripts/restonex.ps1. Run by the human owner only.
#
# The approved source is the newest commit of the main branch on GitHub. Uncommitted or unpushed files are never built.
# Images are built, tested and scanned on this computer before anything is created or changed in AWS.

function Invoke-SourceQuery {
    param([string[]]$Arguments)
    return (Invoke-Native -Command 'git' -Arguments (@('-C', $script:RepoRoot) + $Arguments))
}

# Only reads the repository.
function Get-ApprovedSource {
    $line = @(Invoke-SourceQuery @('ls-remote', '--exit-code', 'origin', 'refs/heads/main'))
    if ($line.Count -ne 1 -or $line[0] -cnotmatch '^(?<commit>[a-f0-9]{40})\s+refs/heads/main$') { throw 'The newest approved commit could not be read from GitHub.' }
    $commit = $Matches.commit
    try { $details = @(Invoke-SourceQuery @('log', '-1', '--format=%cI %s', $commit)) }
    catch { throw "The approved commit $commit is not on this computer. Run: git fetch origin main" }
    return [pscustomobject]@{
        Commit  = $commit
        Details = $details[0]
        # Shown before the confirmation, so that a forgotten commit is noticed.
        Ignored = @(Invoke-SourceQuery @('diff', '--name-only', $commit, '--', 'backend', 'frontend'))
    }
}

function Get-ReleaseTag {
    param([string]$Component, [string]$Name)
    if ($Component -ceq 'migration') { return @('restaurant-prod-backend', "migration-$Name") }
    return @("restaurant-prod-$Component", "app-$Name")
}

# Digests of a release in the registry of this account. Throws when one image is missing.
function Get-RegistryImages {
    param([string]$Name, [string]$Account)

    $images = @{}
    foreach ($component in 'backend', 'frontend', 'migration') {
        $repository, $tag = Get-ReleaseTag -Component $component -Name $Name
        $detail = Invoke-Aws2 @('ecr', 'describe-images', '--repository-name', $repository, '--image-ids', "imageTag=$tag")
        $digest = @($detail.imageDetails)[0].imageDigest
        if ($digest -cnotmatch '^sha256:[a-f0-9]{64}$') { throw "The registry has no valid digest for $component." }
        $images[$component] = "$Account.dkr.ecr.$($script:Settings.Region).amazonaws.com/$repository@$digest"
    }
    return $images
}

# How much of an earlier run can be used again: 'pushed', 'built' or 'none'. Only for the same commit and the same images.
function Get-ReleaseProgress {
    param($Release, [string]$Commit, [string]$Account)

    if (-not $Release -or $Release.Commit -cne $Commit) { return 'none' }
    if ($Release.Pushed) {
        try {
            $live = Get-RegistryImages -Name $Release.Name -Account $Account
            if (@('backend', 'frontend', 'migration' | Where-Object { $live[$_] -cne $Release.Images.$_ }).Count -eq 0) { return 'pushed' }
        }
        catch { Write-Warning 'The images of the earlier run are not in the registry.' }
    }
    foreach ($component in 'backend', 'frontend', 'migration') {
        $id = @(Invoke-Native -Command 'docker' -Arguments @('image', 'ls', '--no-trunc', '--format', '{{.ID}}', '--filter', "reference=restaurant-ci:$component"))
        if ($id -cnotcontains $Release.Ids.$component) { return 'none' }
    }
    return 'built'
}

# Returns only when every check passed. With -ScanOnly the images of an earlier run are scanned again with current data.
function Build-Release {
    param($Source, $Release, [string]$Token, [string]$WorkDirectory, [switch]$ScanOnly)

    if (-not $ScanOnly) { $Release = [pscustomobject]@{ Commit = $Source.Commit; Name = "$($Source.Commit)-$(Get-Date -Format 'yyyyMMddHHmmss')-1"; Ids = $null; Pushed = $false; Images = $null } }
    $folder = New-PrivateDirectory -Path (Join-Path $WorkDirectory 'release')
    New-Item -ItemType Directory -Path "$folder\source" | Out-Null
    # autocrlf would change line endings compared with the build on GitHub.
    Invoke-SourceQuery @('-c', 'core.autocrlf=false', 'archive', '--format=tar', "--output=$folder\source.tar", $Source.Commit, 'backend', 'frontend', 'security/dast', '.github/scripts') | Out-Null
    Invoke-Native -Command (Join-Path $env:SystemRoot 'System32\tar.exe') -Arguments @('-xf', "$folder\source.tar", '-C', "$folder\source") | Out-Null

    Write-Host "Release $($Release.Name): $(if ($ScanOnly) { 'security scans of the images that were built before' } else { 'build, tests and security scans on this computer' })"
    Invoke-BackupWorker -Script 'build-release.sh' -WorkDirectory $folder -Environment @{
        RX_MODE = 'build'; RX_WORK = $folder.Replace('\', '/'); RX_COMMIT = $Release.Commit; RX_RELEASE = $Release.Name; RX_NPM_TOKEN = $Token
        RX_STEPS = $(if ($ScanOnly) { 'scan' } else { 'images scan backend frontend sast dast' })
    }
    $ids = @{}
    foreach ($line in [IO.File]::ReadAllLines("$folder\image-ids")) { if ($line -cmatch '^(backend|frontend|migration)=(sha256:[a-f0-9]{64})$') { $ids[$Matches[1]] = $Matches[2] } }
    if ($ids.Count -ne 3) { throw 'The tested images could not be identified.' }
    if ($ScanOnly) { foreach ($name in $ids.Keys) { if ($ids[$name] -cne $Release.Ids.$name) { throw "The $name image changed since it was tested." } } }
    $Release.Ids = [pscustomobject]$ids
    Remove-Item -LiteralPath $folder -Recurse -Force -Confirm:$false
    Write-Host 'PASS: release built, tested and scanned'
    return $Release
}

# Pushes exactly the tested images and returns their addresses by digest.
function Publish-Release {
    param($Release, [string]$Account, [string]$WorkDirectory)

    Invoke-BackupWorker -Script 'build-release.sh' -WorkDirectory $WorkDirectory -Environment @{
        RX_MODE = 'push'; RX_WORK = $WorkDirectory.Replace('\', '/'); RX_RELEASE = $Release.Name; RX_REGION = $script:Settings.Region
        RX_REGISTRY = "$Account.dkr.ecr.$($script:Settings.Region).amazonaws.com"
        RX_IMAGE_IDS = (@('backend', 'frontend', 'migration' | ForEach-Object { "$_=$($Release.Ids.$_)" }) -join ' ')
    }
    $images = Get-RegistryImages -Name $Release.Name -Account $Account
    foreach ($line in [IO.File]::ReadAllLines((Join-Path $WorkDirectory 'pushed-digests'))) {
        $component, $digest = $line.Split('=')
        if (-not $images[$component].EndsWith("@$digest")) { throw "The registry has another digest than the pushed $component image." }
    }
    Write-Host 'PASS: tested images are in the registry'
    return $images
}

# A rollout can finish while an old pod is still closing its connections.
function Confirm-RunningImages {
    param($Images)

    for ($try = 1; $try -le 12; $try++) {
        try { Write-Host "PASS: every running pod uses the expected image digest ($(@(Assert-RunningImages -Images $Images) -join ', '))"; return }
        catch { if ($try -eq 12) { throw } }
        Start-Sleep -Seconds 10
    }
}

# The last lines of Up, also after a failure. The address was read from AWS in this run.
function Show-Deployment {
    param([string]$Website, [string]$State, [string]$Release, $Images, [string]$Color = 'Green')

    $line = '=' * 78
    Write-Host ''
    Write-Host $line -ForegroundColor $Color
    if ($Images) {
        Write-Host "  Release:   $Release"
        foreach ($component in 'frontend', 'backend', 'migration') { Write-Host "  $("${component}:".PadRight(10)) $($Images[$component])" }
    }
    Write-Host "  State:     $State" -ForegroundColor $Color
    Write-Host "  WEBSITE:   $Website" -ForegroundColor $Color
    Write-Host $line -ForegroundColor $Color
}
