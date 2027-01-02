# Offline tests (Pester 3.4). No AWS, Terraform, Kubernetes, Docker or database call is made.
# Run: Invoke-Pester .\scripts\tests\restonex.Tests.ps1
$scriptPath = Join-Path (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)) 'restonex.ps1'
. $scriptPath

function New-ClusterValues {
    param([string[]]$Cidrs, [bool]$Private = $true, [string]$Version = '1.37')
    return @{
        name = 'restaurant-prod-eks'; version = $Version
        vpc_config = @(@{ endpoint_private_access = $Private; endpoint_public_access = $true; public_access_cidrs = @($Cidrs) })
    }
}

function New-FakePlan {
    param($After, [string[]]$Actions = @('update'), [object[]]$Extra = @(), $Outputs = @{})
    $cluster = @{
        address = 'module.eks.aws_eks_cluster.main'
        change  = @{ actions = $Actions; before = (New-ClusterValues -Cidrs '8.8.4.4/32'); after = $After }
    }
    $plan = @{ errored = $false; complete = $true; resource_changes = @($cluster) + $Extra; output_changes = $Outputs }
    return ($plan | ConvertTo-Json -Depth 20 | ConvertFrom-Json)
}

Describe 'Public IPv4 validation' {
    It 'accepts public addresses' {
        foreach ($ip in '8.8.8.8', '1.1.1.1', '100.63.0.1', '172.32.0.1') { Test-PublicIPv4 $ip | Should Be $true }
    }
    It 'rejects private, shared, reserved and malformed addresses' {
        foreach ($ip in '', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.168.1.1', '203.0.113.5',
            '224.0.0.1', '0.0.0.0', '256.1.1.1', '08.8.8.8', '8.8.8', '::1', "8.8.8.8`n9.9.9.9", '<html>') {
            Test-PublicIPv4 $ip | Should Be $false
        }
    }
    It 'accepts only /32 networks' {
        Test-AdminCidr '8.8.8.8/32' | Should Be $true
        foreach ($cidr in '0.0.0.0/0', '0.0.0.0/32', '8.8.8.0/24', '8.8.8.8', '', '10.0.0.1/32') { Test-AdminCidr $cidr | Should Be $false }
    }
}

Describe 'Administrator address discovery' {
    It 'reads each source over verified HTTPS only' {
        Mock Invoke-Native { $script:seen = $Arguments -join ' '; $script:program = $Command; '8.8.8.8' }
        Get-IpFromSource 'https://example.test/' | Should Be '8.8.8.8'
        $script:program | Should Be (Join-Path $env:SystemRoot 'System32\curl.exe')
        $script:seen | Should Match '^--disable .*--fail .*--proto =https'
        $script:seen | Should Not Match 'insecure|(^| )-k|--location|(^| )-L'
    }
    It 'stops when a source cannot be reached' {
        Mock Invoke-Native { throw 'exit code 35' }
        { Get-CurrentPublicIp } | Should Throw 'lookup failed'
    }
    It 'uses an alternative only when the second source cannot be reached' {
        $script:asked = @()
        Mock Get-IpFromSource { $script:asked += $Uri; if ($Uri -match 'ipify') { throw 'exit code 35' }; '8.8.8.8' }
        Get-CurrentPublicIp 3>$null | Should Be '8.8.8.8'
        ($script:asked -join ' ') | Should Be 'https://checkip.amazonaws.com/ https://api.ipify.org/ https://ipv4.icanhazip.com/'
    }
    It 'rejects an alternative that disagrees or is not valid without asking another one' {
        foreach ($answer in '1.1.1.1', '10.0.0.1', '<html>', '') {
            $script:asked = @(); $script:answer = $answer
            Mock Get-IpFromSource { $script:asked += $Uri; if ($Uri -match 'ipify') { throw 'exit code 35' }; if ($Uri -match 'amazonaws') { '8.8.8.8' } else { $script:answer } }
            { Get-CurrentPublicIp 3>$null } | Should Throw
            $script:asked.Count | Should Be 3
        }
    }
    It 'never accepts one source alone' {
        Mock Get-IpFromSource { if ($Uri -match 'amazonaws') { '8.8.8.8' } else { throw 'exit code 35' } }
        { Get-CurrentPublicIp 3>$null } | Should Throw 'no second independent source'
        Mock Get-IpFromSource { if ($Uri -match 'amazonaws') { throw 'exit code 35' } else { '8.8.8.8' } }
        { Get-CurrentPublicIp 3>$null } | Should Throw
    }
    It 'rejects sources that disagree' {
        Mock Get-IpFromSource { if ($Uri -match 'amazonaws') { '8.8.8.8' } else { '1.1.1.1' } }
        { Get-CurrentPublicIp } | Should Throw 'disagree'
    }
    It 'rejects a non-public answer' {
        Mock Get-IpFromSource { '192.168.1.5' }
        { Get-CurrentPublicIp } | Should Throw 'non-public'
    }
    It 'keeps separately approved addresses' {
        Mock Get-IpFromSource { '8.8.8.8' }
        $script:Settings.AdminConfigPath = Join-Path $TestDrive 'config.json'
        '{ "approvedAdminCidrs": ["1.1.1.1/32"] }' | Set-Content $script:Settings.AdminConfigPath
        (@(Get-DesiredAdminCidrs) -join ',') | Should Be '1.1.1.1/32,8.8.8.8/32'
    }
    It 'RefreshAdminIp compares the cluster with the address from the fallback source' {
        $script:Settings.AdminConfigPath = Join-Path $TestDrive 'none.json'
        Mock Get-IpFromSource { if ($Uri -match 'ipify') { throw 'exit code 35' }; '8.8.8.8' }
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ endpointPrivateAccess = $true; publicAccessCidrs = @('8.8.8.8/32') } }
        (Invoke-RefreshAdminIp 3>$null 6>&1 | Out-String) | Should Match 'already current'
        Assert-MockCalled Get-IpFromSource -Times 1 -Exactly -Scope It -ParameterFilter { $Uri -match 'icanhazip' }
    }
    It 'rejects an open network in the approved list' {
        $script:Settings.AdminConfigPath = Join-Path $TestDrive 'open.json'
        '{ "approvedAdminCidrs": ["0.0.0.0/0"] }' | Set-Content $script:Settings.AdminConfigPath
        { Get-ApprovedAdminCidrs } | Should Throw '/32'
    }
    It 'waits for a connection that is just changing, a limited number of times' {
        Mock Start-Sleep { }; Mock Write-Warning { }; Mock Get-ApprovedAdminCidrs { }
        $script:n = 0; Mock Get-CurrentPublicIp { $script:n++; if ($script:n -lt 3) { throw 'Public IP sources disagree.' }; '1.1.1.1' }
        Get-SettledAdminCidrs | Should Be '1.1.1.1/32'; $script:n | Should Be 3
        $script:n = -100; { Get-SettledAdminCidrs } | Should Throw 'disagree'; $script:n | Should Be -94
    }
}

Describe 'Plan guard' {
    $wanted = @('8.8.8.8/32')
    $good = New-ClusterValues -Cidrs $wanted

    It 'accepts only the address change' {
        { Assert-AdminIpOnlyPlan -Plan (New-FakePlan $good) -AdminCidrs $wanted } | Should Not Throw
    }
    It 'rejects an unrelated resource' {
        $extra = @{ address = 'module.rds.aws_db_instance.postgres'; change = @{ actions = @('update'); before = @{}; after = @{} } }
        { Assert-AdminIpOnlyPlan -Plan (New-FakePlan $good -Extra @($extra)) -AdminCidrs $wanted } | Should Throw 'Unrelated'
    }
    It 'rejects cluster replacement' {
        { Assert-AdminIpOnlyPlan -Plan (New-FakePlan $good -Actions 'delete', 'create') -AdminCidrs $wanted } | Should Throw 'in place'
    }
    It 'rejects disabled private access' {
        { Assert-AdminIpOnlyPlan -Plan (New-FakePlan (New-ClusterValues $wanted $false)) -AdminCidrs $wanted } | Should Throw 'Private endpoint'
    }
    It 'rejects another cluster attribute' {
        { Assert-AdminIpOnlyPlan -Plan (New-FakePlan (New-ClusterValues $wanted $true '1.38')) -AdminCidrs $wanted } | Should Throw 'other than'
    }
    It 'rejects different planned addresses' {
        { Assert-AdminIpOnlyPlan -Plan (New-FakePlan (New-ClusterValues '0.0.0.0/0')) -AdminCidrs $wanted } | Should Throw 'differ'
    }
    It 'accepts the incomplete flag of a limited plan and a new output, nothing more' {
        $plan = New-FakePlan $good -Outputs @{ x = @{ actions = @('create') } }; $plan.complete = $false
        { Assert-AdminIpOnlyPlan -Plan $plan -AdminCidrs $wanted } | Should Not Throw
        $plan = New-FakePlan $good -Outputs @{ x = @{ actions = @('delete') } }
        { Assert-AdminIpOnlyPlan -Plan $plan -AdminCidrs $wanted } | Should Throw 'output'
    }
    It 'rejects output changes' {
        $plan = New-FakePlan $good -Outputs @{ x = @{ actions = @('update') } }
        { Assert-AdminIpOnlyPlan -Plan $plan -AdminCidrs $wanted } | Should Throw 'output'
    }
}

Describe 'Terraform plan inputs' {
    Mock Assert-RootInputs { }
    It 'refuses an open network before Terraform starts' {
        Mock Invoke-Native { throw 'must not run' }
        { New-ProdPlan -WorkDirectory $TestDrive -AdminCidrs '0.0.0.0/0' } | Should Throw 'Rejected'
        Assert-MockCalled Invoke-Native -Times 0 -Scope It
    }
    It 'passes the address through a var file and keeps locking on' {
        $script:seen = @()
        Mock Invoke-Native { $script:seen += , $Arguments; if ($Arguments[1] -eq 'show') { '{}' } }
        New-ProdPlan -WorkDirectory $TestDrive -AdminCidrs '8.8.8.8/32' | Out-Null
        [IO.File]::ReadAllText((Join-Path $TestDrive 'admin-access.tfvars.json')) | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'
        ($script:seen[0] -join ' ') | Should Match '-var-file='
        ($script:seen[0] -join ' ') | Should Not Match 'lock=false'
    }
}

Describe 'RefreshAdminIp' {
    Mock Assert-RootInputs { }
    Mock Write-Host { }
    Mock Write-Warning { }
    Mock Get-DesiredAdminCidrs { '8.8.8.8/32' }
    Mock Assert-AdminIpOnlyPlan { }
    Mock New-ProdPlan { [pscustomobject]@{ Path = 'p'; Chdir = 'c'; Content = 'reviewed' } }
    Mock Invoke-Native { }

    It 'creates no plan when the address is unchanged' {
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ endpointPrivateAccess = $true; publicAccessCidrs = @('8.8.8.8/32') } }
        Invoke-RefreshAdminIp
        Assert-MockCalled New-ProdPlan -Times 0 -Scope It
    }
    It 'does not apply without confirmation' {
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ endpointPrivateAccess = $true; publicAccessCidrs = @('8.8.4.4/32') } }
        Mock New-WorkDirectory { 'unused-work-directory' }
        Mock Remove-WorkDirectory { }
        Mock Confirm-Typed { $false }
        Invoke-RefreshAdminIp
        Assert-MockCalled New-ProdPlan -Times 1 -Scope It -ParameterFilter { "$ExtraArguments" -ceq '-target=module.eks.aws_eks_cluster.main' }
        Assert-MockCalled Invoke-Native -Times 0 -Scope It
        Assert-MockCalled Remove-WorkDirectory -Times 1 -Scope It
    }
    It 'does not ask for confirmation when the plan is rejected' {
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ endpointPrivateAccess = $true; publicAccessCidrs = @('8.8.4.4/32') } }
        Mock New-WorkDirectory { 'unused-work-directory' }
        Mock Remove-WorkDirectory { }
        Mock Assert-AdminIpOnlyPlan { throw 'Unrelated' }
        Mock Confirm-Typed { $true }
        { Invoke-RefreshAdminIp } | Should Throw 'Unrelated'
        Assert-MockCalled Confirm-Typed -Times 0 -Scope It
        Assert-MockCalled Invoke-Native -Times 0 -Scope It
    }
}

Describe 'Drift' {
    Mock Assert-RootInputs { }
    Mock Get-DesiredAdminCidrs { '8.8.8.8/32' }
    Mock New-WorkDirectory { $TestDrive }
    Mock Remove-WorkDirectory { }

    It 'stops before Terraform when the live address is outdated' {
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ publicAccessCidrs = @('8.8.4.4/32') } }
        Mock Invoke-Native { }
        { Invoke-Drift } | Should Throw 'RefreshAdminIp'
        Assert-MockCalled Invoke-Native -Times 0 -Scope It
    }
    It 'gives the current address to prod only, never applies and prints no values' {
        $script:seen = @(); $script:printed = @()
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ publicAccessCidrs = @('8.8.8.8/32') } }
        Mock Write-Host { $script:printed += [string]$Object }
        Mock Invoke-Native {
            $script:seen += ($Arguments -join ' ')
            if ($Arguments[1] -eq 'state') { 'aws_s3_bucket.a'; 'data.aws_region.b' }
            if ($Arguments[1] -eq 'show') { '{"resource_changes":[{"address":"aws_s3_bucket.a","change":{"actions":["delete","create"],"after":{"x":"hidden-value"}}}]}' }
        }
        Invoke-Drift
        $plans = @($script:seen | Where-Object { $_ -match ' plan ' })
        $plans.Count | Should Be 5
        $withIp = @($plans | Where-Object { $_ -match 'admin-access' })
        $withIp.Count | Should Be 1
        $withIp[0] | Should Match 'environments.prod '
        ($script:seen -join "`n") | Should Not Match ' apply|lock=false'
        $text = $script:printed -join "`n"
        $text | Should Match 'CHANGE delete\+create aws_s3_bucket.a'
        $text | Should Not Match 'hidden-value|data\.'
    }
    It 'reports a failed root instead of hiding it' {
        Mock Get-LiveEndpointConfig { [pscustomobject]@{ publicAccessCidrs = @('8.8.8.8/32') } }
        Mock Write-Host { }
        Mock Invoke-Native { throw 'terraform failed' }
        { Invoke-Drift } | Should Throw 'incomplete'
    }
}

Describe 'Safety basics' {
    It 'stops on a native command failure' {
        { Invoke-Native -Command 'cmd.exe' -Arguments '/c', 'exit 3' } | Should Throw 'exit code 3'
    }
    It 'rejects backups inside the repository' {
        { Assert-BackupLocation (Join-Path $script:RepoRoot 'backups') } | Should Throw 'outside'
        { Assert-BackupLocation (Join-Path $script:RepoRoot 'docs\..\x') } | Should Throw 'outside'
        { Assert-BackupLocation 'relative' } | Should Throw 'absolute'
        { Assert-BackupLocation 'D:\RestonexBackups' } | Should Not Throw
    }
    It 'refuses to delete an unexpected directory' {
        $path = Join-Path $TestDrive 'keep'; New-Item -ItemType Directory $path | Out-Null
        { Remove-WorkDirectory $path } | Should Throw 'Refusing'
        Test-Path $path | Should Be $true
    }
    It 'removes links in a work directory without touching the files behind them' {
        $real = New-Item -ItemType Directory (Join-Path $TestDrive 'real')
        'keep' | Set-Content (Join-Path $real.FullName 'provider.exe')
        $path = Join-Path $TestDrive ('restonex-' + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory "$path\sub" | Out-Null
        New-Item -ItemType Junction -Path "$path\sub\link" -Target $real.FullName | Out-Null
        Remove-WorkDirectory $path
        Test-Path $path | Should Be $false
        Test-Path (Join-Path $real.FullName 'provider.exe') | Should Be $true
    }
    It 'refuses an unclear action without calling any program' {
        Mock Invoke-Native { }
        foreach ($name in 'Recovery', '') { { Invoke-RestonexAction $name } | Should Throw 'Specify -Action' }
        { Invoke-RestonexAction 'Backup' } | Should Throw 'OfflineOnly'
        Assert-MockCalled Invoke-Native -Times 0 -Scope It
    }
    It 'contains no destroy, unlock or auto-approve path' {
        $code = [IO.File]::ReadAllText($scriptPath) + [IO.File]::ReadAllText((Join-Path (Split-Path $scriptPath) 'lib\offline-backup.sh')) + [IO.File]::ReadAllText((Join-Path (Split-Path $scriptPath) 'lib\terraform-state.ps1')) + [IO.File]::ReadAllText((Join-Path (Split-Path $scriptPath) 'lib\rebuild.ps1'))
        $code | Should Not Match "'destroy'|-destroy|auto-approve|force-unlock|lock=false"
    }
}

# Real Git Bash and GPG, with fake aws, terraform, docker and PostgreSQL programs.
Describe 'Offline backup worker' {
    $stubs = Join-Path $TestDrive 'stubs'
    $repo = Join-Path $TestDrive 'repo'
    New-Item -ItemType Directory $stubs, "$repo\terraform\environments\prod" | Out-Null
    'region = "x"' | Set-Content "$repo\terraform\environments\prod\terraform.tfvars"

    $log = 'printf "%s\n" "$(basename "$0") $*" >> "$STUB_LOG"; '
    $facts = 'facts() { printf "table:users=3:abc\r\nmigrations=8\r\nmigrations_unfinished=0\r\norder_sequence_ok=true\r\npayments_total=$1\r\n"; }; '
    $programs = @{
        psql       = $log + $facts + 'case "$*" in *" -c "*) exit 0;; *"-d restore_test"*) cat >/dev/null; facts "$STUB_RESTORED_TOTAL"; exit 0;; esac
while IFS= read -r line; do case "$line" in
  *"\g snapshot.txt"*) printf "00000003-0000001B-1\r\n" > snapshot.txt;;
  "\o source-facts.txt") facts 10.00 > source-facts.txt;;
  *"\g source-facts.done"*) echo done > source-facts.done;;
  "\q") exit 0;; esac; done; exit 9'
        pg_dump    = $log + 'cat "$STUB_BLOB"'
        pg_restore = $log + 'cat > "$STUB_RESTORED"'
        terraform  = $log + 'echo "terraform must not run" >&2; exit 1'
        aws        = $log + 'case "$*" in *.tfstate*) cat "$STUB_STATE";; *list-objects-v2*) printf "dishes/a b.webp\t5\r\n";; *"s3 cp"*) printf hello;; *) printf token;; esac'
        docker     = $log + 'case "$1" in context) echo npipe;; run) echo container-1;; port) echo "$STUB_PORT";; save) tar -cf - -C "$(dirname "$0")" docker; head -c 5000000 /dev/zero;; login) cat >/dev/null;; esac'
    }
    foreach ($name in $programs.Keys) {
        [IO.File]::WriteAllText((Join-Path $stubs $name), "#!/usr/bin/env bash`n" + $programs[$name].Replace("`r`n", "`n").Replace("`n  ", "`n") + "`n")
    }

    $blob = New-Object byte[] 200000
    (New-Object Random 7).NextBytes($blob)
    [IO.File]::WriteAllBytes((Join-Path $TestDrive 'blob'), $blob)

    # The identifier comes first and the file is far larger than a pipe buffer, like the real prod state.
    $resources = (1..20000 | ForEach-Object { '{"type":"t","name":"n' + $_ + '","secret":"state-secret-marker"}' }) -join ','
    $head = '{"version":4,"serial":7,"lineage":"abc","outputs":{},"resources":['
    $states = @{
        'valid'      = "$head$resources]}"
        'truncated'  = "$head$resources"
        'garbage'    = '{"version":4,"lineage":"abc",state-secret-marker}'
        'no-lineage' = '{"version":4,"serial":7,"lineage":"","resources":[{"name":"lineage"}]}'
        'no-content' = '{"version":4,"serial":7,"lineage":"abc","resources":[]}'
        'empty'      = ''
    }
    foreach ($name in $states.Keys) { [IO.File]::WriteAllText((Join-Path $TestDrive "state-$name"), $states[$name]) }

    # Captures the output of the worker itself, not of the fake programs it starts.
    [IO.File]::WriteAllText((Join-Path $TestDrive 'capture'), 'if [ -z "${STUB_SEEN:-}" ]; then export STUB_SEEN=1; exec >"$STUB_OUT" 2>&1; fi')

    function Start-Worker {
        param([string]$Case, [string]$RestoredTotal, [string]$Port = '127.0.0.1:5999', [string]$State = 'valid')
        $work = New-Item -ItemType Directory (Join-Path $TestDrive "work-$Case")
        $dest = Join-Path $TestDrive "dest-$Case"
        $unix = { param($p) $p.Replace('\', '/') }
        $oldPath = $env:PATH
        $env:PATH = "$stubs;$env:PATH"
        try {
            Invoke-BackupWorker -WorkDirectory $work.FullName -Environment @{
                RX_PASSPHRASE = 'correct horse battery staple'; RX_SRC_PASSWORD = 'source-secret'
                RX_WORK = (& $unix $work.FullName); RX_DEST = (& $unix $dest); RX_REPO = (& $unix $repo); RX_PG_BIN = (& $unix $stubs)
                RX_REGION = 'us-east-2'; RX_DB_HOST = 'db.example'; RX_DB_PORT = 1; RX_DB_NAME = 'restaurant_prod'; RX_DB_USER = 'restaurant_migrator'
                RX_RESTORE_IMAGE = 'postgres:17'; RX_MIGRATIONS = 8
                RX_BUCKETS = 'bucket-a'; RX_STATE_BUCKET = 'bucket-state'; RX_IMAGES = 'backend=registry.example/backend@sha256:1'; RX_TF_ROOTS = 'environments/prod'
                STUB_LOG = (& $unix "$TestDrive\log-$Case"); STUB_BLOB = (& $unix "$TestDrive\blob"); STUB_RESTORED = (& $unix "$TestDrive\restored-$Case")
                STUB_RESTORED_TOTAL = $RestoredTotal; STUB_PORT = $Port; STUB_STATE = (& $unix "$TestDrive\state-$State"); STUB_OUT = (& $unix "$TestDrive\out-$Case"); BASH_ENV = (& $unix "$TestDrive\capture")
            }
        }
        finally { $env:PATH = $oldPath }
    }

    It 'encrypts, restores byte-identical data and removes the temporary container' {
        { Start-Worker -Case 'ok' -RestoredTotal '10.00' } | Should Not Throw
        (Get-FileHash "$TestDrive\restored-ok").Hash | Should Be (Get-FileHash "$TestDrive\blob").Hash
        @(Get-ChildItem "$TestDrive\dest-ok" -Recurse -File | Where-Object { $_.Extension -ne '.gpg' }).Count | Should Be 0
        @(Get-ChildItem "$TestDrive\dest-ok" -Recurse -File).Count | Should Be 7
        [IO.File]::ReadAllText("$TestDrive\log-ok") | Should Match 'docker rm -f container-1'
    }
    It 'accepts a Terraform state and an image larger than a pipe buffer' {
        $output = [IO.File]::ReadAllText("$TestDrive\out-ok")
        $output | Should Match '1 Terraform states encrypted'
        $output | Should Match 'OFFLINE-BACKUP-WORKER-PASS'
        $output | Should Not Match 'Broken pipe|state-secret-marker'
    }
    foreach ($bad in 'truncated', 'garbage', 'no-lineage', 'no-content', 'empty') {
        It "rejects a Terraform state that is $bad without printing it" {
            { Start-Worker -Case $bad -RestoredTotal '10.00' -State $bad } | Should Throw 'failed with exit code'
            $output = [IO.File]::ReadAllText("$TestDrive\out-$bad")
            $output | Should Match 'invalid Terraform state: environments/prod'
            $output | Should Not Match 'state-secret-marker|WORKER-PASS'
            [IO.File]::ReadAllText("$TestDrive\log-$bad") | Should Not Match 'docker save'
        }
    }
    It 'keeps the restore server in memory and on this computer only' {
        [IO.File]::ReadAllText("$TestDrive\log-ok") | Should Match 'docker run -d --env POSTGRES_PASSWORD --publish 127\.0\.0\.1::5432 --tmpfs /var/lib/postgresql/data '
        { Start-Worker -Case 'open' -RestoredTotal '10.00' -Port '0.0.0.0:5999' } | Should Throw 'failed with exit code'
        [IO.File]::ReadAllText("$TestDrive\log-open") | Should Not Match 'pg_restore'
        [IO.File]::ReadAllText("$TestDrive\log-open") | Should Match 'docker rm -f container-1'
    }
    It 'never puts a secret on a command line' {
        [IO.File]::ReadAllText("$TestDrive\log-ok") | Should Not Match 'secret|battery'
    }
    It 'fails and still removes the temporary container when restored data differs' {
        { Start-Worker -Case 'bad' -RestoredTotal '9.00' } | Should Throw 'failed with exit code'
        [IO.File]::ReadAllText("$TestDrive\log-bad") | Should Match 'docker rm -f container-1'
        [IO.File]::ReadAllText("$TestDrive\log-bad") | Should Not Match 'terraform'
    }
}

# Real Git Bash and GPG with a fake docker program.
Describe 'Recovery material backup' {
    $dir = Join-Path $TestDrive 'rec'
    New-Item -ItemType Directory "$dir\stubs", "$dir\secrets\sub dir" | Out-Null
    'recovery-secret-marker' | Set-Content "$dir\secrets\ca.key"
    'second' | Set-Content "$dir\secrets\sub dir\b.txt"
    $digest = 'digest=' + ('a' * 64)
    [IO.File]::WriteAllText("$dir\stubs\docker", '#!/usr/bin/env bash
printf "%s\n" "$1 $2 $3" >> "$STUB_LOG"
case "$*" in
  *.State.Running*) echo true;; *.Mounts*) echo n8n_data;; inspect*) echo image-1;;
  *"/source hash") echo "$STUB_DIGEST";; *"--entrypoint tar"*) printf data;;
  *"--tmpfs /restore"*) cat >/dev/null; echo "$STUB_RESTORED workflows=1 credentials=2";; esac'.Replace("`r`n", "`n"))

    function Start-Recovery {
        param([string]$Case, [string]$Restored)
        $work = (New-Item -ItemType Directory "$dir\work-$Case").FullName
        $files = @(Resolve-RecoveryFiles -Path "$dir\secrets")
        [IO.File]::WriteAllText("$work\recovery-files.txt", (($files | ForEach-Object { $_.Replace('\', '/') }) -join "`n") + "`n")
        $oldPath = $env:PATH; $env:PATH = "$dir\stubs;$env:PATH"
        try {
            Invoke-BackupWorker -WorkDirectory $work -Environment @{
                RX_MODE = 'recovery'; RX_PASSPHRASE = 'correct horse battery staple'; RX_N8N_CONTAINER = 'restaurant-n8n'
                RX_WORK = $work.Replace('\', '/'); RX_DEST = "$dir\dest-$Case".Replace('\', '/')
                STUB_LOG = "$dir\log-$Case".Replace('\', '/'); STUB_DIGEST = $digest; STUB_RESTORED = $Restored
            }
        }
        finally { $env:PATH = $oldPath }
    }

    It 'encrypts recovery files and n8n data and restarts n8n' {
        { Start-Recovery -Case 'ok' -Restored $digest } | Should Not Throw
        $out = @(Get-ChildItem "$dir\dest-ok" -Recurse -File)
        $out.Count | Should Be 4
        @($out | Where-Object { $_.Extension -ne '.gpg' -or [IO.File]::ReadAllText($_.FullName).Contains('recovery-secret-marker') }).Count | Should Be 0
        [IO.File]::ReadAllText("$dir\log-ok") | Should Match '(?s)stop --time 60.*start restaurant-n8n'
    }
    It 'fails but still restarts n8n when restored data differs' {
        { Start-Recovery -Case 'bad' -Restored ('digest=' + ('b' * 64)) } | Should Throw 'failed with exit code'
        [IO.File]::ReadAllText("$dir\log-bad") | Should Match 'start restaurant-n8n'
    }
    It 'rejects a missing or empty recovery path' {
        { Resolve-RecoveryFiles -Path "$dir\none" } | Should Throw 'not found'
        { Resolve-RecoveryFiles -Path @() } | Should Throw 'RecoveryPath'
    }
}

Describe 'Verify' {
    $script:dlq = '0'
    Mock Write-Host { }
    Mock Out-Host { }
    Mock Get-CreditStatus { [pscustomobject]@{ Status = 'ACTIVE'; Plan = 'FREE'; Remaining = 90.0; Expiration = 'x' } }
    Mock Invoke-RestMethod { [pscustomobject]@{ status = 'ok'; database = 'up' } }
    Mock Get-LiveEndpointConfig { [pscustomobject]@{ endpointPrivateAccess = $true; publicAccessCidrs = @('8.8.8.8/32') } }
    $script:podDigest = 'a' * 64
    Mock Get-LiveRelease { [pscustomobject]@{ Release = 'r'; Images = @{ backend = "r/backend@sha256:$('a' * 64)"; frontend = "r/frontend@sha256:$('a' * 64)" } } }
    Mock Invoke-KubectlJson {
        if ($Arguments[1] -eq 'deployment') { return ('{"spec":{"replicas":1}}' | ConvertFrom-Json) }
        $c = $Arguments[3] -replace '^app=restaurant-'
        '{"items":[{"metadata":{"name":"p"},"spec":{"containers":[{"name":"C","image":"r/C@sha256:A"}]},"status":{"containerStatuses":[{"name":"C","imageID":"r/C@sha256:D","ready":true}]}}]}'.Replace('"C"', "`"$c`"").Replace('/C@', "/$c@").Replace(':A"', ":$('a' * 64)`"").Replace(':D"', ":$($script:podDigest)`"") | ConvertFrom-Json
    }
    Mock Get-VaultInstanceId { 'i-1' }
    Mock Invoke-AwsJson {
        $json = switch ($Arguments[1]) {
            'get-apis' { '{"Items":[{"Name":"other","ApiEndpoint":"https://no"},{"Name":"restaurant-prod-api","ApiEndpoint":"https://abc123.execute-api.us-east-2.amazonaws.com"}]}' }
            'describe-db-instances' { '{"DBInstances":[{"DBInstanceStatus":"available","PubliclyAccessible":false,"DeletionProtection":true,"StorageEncrypted":true,"EngineVersion":"17"}]}' }
            'describe-key' { '{"KeyMetadata":{"KeyState":"Enabled"}}' }
            'describe-db-snapshots' { '{"DBSnapshots":[{"Status":"available","SnapshotType":"automated"}]}' }
            'describe-volumes' { if ($Arguments -contains 'Name=status,Values=available') { '{"Volumes":[]}' } else { '{"Volumes":[{"VolumeId":"v","Size":10,"Encrypted":true,"AvailabilityZone":"a"}]}' } }
            'get-queue-url' { '{"QueueUrl":"u"}' }
            'get-queue-attributes' { '{"Attributes":{"ApproximateNumberOfMessages":"' + $script:dlq + '"}}' }
            'describe-addresses' { '{"Addresses":[{"AllocationId":"e","AssociationId":"a"}]}' }
            'describe-load-balancers' { '{"LoadBalancers":[{"LoadBalancerName":"restaurant-prod-alb"}]}' }
        }
        $json | ConvertFrom-Json
    }
    It 'passes when every check is healthy' {
        { Invoke-Verify } | Should Not Throw
    }
    It 'fails when a pod runs another image digest' {
        $script:podDigest = '0' * 64; try { { Invoke-Verify } | Should Throw '1 verification check(s) failed' } finally { $script:podDigest = 'a' * 64 }
    }
    It 'fails when a security alert was lost' {
        $script:dlq = '2'
        { Invoke-Verify } | Should Throw '1 verification check(s) failed'
    }
}

# A small simulated AWS account: commands change $script:aws, Terraform applies empty one state.
Describe 'Teardown' {
    $tag = @([pscustomobject]@{ Key = 'Project'; Value = 'RestaurantManagementSystem' })
    $foreignTag = @([pscustomobject]@{ Key = 'Project'; Value = 'Other' })
    function New-Item2 { param([hashtable]$Values) [pscustomobject]$Values }
    function New-Account {
        $script:log = @(); $script:failures = 0; $script:extraChange = @()
        $script:aws = @{
            Roots     = @{ 'environments/vault' = @('module.vault.aws_instance.vault'); 'environments/prod' = @('module.eks.aws_eks_cluster.main', 'module.vpc.aws_vpc.main'); 'environments/persistent' = @('aws_kms_key.vault') }
            StateKeys = @('bootstrap/remote-state', 'environments/persistent', 'environments/prod', 'environments/vault', 'environments/prod-addons' | ForEach-Object { "$_/terraform.tfstate" })
            Buckets   = @('restaurant-web-tf-state', 'restaurant-prod-public-images-1', 'restaurant-prod-ansible-transfer-1', 'other-project-bucket')
            Objects   = @{ 'restaurant-prod-public-images-1' = 1500; 'restaurant-web-tf-state' = 3; 'restaurant-prod-ansible-transfer-1' = 1; 'other-project-bucket' = 5 }
            Repos     = @('restaurant-prod-backend', 'other-repo')
            Volumes   = @((New-Item2 @{ VolumeId = 'vol-root'; Size = 20; State = 'in-use'; Tags = $tag }), (New-Item2 @{ VolumeId = 'vol-other'; Size = 9; State = 'available'; Tags = $foreignTag }))
            Snapshots = @((New-Item2 @{ SnapshotId = 'snap-ours'; State = 'completed'; Tags = $tag }), (New-Item2 @{ SnapshotId = 'snap-other'; State = 'completed' }))
            Instances = @((New-Item2 @{ InstanceId = 'i-vault'; State = @{ Name = 'running' }; Tags = $tag }), (New-Item2 @{ InstanceId = 'i-other'; State = @{ Name = 'running' }; Tags = $foreignTag }))
            Vpcs      = @((New-Item2 @{ VpcId = 'vpc-ours'; Tags = $tag }), (New-Item2 @{ VpcId = 'vpc-other'; Tags = $foreignTag }))
            Balancers = @((New-Item2 @{ LoadBalancerArn = 'lb-ours'; LoadBalancerName = 'restaurant-prod-alb'; VpcId = 'vpc-ours' }), (New-Item2 @{ LoadBalancerArn = 'lb-other'; LoadBalancerName = 'other'; VpcId = 'vpc-other' }))
            Databases = @((New-Item2 @{ DBInstanceIdentifier = 'restaurant-prod-postgres'; DBInstanceStatus = 'available'; DeletionProtection = $true }), (New-Item2 @{ DBInstanceIdentifier = 'other-db'; DBInstanceStatus = 'available'; DeletionProtection = $false; MonitoringInterval = 0 }))
            Clusters  = @('restaurant-prod-eks', 'other-cluster'); Groups = @('main')
            Tags      = @{ 'restaurant-web-tf-state' = 'RestaurantManagementSystem'; 'restaurant-prod-public-images-1' = 'RestaurantManagementSystem'; 'restaurant-prod-ansible-transfer-1' = 'RestaurantManagementSystem'; 'restaurant-prod-backend' = 'RestaurantManagementSystem'; 'restaurant-prod-postgres' = 'RestaurantManagementSystem'; 'restaurant-prod-eks' = 'RestaurantManagementSystem'
                'lb-ours' = 'RestaurantManagementSystem'; 'vol-root' = 'RestaurantManagementSystem'; 'snap-ours' = 'RestaurantManagementSystem'; 'i-vault' = 'RestaurantManagementSystem'; 'vpc-ours' = 'RestaurantManagementSystem' }
            Managed   = @(); Parameters = @('/restaurant/prod/vault/tailscale-auth-key')
            Logs      = @('/aws/eks/restaurant-prod-eks/cluster', '/restaurant/prod/application-security', '/aws/lambda/other', 'RDSOSMetrics')
            # The database other-db has no Enhanced Monitoring. DB is the name inside the log entry, Id the one of the stream.
            Streams   = @((New-Item2 @{ Name = 'db-OURS1'; DB = 'restaurant-prod-postgres'; Id = 'db-OURS1' })); DbClusters = @()
            Keys      = @{ 'key-ours' = 'Enabled'; 'key-other' = 'Enabled' }
            Roles     = @((New-Item2 @{ RoleName = 'restaurant-prod-github-deployer'; AssumeRolePolicyDocument = 'token.actions.githubusercontent.com' }))
        }
    }
    Mock Write-Host { }
    Mock Write-Warning { }
    Mock Start-Sleep { }
    Mock Protect-Directory { }
    Mock Assert-CleanTerraformEnvironment { }
    Mock Assert-StateProtection { }
    Mock Read-BackupPassphrase { 'not used by the fake worker' }
    Mock Invoke-BackupWorker { $script:workerMode = $Environment.RX_MODE; $script:workerRoots = $Environment.RX_TF_ROOTS }
    Mock New-TeardownCopy { [string]$TestDrive }
    $script:Settings.RebuildRecord = Join-Path $TestDrive 'rebuild.json'
    Mock Initialize-TeardownRoot { }
    Mock Get-TeardownBackup { throw 'No verified offline backup' }
    Mock Confirm-Typed { $script:phrases += $Phrase; $script:confirm }
    Mock Get-StateAddresses { $a = $script:aws; foreach ($r in @($a.Roots.Keys)) { if ("$Arguments".Replace('\', '/') -match "$r( |$)") { $a.Roots[$r] } } }
    Mock New-SavedPlan {
        if ($Root -eq 'environments/prod') {
            # Fails like Terraform when the administrator addresses are missing.
            if ($ExtraArguments[0] -notmatch '^-var-file=(.+)$') { throw 'No value for required variable eks_admin_cidrs' }
            $script:adminFile = [IO.File]::ReadAllText($Matches[1]); $ExtraArguments = @($ExtraArguments | Select-Object -Skip 1)
        }
        if ("$ExtraArguments" -cne '-destroy -refresh=false') { throw 'not a destroy plan' }
        $changes = @($script:aws.Roots[$Root] | ForEach-Object { @{ address = $_; change = @{ actions = @('delete') } } }) + $script:extraChange
        [pscustomobject]@{ Path = "plan:$Root"; Chdir = 'c'; Content = (@{ resource_changes = $changes } | ConvertTo-Json -Depth 6 | ConvertFrom-Json) }
    }
    Mock Invoke-Native {
        $line = $Arguments -join ' '; $a = $script:aws
        if ($line -match ' wait ') { return }
        $script:log += "$Command $line"
        if ($line -match 'apply .*plan:(\S+)') {
            if ($script:failures -gt 0) { $script:failures--; throw 'terraform failed' }
            $root = $Matches[1]; $a.Roots[$root] = @()
            if ($root -match 'vault') { $a.Instances = @($a.Instances | Where-Object { $_.InstanceId -ne 'i-vault' }); $a.Volumes[0].State = 'available' }
            if ($root -match 'prod$') {
                if (@($a.Balancers | Where-Object { $_.VpcId -eq 'vpc-ours' }).Count -gt 0 -or $a.Groups.Count -gt 0) { throw 'network still in use' }
                $a.Clusters = @('other-cluster'); $a.Vpcs = @($a.Vpcs[1])
            }
            if ($root -match 'persistent') {
                foreach ($b in $a.Buckets) { if ($b -match '^restaurant-prod' -and $a.Objects[$b] -gt 0) { throw 'bucket not empty' } }
                $a.Buckets = @('restaurant-web-tf-state', 'other-project-bucket'); $a.Keys['key-ours'] = 'PendingDeletion'
            }
        }
        elseif ($line -match 'delete-bucket .*--bucket (\S+)') { $b = $Matches[1]; if ($a.Objects[$b] -gt 0) { throw 'not empty' }; $a.Buckets = @($a.Buckets | Where-Object { $_ -ne $b }) }
        else { throw "unexpected: $line" }
    }
    Mock Invoke-AwsJson {
        $line = $Arguments -join ' '; $a = $script:aws
        $value = { param($name) $Arguments[[array]::IndexOf($Arguments, $name) + 1] }
        if ($Arguments[1] -match '^(delete|modify|create|put|terminate)') { $script:log += "aws $line" }
        $owner = { param($id) @(if ($a.Tags.ContainsKey($id)) { New-Item2 @{ Key = 'Project'; Value = $a.Tags[$id] } }; if ($a.Managed -contains $id) { New-Item2 @{ Key = 'ManagedBy'; Value = 'Terraform' } }) }
        $map = { param($id) $h = [pscustomobject]@{}; foreach ($t in @(& $owner $id)) { $h | Add-Member $t.Key $t.Value }; $h }
        $r = switch ($Arguments[1]) {
            'get-bucket-tagging' { @{ TagSet = @(& $owner (& $value '--bucket')) } }
            'list-tags-for-resource' { @{ tags = @(& $owner ((& $value '--resource-arn') -replace '^arn:', '')) } }
            'list-tags-log-group' { @{ tags = (& $map (& $value '--log-group-name')) } }
            'describe-tags' { if ($Arguments[0] -eq 'ec2') { @{ Tags = @(& $owner ((& $value '--filters') -replace '^.*Values=', '')) } } else { @{ TagDescriptions = @(New-Item2 @{ Tags = @(& $owner (& $value '--resource-arns')) }) } } }
            'describe-parameters' { @{ Parameters = @($a.Parameters | ForEach-Object { New-Item2 @{ Name = $_ } }) } }
            'delete-parameter' { $a.Parameters = @() }
            'get-caller-identity' { @{ Account = '123456789012' } }
            'list-buckets' { @{ Buckets = @($a.Buckets | ForEach-Object { New-Item2 @{ Name = $_ } }) } }
            'list-objects-v2' { @{ Contents = @($a.StateKeys | ForEach-Object { New-Item2 @{ Key = $_ } }) } }
            'list-object-versions' {
                $b = & $value '--bucket'
                if ($line -match '--no-paginate') { $n = [Math]::Min(1000, $a.Objects[$b]); @{ Versions = @(for ($i = 0; $i -lt $n; $i++) { New-Item2 @{ Key = "k$i"; VersionId = 'v' } }) } }
                else { @{ Versions = @($a.StateKeys | ForEach-Object { New-Item2 @{ Key = $_; VersionId = 'v' } }) } }
            }
            'delete-objects' { $b = & $value '--bucket'; $n = @(([IO.File]::ReadAllText((& $value '--delete').Substring(7)) | ConvertFrom-Json).Objects).Count; if ($n -gt 1000) { throw 'too many' }; $a.Objects[$b] -= $n; @{} }
            'describe-repositories' { @{ repositories = @($a.Repos | Where-Object { $Arguments -notcontains '--repository-names' -or $_ -eq (& $value '--repository-names') } | ForEach-Object { New-Item2 @{ repositoryName = $_; repositoryArn = "arn:$_" } }) } }
            'delete-repository' { $n = & $value '--repository-name'; $a.Repos = @($a.Repos | Where-Object { $_ -ne $n }) }
            'describe-volumes' { @{ Volumes = @($a.Volumes | Where-Object { $line -notmatch 'available' -or $_.State -eq 'available' }) } }
            'delete-volume' { $n = & $value '--volume-id'; $a.Volumes = @($a.Volumes | Where-Object { $_.VolumeId -ne $n }) }
            'describe-snapshots' { @{ Snapshots = $a.Snapshots } }
            'delete-snapshot' { $n = & $value '--snapshot-id'; $a.Snapshots = @($a.Snapshots | Where-Object { $_.SnapshotId -ne $n }) }
            'describe-instances' { @{ Reservations = @(New-Item2 @{ Instances = @($a.Instances | Where-Object { $line -notmatch 'tag:Name' -or $_.InstanceId -eq 'i-vault' }) }) } }
            'describe-vpcs' { @{ Vpcs = $a.Vpcs } }
            'describe-load-balancers' { @{ LoadBalancers = $a.Balancers } }
            'delete-load-balancer' { if ($a.Groups.Count -gt 0) { throw 'the controller would create it again' }; $n = & $value '--load-balancer-arn'; $a.Balancers = @($a.Balancers | Where-Object { $_.LoadBalancerArn -ne $n }) }
            'describe-db-instances' { foreach ($d in $a.Databases) { $d | Add-Member -Force TagList @(& $owner $d.DBInstanceIdentifier) }; @{ DBInstances = $a.Databases } }
            'modify-db-instance' { $a.Databases[0].DeletionProtection = $false }
            'delete-db-instance' { if ($a.Databases[0].DeletionProtection) { throw 'protected' }; $a.Databases = @($a.Databases[1]) }
            'list-clusters' { @{ clusters = $a.Clusters } }
            'describe-cluster' { @{ cluster = New-Item2 @{ resourcesVpcConfig = New-Item2 @{ publicAccessCidrs = $script:liveCidrs }; tags = (& $map 'restaurant-prod-eks') } } }
            'list-nodegroups' { @{ nodegroups = $a.Groups } }
            'describe-nodegroup' { @{ nodegroup = New-Item2 @{ status = 'ACTIVE' } } }
            'delete-nodegroup' { $a.Groups = @() }
            'describe-log-groups' { @{ logGroups = @($a.Logs | ForEach-Object { New-Item2 @{ logGroupName = $_ } }) } }
            'delete-log-group' { $n = & $value '--log-group-name'; $a.Logs = @($a.Logs | Where-Object { $_ -ne $n }) }
            'describe-log-streams' { @{ logStreams = @($a.Streams | ForEach-Object { New-Item2 @{ logStreamName = $_.Name } }) } }
            'filter-log-events' {
                $s = @($a.Streams | Where-Object { $_.Name -ceq (& $value '--log-stream-names') })[0]
                @{ events = @(if ($s.DB -ceq 'broken') { New-Item2 @{ message = '{"instanceID":' } } elseif ($s.DB) { New-Item2 @{ message = (@{ engine = 'POSTGRES'; instanceID = $s.DB; instanceResourceID = $s.Id } | ConvertTo-Json -Compress) } }) }
            }
            'describe-db-clusters' { @{ DBClusters = $a.DbClusters } }
            'list-keys' { @{ Keys = @($a.Keys.Keys | ForEach-Object { New-Item2 @{ KeyId = $_ } }) } }
            'describe-key' { $n = & $value '--key-id'; @{ KeyMetadata = New-Item2 @{ KeyManager = 'CUSTOMER'; KeyState = $a.Keys[$n]; DeletionDate = 'later' } } }
            'list-resource-tags' { $n = & $value '--key-id'; @{ Tags = @(New-Item2 @{ TagKey = 'Project'; TagValue = $(if ($n -eq 'key-ours') { 'RestaurantManagementSystem' } else { 'Other' }) }) } }
            'list-roles' { @{ Roles = $a.Roles } }
            default { @{} }
        }
        if ($null -eq $r) { return $null }
        return [pscustomobject]$r
    }
    function Start-Down { param([switch]$PlanOnly, [switch]$DiscardData) $script:phrases = @(); $script:BackupRoot = $BackupRoot = Join-Path $TestDrive ([Guid]::NewGuid().ToString('N')); Invoke-Down -PlanOnly:$PlanOnly -DiscardData:$DiscardData }
    $script:confirm = $true
    $script:liveCidrs = @('8.8.4.4/32')
    # The real discovery runs; ipify is down, so every run also uses the fallback.
    $script:ownIp = '8.8.8.8'
    Mock Get-IpFromSource { if ($Uri -match 'ipify') { throw 'exit code 35' }; $script:ownIp }
    Mock Get-ApprovedAdminCidrs { }

    It 'plans prod with exactly the live administrator addresses' {
        New-Account; Start-Down -PlanOnly
        $script:adminFile | Should Be '{"eks_admin_cidrs":["8.8.4.4/32"]}'
        Assert-MockCalled Get-IpFromSource -Times 0 -Exactly -Scope It
    }
    It 'uses the own address when the cluster is already gone' {
        New-Account; $script:aws.Clusters = @('other-cluster'); Start-Down -PlanOnly
        $script:adminFile | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'
    }
    It 'never plans with an open network' {
        New-Account; $script:liveCidrs = @('0.0.0.0/0')
        try { { Start-Down -PlanOnly } | Should Throw 'Rejected administrator CIDR' } finally { $script:liveCidrs = @('8.8.4.4/32') }
    }
    It 'removes everything of the project in the right order and nothing else' {
        New-Account
        Start-Down -DiscardData
        $a = $script:aws
        (@($a.Buckets) -join ',') | Should Be 'other-project-bucket'
        $a.Objects['other-project-bucket'] | Should Be 5
        (@($a.Repos) + @($a.Clusters) + @($a.Volumes.VolumeId) + @($a.Snapshots.SnapshotId) + @($a.Instances.InstanceId) + @($a.Balancers.LoadBalancerArn) + @($a.Databases.DBInstanceIdentifier) -join ',') |
            Should Be 'other-repo,other-cluster,vol-other,snap-other,i-other,lb-other,other-db'
        (@($a.Logs) -join ',') | Should Be '/aws/lambda/other'
        $a.Keys['key-other'] | Should Be 'Enabled'
        $a.Parameters.Count | Should Be 0
        ($script:log -join "`n") | Should Match '(?s)delete-db-instance.*delete-nodegroup.*delete-load-balancer.*plan:environments/vault.*plan:environments/prod.*plan:environments/persistent.*delete-bucket .*restaurant-web-tf-state'
        $script:log[-1] | Should Match 'delete-bucket'
        ($script:log -join ' ') | Should Match '--skip-final-snapshot --delete-automated-backups'
        ($script:log -join ' ') | Should Not Match 'other'
        $script:workerMode | Should Be 'states'
        ($script:phrases -join ',') | Should Be 'DISCARD-ALL-DATA,DESTROY-RESTONEX-123456789012'
    }
    It 'reports keys that AWS deletes later separately' {
        $items = @(Get-ProjectInventory)
        @($items | Where-Object { $_.Class -eq 'Billable' }).Count | Should Be 0
        (@($items | Where-Object { $_.Class -eq 'Pending' }).Id -join ',') | Should Be 'key-ours'
        (@($items | Where-Object { $_.Class -eq 'Review' }).Id -join ',') | Should Be 'vol-other,snap-other'
    }
    It 'stops before the confirmation when the owner of any resource is foreign or unproven' {
        foreach ($case in @(@('restaurant-prod-public-images-1', 'S3 bucket'), @('restaurant-web-tf-state', 'S3 bucket'), @('restaurant-prod-backend', 'ECR repository'), @('restaurant-prod-postgres', 'RDS instance'),
                @('restaurant-prod-eks', 'EKS cluster'), @('lb-ours', 'Load balancer'), @('vol-root', 'EBS volume'), @('vpc-ours', 'VPC'))) {
            New-Account; $script:aws.Tags[$case[0]] = 'Other'
            { Start-Down -DiscardData } | Should Throw "$($case[1]) $($case[0]) belongs to another project (Other)"
            $script:phrases.Count | Should Be 0; $script:log.Count | Should Be 0
            New-Account; $script:aws.Tags.Remove($case[0])
            { Start-Down -PlanOnly } | Should Throw "$($case[1]) $($case[0]) has no tag of this project"
        }
        New-Account; $script:aws.Tags['/restaurant/prod/application-security'] = 'Other'
        { Start-Down -PlanOnly } | Should Throw 'belongs to another project'
    }
    It 'rejects a Terraform plan that deletes a resource of another project' {
        $plan = { param($Owner) @{ resource_changes = @(@{ address = 'aws_x.y'; change = @{ actions = @('delete'); before = @{ tags_all = @{ Project = $Owner } } } }, @{ address = 'aws_x.z'; change = @{ actions = @('delete'); before = @{ id = 1 } } }) } | ConvertTo-Json -Depth 8 | ConvertFrom-Json }
        { Assert-DestroyOnlyPlan -Plan (& $plan 'RestaurantManagementSystem') -Root r } | Should Not Throw
        { Assert-DestroyOnlyPlan -Plan (& $plan 'Other') -Root r } | Should Throw 'aws_x.y, which belongs to another project (Other)'
    }
    It 'never treats a resource with a foreign Project tag as its own' {
        $item = [pscustomobject]@{ Tags = @([pscustomobject]@{ Key = 'Name'; Value = 'restaurant-prod-x' }) }
        Test-ProjectTags $item | Should Be $true
        $item.Tags += [pscustomobject]@{ Key = 'Project'; Value = 'Other' }
        Test-ProjectTags $item | Should Be $false
    }
    It 'leaves a load balancer of Terraform to Terraform' {
        New-Account; $script:aws.Managed = @('lb-ours'); Remove-LoadBalancers
        ($script:log -join ' ') | Should Not Match 'delete-load-balancer'
    }
    It 'ends an unfinished rebuild when the teardown starts' {
        New-Account; '{}' | Set-Content $script:Settings.RebuildRecord; Start-Down -PlanOnly
        Test-Path $script:Settings.RebuildRecord | Should Be $true
        Start-Down -DiscardData; Test-Path $script:Settings.RebuildRecord | Should Be $false
    }
    It 'finishes cleanly when nothing is left' { { Start-Down } | Should Not Throw; $script:phrases.Count | Should Be 0 }
    It 'changes nothing with -PlanOnly' { New-Account; Start-Down -PlanOnly; $script:log.Count | Should Be 0; $script:phrases.Count | Should Be 0 }
    It 'changes nothing without confirmation' {
        New-Account; $script:confirm = $false
        try { Start-Down -DiscardData } finally { $script:confirm = $true }
        $script:log.Count | Should Be 0
    }
    It 'requires a verified backup unless the data is discarded' { New-Account; { Start-Down } | Should Throw 'No verified offline backup'; $script:log.Count | Should Be 0 }
    It 'rejects a plan that does more than delete' {
        New-Account; $script:extraChange = @(@{ address = 'aws_x.y'; change = @{ actions = @('update') } })
        { Start-Down -DiscardData } | Should Throw 'must only delete'; $script:log.Count | Should Be 0
    }
    It 'stops when another project uses the state bucket or the GitHub identity' {
        New-Account; $script:aws.StateKeys += 'other/terraform.tfstate'
        { Start-Down -DiscardData } | Should Throw 'not from this project'; $script:log.Count | Should Be 0
        New-Account; $script:aws.Roles += New-Item2 @{ RoleName = 'other-role'; AssumeRolePolicyDocument = 'token.actions.githubusercontent.com' }
        { Start-Down -DiscardData } | Should Throw 'other-role'; $script:log.Count | Should Be 0
    }
    It 'keeps the states after a failure and continues on the next run' {
        New-Account; $script:failures = 3
        { Start-Down -DiscardData } | Should Throw 'could not be destroyed completely'
        $script:aws.Buckets -contains 'restaurant-web-tf-state' | Should Be $true
        $script:aws.Objects['restaurant-web-tf-state'] | Should Be 3
        Start-Down -DiscardData
        ($script:phrases -join ',') | Should Be 'DESTROY-RESTONEX-123456789012'
        (@($script:aws.Buckets) -join ',') | Should Be 'other-project-bucket'
    }
    It 'deletes the monitoring log group after the database and before the states' {
        New-Account; Start-Down -DiscardData
        ($script:log -join "`n") | Should Match '(?s)delete-db-instance.*delete-log-group --log-group-name RDSOSMetrics.*delete-bucket .*restaurant-web-tf-state'
    }
    It 'finishes the normal teardown but keeps a shared monitoring log group' {
        New-Account; $script:aws.Streams += New-Item2 @{ Name = 'db-OTHER1'; DB = 'other-db'; Id = 'db-OTHER1' }
        Start-Down -DiscardData
        (@($script:aws.Logs) -join ',') | Should Be '/aws/lambda/other,RDSOSMetrics'
        (@($script:aws.Buckets) -join ',') | Should Be 'other-project-bucket'
    }
    # Remove-Leftovers stays replaced from here until the end of the block.
    It 'keeps the states while a project resource remains' {
        New-Account; Mock Remove-Leftovers { }
        { Start-Down -DiscardData } | Should Throw 'states were kept'
        $script:aws.Objects['restaurant-web-tf-state'] | Should Be 3
    }
    It 'never continues without states while resources exist' {
        New-Account; $script:aws.Buckets = @('restaurant-prod-public-images-1')
        { Start-Down -DiscardData } | Should Throw 'states are gone'; $script:log.Count | Should Be 0
    }
    # The account as it is after a complete teardown: no database, no states, only the monitoring log group.
    function New-EmptyAccount {
        New-Account; $a = $script:aws; $a.Buckets = @('other-project-bucket'); $a.Repos = @('other-repo'); $a.Volumes = @(); $a.Snapshots = @(); $a.Instances = @(); $a.Vpcs = @($a.Vpcs[1])
        $a.Balancers = @($a.Balancers[1]); $a.Databases = @($a.Databases[1]); $a.Clusters = @('other-cluster'); $a.Parameters = @(); $a.Logs = @('/aws/lambda/other', 'RDSOSMetrics'); $a.Keys['key-ours'] = 'PendingDeletion'
    }
    It 'deletes the monitoring log group when the state bucket is already gone' {
        New-EmptyAccount; Start-Down
        $script:log.Count | Should Be 1
        $script:log[0] | Should Match '^aws logs delete-log-group --log-group-name RDSOSMetrics '
        ($script:phrases -join ',') | Should Be 'DELETE-RDSOSMETRICS-123456789012'
        (@($script:aws.Logs) -join ',') | Should Be '/aws/lambda/other'
        Start-Down; $script:phrases.Count | Should Be 0; $script:log.Count | Should Be 1
    }
    It 'keeps the monitoring log group without states with -PlanOnly and without confirmation' {
        New-EmptyAccount; Start-Down -PlanOnly; $script:phrases.Count | Should Be 0; $script:log.Count | Should Be 0
        $script:confirm = $false
        try { Start-Down } finally { $script:confirm = $true }
        $script:phrases.Count | Should Be 1; $script:log.Count | Should Be 0
    }
    It 'keeps the monitoring log group when it is foreign, shared or unproven' {
        $stream = { param($Name, $Db, $Id) New-Item2 @{ Name = $Name; DB = $Db; Id = $Id } }
        $cases = @(
            @('tag of another project', { $script:aws.Tags['RDSOSMetrics'] = 'Other' }),
            @('other databases use it \(other-db\)', { $script:aws.Databases[0].MonitoringInterval = 60 }),
            @('other databases use it \(other-db\)', { $script:aws.Databases[0].PSObject.Properties.Remove('MonitoringInterval') }),
            @('other databases use it \(other-cluster-db\)', { $script:aws.DbClusters = @(New-Item2 @{ DBClusterIdentifier = 'other-cluster-db' }) }),
            @('no log stream', { $script:aws.Streams = @() }),
            @('db-OTHER1 belongs to another database', { $script:aws.Streams += & $stream 'db-OTHER1' 'deleted-foreign-db' 'db-OTHER1' }),
            @('db-FAKE1 belongs to another database', { $script:aws.Streams += & $stream 'db-FAKE1' 'restaurant-prod-postgres' 'db-OURS1' }),
            @('db-EMPTY1 has no entry', { $script:aws.Streams += & $stream 'db-EMPTY1' '' '' }),
            @('db-BROKEN1 has an unreadable entry', { $script:aws.Streams += & $stream 'db-BROKEN1' 'broken' '' }),
            @('custom-stream is not from a known database', { $script:aws.Streams += & $stream 'custom-stream' 'restaurant-prod-postgres' 'custom-stream' })
        )
        foreach ($case in $cases) {
            New-EmptyAccount; & $case[1]; Start-Down
            $script:log.Count | Should Be 0; $script:phrases.Count | Should Be 0
            $item = @(Get-ProjectInventory | Where-Object { $_.Id -ceq 'RDSOSMetrics' })
            $item[0].Class | Should Be 'Review'; $item[0].Detail | Should Match $case[0]
            # The check directly before the deletion gives the same answer.
            Remove-MonitoringLogs; $script:log.Count | Should Be 0
        }
    }
    It 'never deletes the monitoring log group while the own database exists' {
        New-Account; { Remove-MonitoringLogs } | Should Throw 'still used by the database'; $script:log.Count | Should Be 0
    }
    It 'deletes nothing else without states, even next to the monitoring log group' {
        New-EmptyAccount; $script:aws.Logs += '/restaurant/prod/application-security'
        { Start-Down } | Should Throw 'states are gone'; $script:log.Count | Should Be 0; $script:phrases.Count | Should Be 0
    }
    It 'checks the monitoring log group again after the confirmation' {
        New-EmptyAccount
        Mock Confirm-Typed { $script:aws.Streams += New-Item2 @{ Name = 'db-LATE1'; DB = 'new-db'; Id = 'db-LATE1' }; $true } -ParameterFilter { $Phrase -like 'DELETE-RDSOSMETRICS*' -and $script:late }
        $script:late = $true
        try { Start-Down } finally { $script:late = $false }
        $script:log.Count | Should Be 0; $script:aws.Logs -contains 'RDSOSMetrics' | Should Be $true
    }
    # Last: a mock stays active until the end of the block.
    It 'checks the owner again directly before a deletion' {
        New-Account; Mock Assert-InventoryOwners { $script:aws.Tags['restaurant-prod-backend'] = 'Other' }
        { Start-Down -DiscardData } | Should Throw 'ECR repository restaurant-prod-backend belongs to another project'
        ($script:aws.Repos -join ',') | Should Be 'restaurant-prod-backend,other-repo'
        $script:aws.Objects['restaurant-web-tf-state'] | Should Be 3
    }
}

Describe 'Teardown files' {
    It 'removes prevent_destroy only in the private copy' {
        # Only .tf files: the test never touches variable files or states.
        $real = Join-Path $script:RepoRoot 'terraform'
        $source = Join-Path $TestDrive 'repo\terraform'
        foreach ($file in Get-ChildItem $real -Recurse -File -Filter '*.tf' | Where-Object { $_.FullName -notmatch '\\\.terraform\\' }) {
            $target = Join-Path $source $file.FullName.Substring($real.Length + 1)
            New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
            Copy-Item $file.FullName $target
        }
        $RepoRootBefore = $script:RepoRoot; $script:RepoRoot = Join-Path $TestDrive 'repo'
        $hash = { (Get-ChildItem $source -Recurse -File -Filter '*.tf' | Where-Object { $_.FullName -notmatch '\\\.terraform\\' } | Get-FileHash | ForEach-Object { $_.Hash }) -join '' }
        $before = & $hash
        try { $copy = New-TeardownCopy -WorkDirectory (New-Item -ItemType Directory "$TestDrive\copy").FullName } finally { $script:RepoRoot = $RepoRootBefore }
        $text = (Get-ChildItem $copy -Recurse -File -Filter '*.tf' | ForEach-Object { [IO.File]::ReadAllText($_.FullName) }) -join "`n"
        $text | Should Not Match 'prevent_destroy\s*=\s*true'
        $text | Should Match 'prevent_destroy\s*=\s*false'
        (& $hash) | Should Be $before
    }
    It 'accepts only a recent, restored and undamaged backup' {
        $BackupRoot = Join-Path $TestDrive 'tb'
        $name = (Get-Date).AddHours(-2).ToString('yyyyMMddHHmmss')
        New-Item -ItemType Directory "$BackupRoot\$name" | Out-Null
        'a' | Set-Content "$BackupRoot\$name\a.gpg"
        Write-BackupManifest -Directory "$BackupRoot\$name" -Status 'INCOMPLETE'
        { Get-TeardownBackup } | Should Throw 'No verified'
        Write-BackupManifest -Directory "$BackupRoot\$name" -Status 'COMPLETE'
        Get-TeardownBackup | Should Be $name
        'x' | Set-Content "$BackupRoot\$name\a.gpg"
        { Get-TeardownBackup } | Should Throw 'Damaged'
        Rename-Item "$BackupRoot\$name" (Get-Date).AddHours(-25).ToString('yyyyMMddHHmmss')
        { Get-TeardownBackup } | Should Throw 'No verified'
    }
}

Describe 'Teardown state record' {
    $stubs = New-Item -ItemType Directory "$TestDrive\sstubs"
    [IO.File]::WriteAllText("$stubs\aws", "#!/usr/bin/env bash`ncase `"`$3`" in *vault*) printf '%s' `"`$STUB_VAULT`";; *) printf '{`"version`":4,`"serial`":1,`"lineage`":`"x`",`"resources`":[{`"marker`":1}]}';; esac`n")
    function Save-States { param([string]$Case, [string]$Vault)
        $work = (New-Item -ItemType Directory "$TestDrive\sw-$Case").FullName
        $old = $env:PATH; $env:PATH = "$stubs;$env:PATH"
        try {
            Invoke-BackupWorker -WorkDirectory $work -Environment @{ RX_MODE = 'states'; RX_PASSPHRASE = 'correct horse battery staple'; RX_WORK = $work.Replace('\', '/'); STUB_VAULT = $Vault
                RX_DEST = "$TestDrive\sd-$Case".Replace('\', '/'); RX_REPO = "$TestDrive".Replace('\', '/'); RX_REGION = 'us-east-2'; RX_STATE_BUCKET = 'b'; RX_TF_ROOTS = 'environments/prod environments/vault' }
        }
        finally { $env:PATH = $old }
    }
    It 'encrypts all states, also one that is already empty' {
        { Save-States 'ok' '{"version":4,"serial":9,"lineage":"x","resources":[]}' } | Should Not Throw
        $files = @(Get-ChildItem "$TestDrive\sd-ok" -Recurse -File)
        $files.Count | Should Be 2
        @($files | Where-Object { $_.Extension -ne '.gpg' -or [IO.File]::ReadAllText($_.FullName) -match 'marker|lineage' }).Count | Should Be 0
    }
    It 'rejects a damaged state' { { Save-States 'bad' '{"version":4,' } | Should Throw 'exit code' }
}

Describe 'Terraform inputs' {
    $base = Join-Path $TestDrive 'tf'
    function Set-Root { param([string]$Root, [hashtable]$Files)
        $folder = Join-Path $base $Root.Replace('/', '\'); New-Item -ItemType Directory -Force $folder | Out-Null
        foreach ($name in $Files.Keys) { [IO.File]::WriteAllText("$folder\$name", $Files[$name]) } }

    It 'knows the source of every required variable of every root' {
        # A new required variable must be added here and to the files or functions that provide it.
        $expected = @{
            'bootstrap/remote-state'   = 'state_bucket_name'
            'environments/persistent'  = 'aws_region,environment,project_name'
            'environments/prod'        = 'aws_region,eks_admin_cidrs,environment,private_subnets,project_name,public_subnets,vpc_cidr'
            'environments/vault'       = 'aws_region,environment,instance_type,private_ip,project_name,root_volume_size'
            'environments/prod-addons' = ''
        }
        foreach ($root in $script:Settings.TerraformRoots) {
            (@(Get-RequiredVariables -Folder (Join-Path $script:RepoRoot "terraform\$($root.Replace('/', '\'))") | Sort-Object) -join ',') | Should Be $expected[$root]
        }
        # persistent receives the prod files, so it may only require what prod requires.
        $prod = $expected['environments/prod'].Split(',')
        @($expected['environments/persistent'].Split(',') | Where-Object { $prod -notcontains $_ }).Count | Should Be 0
    }
    It 'reads names, not values, and ignores nested names' {
        Set-Root 'n' @{ 'a.tfvars' = "a = 1 # x = 2`r`nsubnets = {`r`n  one = { cidr = `"{`" }`r`n}`r`n# off = 1`r`nsecret = `"s3cret = { # `"`r`nlast = [`r`n  1]`r`n" }
        (@(Get-AssignedVariables "$base\n\a.tfvars") -join ',') | Should Be 'a,subnets,secret,last'
    }
    It 'names every missing variable before Terraform starts' {
        $tf = "variable `"region`" {`n  type = string`n}`nvariable `"cidrs`" {`n  type = list(string)`n}`nvariable `"extra`" {`n  default = 1`n}`n"
        Set-Root 'environments/prod' @{ 'variables.tf' = $tf; 'terraform.tfvars' = 'region = "r"' }
        Mock Invoke-Native { $script:started = $true; '{}' }
        $script:started = $false
        { New-SavedPlan -Root 'environments/prod' -WorkDirectory $TestDrive -Base $base -Quiet } | Should Throw 'environments/prod has no value for: cidrs'
        $script:started | Should Be $false
        [IO.File]::WriteAllText("$TestDrive\more.tfvars.json", '{"cidrs":["8.8.8.8/32"]}')
        { New-SavedPlan -Root 'environments/prod' -WorkDirectory $TestDrive -Base $base -Quiet -ExtraArguments "-var-file=$TestDrive\more.tfvars.json" } | Should Not Throw
    }
}

Describe 'Rebuild state bucket' {
    Mock Write-Host { }
    Mock Invoke-AwsJson {
        $script:calls += "$Arguments"
        $file = @($Arguments | Where-Object { $_ -like 'file://*' })
        if ($file) { $script:sent[$Arguments[1]] = [IO.File]::ReadAllText($file[0].Substring(7)) }
        switch ($Arguments[1]) {
            'list-buckets' { [pscustomobject]@{ Buckets = @($script:existing | ForEach-Object { [pscustomobject]@{ Name = $_ } }) } }
            'get-public-access-block' { [pscustomobject]@{ PublicAccessBlockConfiguration = [pscustomobject]@{ BlockPublicAcls = $true; IgnorePublicAcls = $true; BlockPublicPolicy = $script:private; RestrictPublicBuckets = $true } } }
            'get-bucket-versioning' { [pscustomobject]@{ Status = 'Enabled' } }
        }
    }
    It 'creates it with the controls of the bootstrap configuration' {
        $script:calls = @(); $script:sent = @{}; $script:existing = @(); $script:private = $true
        New-StateBucket -WorkDirectory $TestDrive
        @($script:calls | Where-Object { $_ -match '^s3api create-bucket .*restaurant-web-tf-state.*BucketOwnerEnforced' }).Count | Should Be 1
        $script:sent['put-public-access-block'] | Should Not Match 'false'
        $script:sent['put-bucket-policy'] | Should Match '"aws:SecureTransport":"false"'
        ($script:sent['put-bucket-policy'] | ConvertFrom-Json).Statement[0].Effect | Should Be 'Deny'
        $script:sent['put-bucket-encryption'] | Should Match 'AES256'
        $script:sent['put-bucket-versioning'] | Should Match 'Enabled'
        $script:sent['put-bucket-lifecycle-configuration'] | Should Match '"NoncurrentDays":30'
        foreach ($text in $script:sent.Values) { $text | Should Not Match 'System\.Collections' }
    }
    It 'continues with an existing bucket and stops when it is not private' {
        $script:calls = @(); $script:existing = @('restaurant-web-tf-state'); $script:private = $false
        { New-StateBucket -WorkDirectory $TestDrive } | Should Throw 'not private'
        ($script:calls -join ' ') | Should Not Match 'create-bucket'
    }
}

Describe 'Rebuild storage' {
    $stubs = (New-Item -ItemType Directory "$TestDrive\rstubs").FullName
    $programs = @{
        aws    = @'
printf '%s\n' "aws $*" >> "$STUB_LOG"
case "$*" in
  *list-objects-v2*) printf '%b' "${STUB_EXISTING:-}";;
  *list-images*) printf '%b' "${STUB_TAGS:-}";;
  *'s3 cp '*) cmp -s object.tmp "$STUB_PLAIN" && echo "content ok" >> "$STUB_LOG";;
  *) printf token;;
esac
'@
        docker = @'
printf '%s\n' "docker $*" >> "$STUB_LOG"
case "$1" in context) echo npipe;; login) cat >/dev/null;; load) cat >/dev/null; printf 'Loaded image ID: sha256:abc\r\n';; esac
'@
    }
    foreach ($name in $programs.Keys) { [IO.File]::WriteAllText("$stubs\$name", "#!/usr/bin/env bash`n" + $programs[$name].Replace("`r`n", "`n") + "`n") }
    $plain = "$TestDrive\plain.webp"
    [IO.File]::WriteAllBytes($plain, [byte[]](0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 0, 13, 10, 0xFF))
    [IO.File]::WriteAllText("$TestDrive\not-image", '<html>1234567890')

    function Set-Backup { param([string]$Case, [string]$Source, [string]$Index)
        $folder = (New-Item -ItemType Directory -Force "$TestDrive\b-$Case\s3", "$TestDrive\b-$Case\images")[0].Parent.FullName
        [IO.File]::WriteAllText("$folder\index", $Index)
        $script = 'set -e; cd "$1"; enc() { gpg --batch --quiet --homedir "$2" --pinentry-mode loopback --passphrase "correct horse battery staple" --symmetric --output "$3" "$1"; }; mkdir -p h; h=$(cygpath -u "$1/h"); enc "$2" "$h" s3/00001.gpg; enc index "$h" s3/index.tsv.gpg; for i in frontend backend migration; do enc index "$h" images/$i.tar.gpg; done; gpgconf --homedir "$h" --kill all'
        $file = "$folder\make.sh"; [IO.File]::WriteAllText($file, $script)
        & $script:Settings.GitBash $file.Replace('\', '/') $folder.Replace('\', '/') $Source.Replace('\', '/') 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'test backup failed' }
        return $folder
    }
    function Start-Restore { param([string]$Case, [string]$Folder, [string]$Existing = '', [string]$Tags = '', [string]$Images = 'true')
        $work = (New-Item -ItemType Directory "$TestDrive\rw-$Case").FullName
        $script:restoreLog = "$TestDrive\log-$Case"; '' | Set-Content $script:restoreLog
        $old = $env:PATH; $env:PATH = "$stubs;$env:PATH"
        try {
            Invoke-BackupWorker -WorkDirectory $work -Environment @{ RX_MODE = 'restore-storage'; RX_RESTORE_DATA = 'true'; RX_RESTORE_IMAGES = $Images; RX_PASSPHRASE = 'correct horse battery staple'; RX_WORK = $work.Replace('\', '/'); RX_DEST = $Folder.Replace('\', '/'); RX_REGION = 'us-east-2'
                RX_PUBLIC_BUCKET = 'new-public'; RX_PRIVATE_BUCKET = 'new-private'; RX_REGISTRY = 'registry'; RX_RELEASE = 'rel'; STUB_LOG = $script:restoreLog.Replace('\', '/'); STUB_PLAIN = $plain.Replace('\', '/'); STUB_EXISTING = $Existing; STUB_TAGS = $Tags }
        }
        finally { $env:PATH = $old }
    }
    $index = "s3/00001.gpg`trestaurant-prod-public-images-1-us-east-2`tdishes/a b.webp`t16`n"
    $good = Set-Backup 'good' $plain $index

    It 'restores objects with their type into the new bucket and pushes the three images' {
        Start-Restore 'a' $good
        $text = [IO.File]::ReadAllText($script:restoreLog)
        $text | Should Match 's3://new-public/dishes/a b\.webp .*--content-type image/webp --cache-control public, max-age=31536000, immutable'
        $text | Should Match 'content ok'
        foreach ($name in 'restaurant-prod-frontend:app-rel', 'restaurant-prod-backend:app-rel', 'restaurant-prod-backend:migration-rel') { $text | Should Match "push --quiet registry/$name" }
        @(Get-ChildItem "$TestDrive\rw-a" -Recurse -File | Where-Object { $_.Name -match '^object\.tmp$|^restore-index' }).Count | Should Be 0
    }
    It 'restores the pictures without the older container images unless they are requested' {
        Start-Restore 'n' $good -Images 'false'
        $text = [IO.File]::ReadAllText($script:restoreLog)
        $text | Should Match 's3://new-public/'; $text | Should Not Match 'docker|get-login-password'
    }
    It 'changes nothing when everything is already there' {
        Start-Restore 'b' $good -Existing 'dishes/a b.webp\t16\r\n' -Tags 'app-rel\r\nmigration-rel\r\n'
        [IO.File]::ReadAllText($script:restoreLog) | Should Not Match 's3 cp|docker push'
    }
    It 'never overwrites a different object' {
        { Start-Restore 'c' $good -Existing 'dishes/a b.webp\t99\r\n' } | Should Throw 'exit code'
        [IO.File]::ReadAllText($script:restoreLog) | Should Not Match 's3 cp|docker push'
    }
    It 'rejects content that is not an image' {
        $bad = Set-Backup 'bad' "$TestDrive\not-image" $index
        { Start-Restore 'd' $bad } | Should Throw 'exit code'
        [IO.File]::ReadAllText($script:restoreLog) | Should Not Match 's3 cp'
    }
    It 'requires an intact backup and uses the digests of the new registry' {
        $BackupRoot = $TestDrive; $folder = "$TestDrive\20270102000000"
        New-Item -ItemType Directory $folder | Out-Null; 'a' | Set-Content "$folder\a.gpg"
        $release = [pscustomobject]@{ Release = ('a' * 40) + '-1-1'; Images = @{} }
        Mock Invoke-BackupWorker { $script:restoreEnvironment = $Environment }
        Mock Invoke-AwsJson { if ($Arguments[0] -eq 'sts') { [pscustomobject]@{ Account = '123456789012' } } else { [pscustomobject]@{ imageDetails = @([pscustomobject]@{ imageDigest = 'sha256:' + ('b' * 64) }) } } }
        Write-BackupManifest -Directory $folder -Status 'INCOMPLETE' -Release $release
        { Restore-OfflineStorage -BackupName '20270102000000' -Passphrase 'x' -WorkDirectory $TestDrive } | Should Throw 'not complete'
        Write-BackupManifest -Directory $folder -Status 'COMPLETE' -Release $release
        $name = Restore-OfflineStorage -BackupName '20270102000000' -Passphrase 'x' -WorkDirectory $TestDrive
        $name | Should Be (('a' * 40) + '-1-1'); $script:restoreEnvironment.RX_RESTORE_IMAGES | Should Be 'false'
        Restore-OfflineStorage -BackupName '20270102000000' -Passphrase 'x' -WorkDirectory $TestDrive -RestoreImages | Out-Null
        $script:restoreEnvironment.RX_RESTORE_IMAGES | Should Be 'true'
        (Get-RegistryImages -Name $name -Account '123456789012')['migration'] | Should Be ("123456789012.dkr.ecr.us-east-2.amazonaws.com/restaurant-prod-backend@sha256:" + ('b' * 64))
        $script:restoreEnvironment.RX_PRIVATE_BUCKET | Should Be 'restaurant-prod-private-images-123456789012-us-east-2'
        'x' | Set-Content "$folder\a.gpg"
        { Restore-OfflineStorage -BackupName '20270102000000' -Passphrase 'x' -WorkDirectory $TestDrive } | Should Throw 'Damaged'
    }
}

Describe 'Rebuild' {
    $account = '123456789012'
    $script:Settings.RebuildRecord = Join-Path $TestDrive 'state\rebuild.json'
    $script:Settings.ClientFolder = Join-Path $TestDrive 'client'
    $script:client = @{}
    Mock Set-UserVariable { $script:client[$Name] = $Value }
    $tfRoots = 'bootstrap/remote-state', 'environments/persistent', 'environments/prod', 'environments/vault', 'environments/prod-addons'
    $script:outputs = @{
        'prod'  = @{ api_gateway_url = 'https://new123.execute-api.us-east-2.amazonaws.com'; rds_address = 'restaurant-prod-postgres.new.us-east-2.rds.amazonaws.com'; rds_master_secret_arn = "arn:aws:secretsmanager:us-east-2:${account}:secret:rds!db-1"
            eks_oidc_issuer = 'https://oidc.eks.us-east-2.amazonaws.com/id/ABC123'; frontend_target_group_arn = "arn:aws:elasticloadbalancing:us-east-2:${account}:targetgroup/restaurant-prod-frontend/1"
            public_images_bucket_name = "restaurant-prod-public-images-$account-us-east-2"; private_images_bucket_name = "restaurant-prod-private-images-$account-us-east-2"
            security_alerts_queue_url = 'https://sqs.us-east-2.amazonaws.com/139172076745/restaurant-prod-security-alerts'; cd_lambda_function_name = 'restaurant-prod-eks-deploy' }
        'vault' = @{ vault_instance_id = 'i-0abc'; vault_private_ip = '10.0.12.77' }
    }
    function Get-LiveCidrs { @(($script:appliedAdmin | ConvertFrom-Json).eks_admin_cidrs) }
    function New-World {
        $script:appliedAdmin = '{"eks_admin_cidrs":[]}'; $script:targeted = $false; $script:extraChanges = @(); $script:addonsChange = $null; $script:beforeApply = $null; $script:beforeKubectl = $null; $script:apiDown = $false; $script:privateAccess = $true
        $script:built = @(); $script:log = @(); $script:shown = @(); $script:published = @(); $script:workers = @(); $script:parameters = @(); $script:monitoring = ''
        $script:failAnsible = $false; $script:badPlan = $false; $script:vaultStatus = 'open'; $script:confirm = $true
        $script:commit = 'c' * 40; $script:localChanges = @(); $script:failStep = ''; $script:localIds = @{}; $script:registry = @{}; $script:podChange = $null; $script:phrase = ''
        $script:secretTexts = @('correct horse battery staple', 'tskey-auth-marker-1', 'master-password-marker', 'session-secret-marker', 'ghp_githubtokenmarker1234')
        if (Test-Path $script:Settings.RebuildRecord) { Remove-Item $script:Settings.RebuildRecord -Confirm:$false }
        $script:BackupRoot = Join-Path $TestDrive ([Guid]::NewGuid().ToString('N'))
        $folder = "$script:BackupRoot\20270101000000"; New-Item -ItemType Directory $folder | Out-Null; 'a' | Set-Content "$folder\a.gpg"
        Write-BackupManifest -Directory $folder -Status 'COMPLETE' -Release ([pscustomobject]@{ Release = ('a' * 40) + '-1-1'; Images = @{} })
    }
    Mock Write-Host { $script:shown += [string]$Object }
    Mock Write-Warning { $script:shown += $Message }
    Mock Start-Sleep { }
    Mock Protect-Directory { }
    Mock Assert-CleanTerraformEnvironment { }
    Mock Assert-RootInputs { }
    Mock Invoke-Verify { $script:log += 'verify' }
    # The real discovery runs; ipify is down, so every run also uses the fallback.
    $script:ownIp = '8.8.8.8'
    Mock Get-IpFromSource { if ($Uri -match 'ipify') { throw 'exit code 35' }; $script:ownIp }
    Mock Get-ApprovedAdminCidrs { }
    Mock New-StateBucket { $script:log += 'state bucket' }
    Mock Get-ProjectInventory { if ($script:built.Count -gt 0) { [pscustomobject]@{ Class = 'Billable'; Type = 'x'; Id = 'y'; Detail = '' } } }
    Mock Confirm-Typed { $script:phrase = $Phrase; $script:confirm }
    Mock Start-DatabaseTunnel { $script:log += "tunnel ${DatabaseHost}:$RemotePort"; 'tunnel' }
    Mock Stop-DatabaseTunnel { if ($Process) { $script:log += 'tunnel closed' } }
    Mock Read-Host {
        $text = if ($Prompt -match 'Tailscale') { 'tskey-auth-marker-1' } elseif ($Prompt -match '^GitHub token') { $script:log += 'question token'; 'ghp_githubtokenmarker1234' } elseif ($Prompt -notmatch '^Passphrase of backup \d{14}$') { throw "Unexpected question: $Prompt" } else { 'correct horse battery staple' }
        ConvertTo-SecureString $text -AsPlainText -Force
    }
    Mock Invoke-RestMethod { $script:health = $Uri; [pscustomobject]@{ status = 'ok'; database = 'up' } }
    Mock Invoke-BackupWorker {
        $e = $Environment
        if ($Script -eq 'build-release.sh') {
            $script:log += "release $($e.RX_MODE) $($e['RX_STEPS'])".Trim(); $script:releaseToken = $e['RX_NPM_TOKEN']
            if ($e.RX_MODE -eq 'build') {
                if ($script:failStep -and $e.RX_STEPS -match $script:failStep) { throw 'build-release.sh failed with exit code 1.' }
                if ($e.RX_STEPS -match 'images') { foreach ($c in 'backend', 'frontend', 'migration') { $script:localIds[$c] = 'sha256:' + [Guid]::NewGuid().ToString('N') * 2 } }
                [IO.File]::WriteAllLines("$($e.RX_WORK)/image-ids", [string[]]@($script:localIds.Keys | ForEach-Object { "$_=$($script:localIds[$_])" }))
            }
            else {
                if ($script:failStep -eq 'push') { throw 'build-release.sh failed with exit code 1.' }
                $lines = @(foreach ($pair in $e.RX_IMAGE_IDS.Split(' ')) { $c, $id = $pair.Split('='); $script:registry["$(if ($c -eq 'migration') { 'migration' } else { "$c/app" })-$($e.RX_RELEASE)"] = $id; $pair })
                [IO.File]::WriteAllLines("$($e.RX_WORK)/pushed-digests", [string[]]$lines)
            }
            return
        }
        $script:workers += , $e.Clone(); $script:log += "worker $($e.RX_MODE) $($e['RX_VAULT_TASK'])".Trim()
        if ($e['RX_VAULT_TASK'] -eq 'check') { [IO.File]::WriteAllText($e.RX_STATUS_FILE, $script:vaultStatus) }
        if ($e['RX_VAULT_TASK'] -eq 'setup') { $script:vaultStatus = 'complete' }
        if ($e['RX_ADDRESS_FILE'] -and $script:vaultStatus -eq 'complete') { [IO.File]::WriteAllText($e.RX_ADDRESS_FILE, '100.64.1.2') }
        foreach ($name in 'RX_ROTATOR_PASSWORD', 'RX_MIGRATOR_PASSWORD') { if ($e[$name]) { $script:secretTexts += $e[$name] } }
    }
    Mock Invoke-Native {
        $line = "$Command $($Arguments -join ' ')"; $script:log += $line; $script:lastLine = $line
        if ($Command -eq 'terraform' -and $Arguments[0] -match '^-chdir=.*terraform\\(.+)$') {
            $root = $Matches[1].Replace('\', '/')
            switch ($Arguments[1]) {
                'plan' { if ($root -match 'prod$') { $script:adminFile = [IO.File]::ReadAllText(($Arguments -match '^-var-file=')[0].Substring(10)); $script:targeted = $line -match '-target=module\.eks\.aws_eks_cluster\.main' } }
                'show' {
                    if ($root -match 'prod$' -and $script:targeted) {
                        $cluster = @{ address = 'module.eks.aws_eks_cluster.main'; change = @{ actions = @('update'); before = (New-ClusterValues (Get-LiveCidrs)); after = (New-ClusterValues @(($script:adminFile | ConvertFrom-Json).eks_admin_cidrs)) } }
                        return (@{ resource_changes = @($cluster) + $script:extraChanges } | ConvertTo-Json -Depth 20)
                    }
                    if ($root -match 'addons' -and $script:addonsChange) { return (@{ resource_changes = @($script:addonsChange) } | ConvertTo-Json -Depth 6) }
                    $actions = if ($script:badPlan) { 'delete', 'create' } elseif ($root -match 'prod$' -and $script:built -contains $root -and $script:adminFile -cne $script:appliedAdmin) { , 'update' } elseif ($script:built -contains $root) { , 'no-op' } else { , 'create' }
                    $change = @{ actions = @($actions) }
                    if ($root -match 'bootstrap' -and -not $script:badPlan -and $script:built -notcontains $root) { $change = @{ actions = @('no-op'); importing = @{ id = 'b' } } }
                    return (@{ resource_changes = @(@{ address = 'a.b'; change = $change }) } | ConvertTo-Json -Depth 6)
                }
                'apply' {
                    if ($script:beforeApply) { & $script:beforeApply $root }
                    if (-not $script:targeted -or $root -notmatch 'prod$') { $script:built += $root }
                    if ($root -match 'prod$') { $script:appliedAdmin = $script:adminFile } }
                'output' { $h = @{}; $o = $script:outputs[($root -replace '^.*/', '')]; foreach ($k in $o.Keys) { $h[$k] = @{ value = $o[$k] } }; return ($h | ConvertTo-Json -Depth 4) }
            }
            return
        }
        if ($Command -eq 'git') {
            if ($line -match ' ls-remote ') { return "$($script:commit)`trefs/heads/main" }
            if ($line -match ' log ') { return '2027-01-02T10:00:00+05:00 feat: newest' }
            if ($line -match ' diff ') { return $script:localChanges }
            return
        }
        if ($line -match '^docker image ls .*restaurant-ci:(\w+)$') { return $script:localIds[$Matches[1]] }
        if ($Command -eq 'wsl.exe') {
            $linux = $Arguments[-1]
            if ($linux -match 'get-caller-identity') { return $script:linuxAccount }
            if ($linux -match 'cat ~/\.restonex-vault-pki/(\d{14})/ca\.key') { return "-----BEGIN ENCRYPTED PRIVATE KEY-----`nkey-$($Matches[1])" }
            if ($linux -match 'cat ~/\.restonex-vault-pki/(\d{14})/ca\.crt') { return "-----BEGIN CERTIFICATE-----`nvault-$($Matches[1])" }
            if ($linux -match 'vault\.yml') {
                $script:ansibleKey = $script:parameters -join ','; $script:ansibleSecret = $env:VAULT_CA_PASSPHRASE; $script:wslNames = $env:WSLENV
                $script:secretTexts += $env:VAULT_CA_PASSPHRASE; $script:caBootstrap = $env:VAULT_CA_BOOTSTRAP
                if ($script:failAnsible) { throw 'wsl.exe failed' }
            }
            return
        }
        if ($Command -match 'curl') { return "-----BEGIN CERTIFICATE-----`nrds" }
        if ($line -match '^kubectl --context') {
            # Like the real endpoint: only the allowed address gets an answer.
            if ($script:beforeKubectl) { & $script:beforeKubectl $line }
            if ($script:apiDown -or @(Get-LiveCidrs) -notcontains "$($script:ownIp)/32") { throw 'kubectl --context failed with exit code 1.' }
            if ($line -match '/readyz$') { return 'ok' }
        }
        if ($Command -eq 'kubectl' -and $Arguments -contains 'apply') { $script:published += [IO.File]::ReadAllText($Arguments[-1]); return }
        if ($line -match '^docker ps') { return $script:running }
        if ($line -match 'export:credentials') { return "log line`n[{`"id`":`"c1`",`"name`":`"AWS account`",`"type`":`"aws`",`"data`":`"U2Fs`"},{`"id`":`"c2`",`"name`":`"m`",`"type`":`"smtp`",`"data`":`"x`"}]" }
    }
    Mock Invoke-KubectlJson {
        if ($Arguments[1] -eq 'deployment') { return ('{"spec":{"replicas":2}}' | ConvertFrom-Json) }
        if ($Arguments[1] -eq 'pods') {
            $c = $Arguments[3] -replace '^app=restaurant-'
            $image = [regex]::Match(($script:published -join "`n"), "(?s).*image: (\S+/restaurant-prod-$c@sha256:\S+)(?=.*)").Groups[1].Value
            if ($c -eq 'backend') { $image = @([regex]::Matches(($script:published -join "`n"), '(?m)^\s+- name: backend\s+image: (\S+)') | ForEach-Object { $_.Groups[1].Value })[-1] }
            $pods = @(1, 2 | ForEach-Object { "{`"metadata`":{`"name`":`"$c-$_`"},`"spec`":{`"containers`":[{`"name`":`"$c`",`"image`":`"$image`"}]},`"status`":{`"containerStatuses`":[{`"name`":`"$c`",`"imageID`":`"$image`",`"ready`":true}]}}" | ConvertFrom-Json })
            if ($script:podChange) { $pods = @(& $script:podChange $c $pods) }
            return [pscustomobject]@{ items = $pods }
        }
        [pscustomobject]@{ status = [pscustomobject]@{ conditions = @([pscustomobject]@{ type = $script:jobResult; status = 'True' }) } }
    }
    Mock Invoke-AwsJson {
        $script:log += "aws $($Arguments -join ' ')"
        $r = switch ("$($Arguments[0]) $($Arguments[1])") {
            'eks describe-cluster' { @{ cluster = [pscustomobject]@{ resourcesVpcConfig = [pscustomobject]@{ endpointPrivateAccess = $script:privateAccess; publicAccessCidrs = @(Get-LiveCidrs) } } } }
            'sts get-caller-identity' { @{ Account = '123456789012' } }
            'sts assume-role' { @{ Credentials = [pscustomobject]@{ AccessKeyId = 'id'; SecretAccessKey = 'session-secret-marker'; SessionToken = 't' } } }
            'ssm describe-instance-information' { @{ InstanceInformationList = @([pscustomobject]@{ PingStatus = 'Online' }) } }
            'ssm put-parameter' { $v = [IO.File]::ReadAllText($Arguments[3].Substring(7)) | ConvertFrom-Json; $script:parameters = @($v.Name); $script:parameterType = $v.Type; @{} }
            'ssm describe-parameters' { @{ Parameters = @($script:parameters | ForEach-Object { [pscustomobject]@{ Name = $_ } }) } }
            'ssm delete-parameter' { $script:parameters = @(); @{} }
            'secretsmanager get-secret-value' { @{ SecretString = '{"username":"restaurant_admin","password":"master-password-marker"}' } }
            'ecr describe-images' {
                $tag = ($Arguments -match '^imageTag=')[0].Substring(9); $repository = ($Arguments -match '^restaurant-prod-')[0] -replace '^restaurant-prod-'
                if ($tag -match '-1-1$') { $digest = 'sha256:' + ('b' * 64) } else { $digest = $script:registry[$(if ($tag -match '^migration') { $tag } else { "$repository/$tag" })]; if (-not $digest) { throw 'aws ecr failed with exit code 254.' } }
                @{ imageDetails = @([pscustomobject]@{ imageDigest = $digest }) }
            }
            'apigatewayv2 get-apis' { @{ Items = @([pscustomobject]@{ Name = 'restaurant-prod-api'; ApiEndpoint = 'https://new123.execute-api.us-east-2.amazonaws.com' }) } }
            'lambda invoke' { [IO.File]::WriteAllText(($Arguments -match 'preflight-answer')[0], "{`"status`":`"$script:lambda`"}"); @{ StatusCode = 200 } }
            default { @{} }
        }
        [pscustomobject]$r
    }
    function docker { $script:monitoring = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(@($input) -join '')); $script:dockerLine = $args -join ' '; $global:LASTEXITCODE = $script:n8nExit }
    $script:n8nExit = 0
    function kubectl { $script:log += "console kubectl $($args -join ' ')"; $global:LASTEXITCODE = 0 }
    $script:linuxAccount = $account; $script:running = 'restaurant-n8n'; $script:jobResult = 'Complete'; $script:lambda = 'CD-PREFLIGHT-PASS'
    function Start-Up { param([switch]$EmptyDatabase, [switch]$UseBackupImages, [string]$Name) $BackupRoot = $script:BackupRoot; Invoke-Up -Name $Name -EmptyDatabase:$EmptyDatabase -UseBackupImages:$UseBackupImages }
    function Get-Shown { $script:shown -join "`n" }
    $site = 'https://new123.execute-api.us-east-2.amazonaws.com'
    # The last lines: closing line, address, state.
    function Assert-End { param([string]$State) $script:shown[-1] | Should Match '^={78}$'; $script:shown[-2] | Should Be "  WEBSITE:   $site"; $script:shown[-3] | Should Match "^  State:     $State" }
    function Get-Log { $script:log -join "`n" }

    New-World
    It 'builds everything in the right order with one command' {
        Start-Up
        ($script:built -join ',') | Should Be ($tfRoots -join ',')
        Get-Log | Should Match ('(?s)worker check-backup.*git .* archive .*release build images scan backend frontend sast dast.*state bucket.*bootstrap.*apply.*update-kubeconfig.*prod-addons.*apply.*put-parameter.*playbooks/vault\.yml.*delete-parameter.*tunnel 127\.0\.0\.1:8200.*' +
            'worker vault-setup check.*get-secret-value.*rds\.amazonaws\.com:\d+.*worker provision-database.*worker vault-setup setup.*tunnel closed.*worker restore-storage.*release push.*logs job/restaurant-db-preflight.*logs job/restaurant-db-migrate.*rollout status.*lambda invoke.*verify')
        $script:adminFile | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'
        $script:health | Should Be 'https://new123.execute-api.us-east-2.amazonaws.com/api/v1/health'
        Get-Shown | Should Match '(?m)^RESTONEX-UP-PASS$'; Assert-End 'online$'
    }
    It 'deploys only newly discovered addresses and images' {
        $all = $script:published -join "`n"
        foreach ($text in 'https://new123.execute-api.us-east-2.amazonaws.com', 'https://10.0.12.77:8200', 'restaurant-prod-postgres.new.us-east-2.rds.amazonaws.com', 'targetgroup/restaurant-prod-frontend/1', "restaurant-prod-frontend@$($script:localIds['frontend'])", "restaurant-prod-backend@$($script:localIds['backend'])", "restaurant-prod-backend@$($script:localIds['migration'])", '- restored') { $all.Contains($text) | Should Be $true }
        $all | Should Not Match 'RESTONEX_|iwthnw77qj|crs6844yiw68|10\.0\.11\.50|139172076745'
    }
    It 'passes fresh, different passwords only to the database and Vault steps' {
        $database = $script:workers | Where-Object { $_.RX_MODE -eq 'provision-database' }; $setup = $script:workers | Where-Object { $_['RX_VAULT_TASK'] -eq 'setup' }
        $database.RX_MIGRATOR_PASSWORD | Should Match '^[0-9a-f]{48}$'
        $database.RX_MIGRATOR_PASSWORD | Should Be $setup.RX_MIGRATOR_PASSWORD
        $database.RX_ROTATOR_PASSWORD | Should Not Be $database.RX_MIGRATOR_PASSWORD
        $setup.ContainsKey('RX_ADMIN_PASSWORD') | Should Be $false
        $setup.RX_ISSUER | Should Be 'https://oidc.eks.us-east-2.amazonaws.com/id/ABC123'
    }
    It 'never shows a secret, puts it on a command line or leaves it on disk' {
        $files = @(Get-ChildItem $script:BackupRoot, (Split-Path $script:Settings.RebuildRecord) -Recurse -File | ForEach-Object { [IO.File]::ReadAllText($_.FullName) }) -join "`n"
        foreach ($secret in $script:secretTexts) { (Get-Log).Contains($secret) | Should Be $false; ($script:shown -join "`n").Contains($secret) | Should Be $false; $files.Contains($secret) | Should Be $false; ($script:published -join "`n").Contains($secret) | Should Be $false }
        $script:parameterType | Should Be 'SecureString'; $script:ansibleKey | Should Be '/restaurant/prod/vault/tailscale-auth-key'; $script:parameters.Count | Should Be 0
        $script:ansibleSecret | Should Match '^[0-9a-f]{48}$'; $script:wslNames | Should Match 'VAULT_CA_PASSPHRASE'
        [Environment]::GetEnvironmentVariable('VAULT_CA_PASSPHRASE') | Should BeNullOrEmpty
    }
    It 'renews only the AWS access of n8n through standard input' {
        $credential = @($script:monitoring | ConvertFrom-Json)[0]
        $credential.id | Should Be 'c1'; $credential.name | Should Be 'AWS account'; $credential.data.temporaryCredentials | Should Be $true
        $script:dockerLine | Should Not Match 'session-secret-marker'
    }
    It 'changes no infrastructure when it runs again' {
        $script:log = @(); Start-Up
        Get-Log | Should Not Match '(?m)^terraform \S+ apply|vault\.yml|provision-database|put-parameter|^release |archive|question token'
    }
    It 'continues after an interrupted server setup and never keeps the network key' {
        New-World; $script:failAnsible = $true
        { Start-Up } | Should Throw 'wsl.exe failed'
        $script:parameters.Count | Should Be 0
        $script:failAnsible = $false; $script:log = @(); Start-Up
        Get-Log | Should Match 'vault\.yml'; Get-Log | Should Not Match '(?m)^terraform \S+ apply'
    }
    It 'refuses resources that it did not create' {
        New-World; $script:built = @('environments/prod')
        { Start-Up } | Should Throw 'did not create'; Get-Log | Should Not Match 'apply|worker|state bucket'
    }
    It 'refuses a plan that removes or replaces a resource' {
        New-World; $script:badPlan = $true
        { Start-Up } | Should Throw 'would remove or replace'; Get-Log | Should Not Match '(?m)^terraform \S+ apply'
    }
    It 'changes nothing without confirmation, backup or the same account' {
        New-World; $script:confirm = $false; Start-Up; Get-Log | Should Not Match 'apply|worker|state bucket'; Test-Path $script:Settings.RebuildRecord | Should Be $false
        New-World; 'x' | Set-Content "$script:BackupRoot\20270101000000\a.gpg"; { Start-Up } | Should Throw 'Damaged'
        New-World; Remove-Item "$script:BackupRoot\20270101000000" -Recurse -Confirm:$false; { Start-Up } | Should Throw 'No verified offline backup'
        New-World; $script:linuxAccount = '999999999999'; try { { Start-Up } | Should Throw 'another account' } finally { $script:linuxAccount = '123456789012' }
    }
    It 'creates the tables and the first owner only for an empty database' {
        New-World; Start-Up -EmptyDatabase
        ($script:published -join "`n") | Should Match '(?s)- preflight\s+- empty.*- deploy\s+- empty'
        Get-Log | Should Match 'console kubectl .*exec -it restaurant-owner-bootstrap .*owner-bootstrap\.mjs'
        ($script:workers | Where-Object { $_.RX_MODE -eq 'restore-storage' }).RX_RESTORE_DATA | Should Be 'false'
        $script:log = @(); $script:published = @(); Start-Up
        Get-Log | Should Not Match 'console kubectl'
    }
    It 'stops when a job or the deployment check fails' {
        New-World; $script:jobResult = 'Failed'; try { { Start-Up } | Should Throw 'did not succeed' } finally { $script:jobResult = 'Complete' }
        $script:lambda = 'x'; try { { Start-Up } | Should Throw 'pipeline check failed' } finally { $script:lambda = 'CD-PREFLIGHT-PASS' }
    }
    It 'warns when n8n does not run and rejects unexpected Terraform values' {
        New-World; $script:running = @(); try { Start-Up } finally { $script:running = 'restaurant-n8n' }
        ($script:shown -join ' ') | Should Match 'restaurant-n8n is not running'
        $old = $script:outputs.vault.vault_private_ip; $script:outputs.vault.vault_private_ip = '8.8.8.8'
        try { { Get-RuntimeValues } | Should Throw 'VaultAddress' } finally { $script:outputs.vault.vault_private_ip = $old }
    }
    function Get-CaFolders { @([regex]::Matches((Get-Log), 'VAULT_CA_DIR=\$HOME/\.restonex-vault-pki/(\d{14}) && test ! -e \$VAULT_CA_DIR') | ForEach-Object { $_.Groups[1].Value }) }
    It 'creates a new certificate authority and never touches or asks for an older one' {
        New-World; Start-Up
        $id = Get-CaFolders; @($id).Count | Should Be 1
        $script:caBootstrap | Should Be 'true'
        Get-Log | Should Not Match '\.restaurant-vault-pki'
        ($script:published -join "`n").Contains("vault-$id") | Should Be $true
        $saved = $script:workers | Where-Object { $_.RX_MODE -eq 'save-vault-ca' }
        $saved.RX_CA_PASSPHRASE | Should Be $script:ansibleSecret; $saved.RX_CA_KEY | Should Match "ENCRYPTED PRIVATE KEY-----`nkey-$id"
        $saved.RX_DEST | Should Match '-rebuild$'
        (Get-Content $script:Settings.RebuildRecord -Raw | ConvertFrom-Json).VaultCa | Should Be $id
    }
    It 'points the Vault client to the new server without changing the file of an older one' {
        $old = Join-Path $script:Settings.ClientFolder 'vault-ca-20200101000000.crt'; 'old' | Set-Content $old
        New-World; $script:client = @{}; Start-Up
        $id = Get-CaFolders
        $script:client['VAULT_ADDR'] | Should Be 'https://100.64.1.2:8200'
        $script:client['VAULT_CACERT'] | Should Be (Join-Path $script:Settings.ClientFolder "vault-ca-$id.crt")
        [IO.File]::ReadAllText($script:client['VAULT_CACERT']) | Should Match "vault-$id"
        (Get-Content $old) | Should Be 'old'
    }
    It 'uses another new certificate authority after an interruption and keeps the finished one' {
        New-World; $script:failAnsible = $true; $script:client = @{}; { Start-Up } | Should Throw
        $first = Get-CaFolders; $firstSecret = $script:ansibleSecret; $script:client.Count | Should Be 0
        [Threading.Thread]::Sleep(1100)
        $script:failAnsible = $false; $script:log = @(); Start-Up
        $second = Get-CaFolders; $second | Should Not Be $first; $script:ansibleSecret | Should Not Be $firstSecret
        $script:log = @(); $script:published = @(); Start-Up
        @(Get-CaFolders).Count | Should Be 0
        ($script:published -join "`n").Contains("vault-$second") | Should Be $true
    }
    It 'has no path of the older certificate authority in the rebuild code' {
        $files = Get-ChildItem (Join-Path $script:RepoRoot 'ansible'), (Join-Path $script:RepoRoot 'kubernetes'), (Join-Path $script:RepoRoot 'scripts\lib') -Recurse -File
        @($files | Where-Object { [IO.File]::ReadAllText($_.FullName).Contains('restaurant-vault-pki') }).Count | Should Be 0
    }
    It 'discovers the address again for every new rebuild' {
        try {
            New-World; $script:ownIp = '8.8.8.8'; Start-Up
            $script:adminFile | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'
            New-World; $script:ownIp = '1.1.1.1'; Start-Up
            $script:adminFile | Should Be '{"eks_admin_cidrs":["1.1.1.1/32"]}'
            ($script:shown -join ' ') | Should Match 'only 1\.1\.1\.1/32'
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
    It 'replaces the address when it changed before an interrupted rebuild continues' {
        try {
            New-World; $script:failAnsible = $true; { Start-Up } | Should Throw
            $script:appliedAdmin | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'
            [IO.File]::ReadAllText($script:Settings.RebuildRecord) | Should Not Match '8\.8\.8\.8'
            $script:failAnsible = $false; $script:ownIp = '1.1.1.1'; Start-Up
            $script:appliedAdmin | Should Be '{"eks_admin_cidrs":["1.1.1.1/32"]}'
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
    # The address changes at a chosen moment of a running rebuild.
    It 'repairs the access when the address changes during any stage and recreates nothing' {
        $moments = @(
            @('before the controller', { $script:beforeApply = { param($r) if ($r -eq 'environments/vault') { $script:ownIp = '1.1.1.1' } } }),
            @('during the controller', { $script:beforeApply = { param($r) if ($r -match 'addons' -and $script:ownIp -ne '1.1.1.1') { $script:ownIp = '1.1.1.1'; throw 'i/o timeout' } } }),
            @('during a manifest', { $script:beforeKubectl = { param($l) if ($l -match ' apply ') { $script:ownIp = '1.1.1.1' } } }),
            @('during the rollout', { $script:beforeKubectl = { param($l) if ($l -match 'rollout status') { $script:ownIp = '1.1.1.1' } } }),
            @('after the rollout', { $script:beforeKubectl = { param($l) if ($l -match 'rollout status deployment/restaurant-frontend') { $script:afterRollout = $true } elseif ($script:afterRollout) { $script:ownIp = '1.1.1.1'; $script:afterRollout = $false } } })
        )
        try {
            foreach ($moment in $moments) {
                New-World; $script:ownIp = '8.8.8.8'; $script:afterRollout = $false; & $moment[1]; Start-Up
                "$($moment[0]): $($script:appliedAdmin)" | Should Be "$($moment[0]): {`"eks_admin_cidrs`":[`"1.1.1.1/32`"]}"
                ($script:built -join ',') | Should Be ($tfRoots -join ',')
                ([regex]::Matches((Get-Log), '(?m)^terraform \S+ plan .*-target=module\.eks\.aws_eks_cluster\.main')).Count | Should Be 1
                Get-Log | Should Not Match 'lock=false|force-unlock|insecure|0\.0\.0\.0'
                Get-Shown | Should Match '(?m)^RESTONEX-UP-PASS$'
            }
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
    It 'changes nothing in the cluster access while the address stays the same' {
        New-World; Start-Up
        Get-Log | Should Not Match '-target='; ($script:shown -join ' ') | Should Match 'cluster API reachable, only from 8\.8\.8\.8/32'
    }
    It 'continues a rebuild that stopped before the controller, with a new address' {
        try {
            New-World; $script:beforeApply = { param($r) if ($r -match 'addons') { $script:apiDown = $true; throw 'i/o timeout' } }
            { Start-Up } | Should Throw 'could not be reached'
            ($script:built -join ',') | Should Be ($tfRoots[0..3] -join ',')
            $script:beforeApply = $null; $script:apiDown = $false; $script:ownIp = '1.1.1.1'; $script:log = @(); Start-Up
            ($script:built | Group-Object | Where-Object { $_.Name -notmatch '/prod$' -and $_.Count -gt 1 } | Measure-Object).Count | Should Be 0
            Get-Log | Should Match '(?s)prod-addons apply.*vault\.yml'
            $script:appliedAdmin | Should Be '{"eks_admin_cidrs":["1.1.1.1/32"]}'
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
    It 'finishes an unfinished controller installation but replaces nothing else' {
        $change = { param($Address, $Reason, $Actions) @{ address = $Address; action_reason = $Reason; change = @{ actions = @($Actions) } } }
        New-World; $script:addonsChange = & $change 'helm_release.load_balancer_controller' 'replace_because_tainted' ('delete', 'create'); Start-Up
        Get-Log | Should Not Match 'delete secret'
        foreach ($case in @(@('helm_release.load_balancer_controller', 'replace_because_cannot_update', ('delete', 'create')), @('helm_release.other', 'replace_because_tainted', ('delete', 'create')), @('helm_release.load_balancer_controller', 'delete_because_no_resource_config', @('delete')))) {
            New-World; $script:addonsChange = & $change $case[0] $case[1] $case[2]; { Start-Up } | Should Throw 'would remove or replace'
        }
        $plan = @{ resource_changes = @(& $change 'helm_release.load_balancer_controller' 'replace_because_tainted' ('delete', 'create')) } | ConvertTo-Json -Depth 6 | ConvertFrom-Json
        { Assert-BuildPlan -Plan $plan -Root 'environments/prod' } | Should Throw 'would remove or replace'
        # Terraform does not know the release: the blocking Helm record goes first.
        New-World; $script:addonsChange = & $change 'helm_release.load_balancer_controller' '' (, 'create'); Start-Up
        Get-Log | Should Match '(?s)delete secret -n kube-system -l owner=helm,name=aws-load-balancer-controller.*prod-addons apply'
    }
    It 'rejects every other cluster change during the automatic update' {
        try {
            New-World; $script:beforeApply = { param($r) if ($r -eq 'environments/vault') { $script:ownIp = '1.1.1.1' } }
            $script:extraChanges = @(@{ address = 'module.rds.aws_db_instance.postgres'; change = @{ actions = @('update') } })
            { Start-Up } | Should Throw 'Unrelated'
            $script:appliedAdmin | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'; $script:KeepClusterAccess | Should Be $false
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
    It 'never opens the cluster for an address that two sources do not confirm' {
        try {
            New-World; $script:beforeApply = { param($r) if ($r -eq 'environments/vault') { $script:ownIp = '10.0.0.1' } }
            { Start-Up } | Should Throw 'non-public'
            $script:appliedAdmin | Should Be '{"eks_admin_cidrs":["8.8.8.8/32"]}'; Get-Log | Should Not Match '-target='
            New-World; $script:ownIp = '8.8.8.8'; $script:privateAccess = $false; { Start-Up } | Should Throw 'Private endpoint access is disabled'
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
    It 'gives up after a limited number of attempts' {
        New-World; $script:beforeKubectl = { param($l) $script:apiDown = $true }
        { Start-Up } | Should Throw 'could not be reached'
        ([regex]::Matches((Get-Log), '/readyz')).Count | Should Be 48
    }
    It 'repeats a short call once and a long wait never while the API answers' {
        New-World; $script:appliedAdmin = '{"eks_admin_cidrs":["8.8.8.8/32"]}'; $script:KeepClusterAccess = $true
        try {
            $script:n = 0; { Invoke-ClusterCall { $script:n++; throw 'real' } } | Should Throw 'real'; $script:n | Should Be 2
            $script:n = 0; { Invoke-ClusterCall -LongWait { $script:n++; throw 'real' } } | Should Throw 'real'; $script:n | Should Be 1
            $script:n = 0; Invoke-ClusterCall { $script:n++; if ($script:n -eq 1) { throw 'blip' }; 'fine' } | Should Be 'fine'
        }
        finally { $script:KeepClusterAccess = $false }
        # Verify, Backup and Down: no repetition and no automatic change.
        $script:log = @(); $script:n = 0; { Invoke-ClusterCall { $script:n++; throw 'real' } } | Should Throw 'real'; $script:n | Should Be 1; $script:log.Count | Should Be 0
    }
    It 'stops before any change when the build, a test or a scan fails, and uses no older image' {
        foreach ($step in 'images', 'scan', 'backend', 'dast') {
            New-World; $script:failStep = $step; { Start-Up } | Should Throw 'build-release.sh failed'
            Get-Log | Should Not Match '(?m)state bucket|^terraform -chdir|restore-storage|^release push|^kubectl --context'; $script:built.Count | Should Be 0
        }
        # The same while a website is running: it stays as it is and its address is shown.
        New-World; Start-Up; $script:commit = 'd' * 40; $script:log = @(); $script:published = @(); $script:shown = @(); $script:failStep = 'scan'
        { Start-Up } | Should Throw 'build-release.sh failed'
        Get-Log | Should Not Match '(?m)^terraform -chdir|^release push| apply '; $script:published.Count | Should Be 0
        Assert-End 'the address exists, but this run did not finish'; Get-Shown | Should Not Match '(?m)^  Release:'
    }
    It 'stops before the application when the push or a migration fails' {
        New-World; $script:failStep = 'push'; { Start-Up } | Should Throw 'build-release.sh failed'; $script:published.Count | Should Be 0
        New-World; $script:jobResult = 'Failed'; try { { Start-Up } | Should Throw 'restaurant-db-preflight did not succeed' } finally { $script:jobResult = 'Complete' }
        ($script:published -join "`n") | Should Not Match 'kind: Deployment'; Assert-End 'the address exists'
    }
    It 'continues with the tested images, scans them again and asks for no token' {
        New-World; $script:failStep = 'push'; { Start-Up } | Should Throw; $ids = $script:localIds.Clone()
        $script:failStep = ''; $script:log = @(); Start-Up
        Get-Log | Should Match '(?m)^release build scan$'; Get-Log | Should Not Match 'build images|question token|(?m)^terraform \S+ apply'
        ($script:published -join "`n").Contains("restaurant-prod-backend@$($ids['backend'])") | Should Be $true
    }
    It 'builds again for a new commit, missing local images or a missing registry image' {
        New-World; Start-Up; $old = $script:localIds['backend']; $script:commit = 'd' * 40; $script:log = @(); $script:published = @(); Start-Up
        Get-Log | Should Match 'build images'; ($script:published -join "`n").Contains($old) | Should Be $false
        $script:registry = @{}; $script:localIds = @{}; $script:log = @(); Start-Up; Get-Log | Should Match 'build images'
    }
    It 'continues a record of the earlier version without rebuilding the infrastructure' {
        New-World; Start-Up
        $record = Get-Content $script:Settings.RebuildRecord -Raw | ConvertFrom-Json; $record.PSObject.Properties.Remove('Release'); Save-RebuildRecord $record
        $script:log = @(); Start-Up
        Get-Log | Should Match 'build images'; Get-Log | Should Not Match '(?m)^terraform \S+ apply|vault\.yml|provision-database'
    }
    It 'builds only the committed main branch and names local changes' {
        New-World; $script:localChanges = @('backend/src/x.ts'); Start-Up
        Get-Log | Should Match "git -C \S+ -c core\.autocrlf=false archive --format=tar --output=\S+ c{40} backend frontend security/dast \.github/scripts"
        Get-Shown | Should Match '1 local file\(s\).*NOT part of the release: backend/src/x\.ts'
        $script:log -match '^git ' | ForEach-Object { $_ | Should Match '^git -C \S+( -c core\.autocrlf=false)? (--version|ls-remote|log|diff|archive) |^git --version$' }
        New-World; $script:commit = 'short'; { Start-Up } | Should Throw 'could not be read from GitHub'; $script:built.Count | Should Be 0
    }
    It 'uses the older images of the backup only when that is requested and confirmed' {
        New-World; Start-Up; $script:phrase | Should Be 'BUILD-RESTONEX-123456789012'
        ($script:workers | Where-Object { $_.RX_MODE -eq 'restore-storage' }).RX_RESTORE_IMAGES | Should Be 'false'
        New-World; Start-Up -UseBackupImages; $script:phrase | Should Be 'DEPLOY-BACKUP-IMAGES-123456789012'
        Get-Shown | Should Match 'OLDER images'; Get-Log | Should Not Match '(?m)^release |question token|^git -C'
        ($script:published -join "`n").Contains("restaurant-prod-frontend@sha256:$('b' * 64)") | Should Be $true
    }
    It 'shows release, digests and address, and accepts only pods with the expected digest' {
        New-World; Start-Up
        foreach ($c in 'frontend', 'backend', 'migration') { Get-Shown | Should Match "(?m)^  ${c}: +123456789012\.dkr\.ecr\.us-east-2\.amazonaws\.com/restaurant-prod-\w+@$($script:localIds[$c])$" }
        Get-Shown | Should Match '(?m)^  Release:   c{40}-\d{14}-1$'; Get-Shown | Should Match 'every running pod uses the expected image digest \(2 backend, 2 frontend\)'
        $changes = @(
            { param($c, $p) if ($c -eq 'backend') { $p[1].status.containerStatuses[0].imageID = 'x@sha256:' + ('0' * 64) }; $p },
            { param($c, $p) if ($c -eq 'frontend') { $p[0].spec.containers[0].image = 'x@sha256:' + ('0' * 64) }; $p },
            { param($c, $p) $p[0].status.containerStatuses[0].ready = $false; $p },
            { param($c, $p) $p[0] }
        )
        foreach ($change in $changes) { New-World; $script:podChange = $change; { Start-Up } | Should Throw; Get-Shown | Should Not Match 'UP-PASS|(?m)^  Release:'; Assert-End 'the address exists' }
        # A pod that is being deleted does not count.
        New-World; $script:podChange = { param($c, $p) $old = '{"metadata":{"name":"old","deletionTimestamp":"x"}}' | ConvertFrom-Json; $p + $old }; Start-Up
    }
    It 'shows the address and runs the other steps when n8n or another late step fails' {
        New-World; $script:n8nExit = 1; try { { Start-Up } | Should Throw 'n8n AWS access: The AWS access of n8n could not be renewed (exit code 1)' } finally { $script:n8nExit = 0 }
        Get-Log | Should Match '(?m)^verify$'; Assert-End 'online, but 1 later step'; Get-Shown | Should Match '(?m)^  backend:'; Get-Shown | Should Not Match 'UP-PASS'
        $script:log = @(); $script:shown = @(); Start-Up
        Get-Log | Should Not Match '(?m)^terraform \S+ apply|^release |vault\.yml|provision-database'; Assert-End 'online$'
    }
    It 'sends the n8n access as plain base64 text, which survives the invisible bytes of a UTF-8 terminal' {
        New-World; Start-Up; $script:dockerLine | Should Match 'tr -cd A-Za-z0-9\+/= \| base64 -d'
    }
    It 'passes the GitHub token only to the build' {
        New-World; Start-Up; $script:releaseToken | Should BeNullOrEmpty; Get-Log | Should Match 'question token'
        foreach ($text in (Get-Log), (Get-Shown), [IO.File]::ReadAllText($script:Settings.RebuildRecord)) { $text.Contains('ghp_githubtokenmarker1234') | Should Be $false }
    }
    It 'creates nothing when the address cannot be verified' {
        try {
            New-World; $script:ownIp = '10.0.0.1'
            { Start-Up } | Should Throw 'non-public'
            $script:built.Count | Should Be 0
            Get-Log | Should Not Match 'state bucket|terraform -chdir|put-parameter|worker'
        }
        finally { $script:ownIp = '8.8.8.8' }
    }
}

Describe 'Rebuild database' {
    $stubs = (New-Item -ItemType Directory "$TestDrive\pg").FullName
    # Answers like the database for the few questions of the worker and keeps what it was sent.
    $psql = @'
#!/usr/bin/env bash
printf '%s\n' "psql $PGUSER $PGDATABASE $PGSSLMODE $PGHOSTADDR $*" >> "$STUB_LOG"
case "$*" in
  *"rolname = 'restaurant_vault_rotator'"*) printf "$STUB_ROTATOR\r\n";;
  *"rolname IN"*) printf "$STUB_ROLES\r\n";;
  *"FROM pg_class"*) printf "$STUB_TABLES\r\n";;
  *"-f -"*) cat >> "$STUB_LOG.sql";;
  *-f*) ;;
  *) cat >/dev/null; printf "$STUB_FACTS";;
esac
'@
    $restore = "#!/usr/bin/env bash`nprintf '%s\n' `"pg_restore `$PGUSER `$PGDATABASE `$*`" >> `"`$STUB_LOG`"; cat >> `"`$STUB_LOG.dump`"`n"
    [IO.File]::WriteAllText("$stubs\psql", $psql.Replace("`r`n", "`n")); [IO.File]::WriteAllText("$stubs\pg_restore", $restore)
    $backup = (New-Item -ItemType Directory "$TestDrive\backup\database").Parent.FullName
    [IO.File]::WriteAllText("$backup\dump", 'dump-content'); [IO.File]::WriteAllText("$backup\facts", "table:orders=2:abc`nmigrations=8`n")
    [IO.File]::WriteAllText("$backup\make.sh", 'set -e; cd "$1"; mkdir h; h=$(cygpath -u "$1/h"); enc() { gpg --batch --quiet --homedir "$h" --pinentry-mode loopback --passphrase "correct horse battery staple" --symmetric --output "$2" "$1"; }; enc dump database/restaurant_prod.dump.gpg; enc facts database/source-facts.txt.gpg; gpgconf --homedir "$h" --kill all')
    & $script:Settings.GitBash "$backup\make.sh".Replace('\', '/') $backup.Replace('\', '/') 2>&1 | Out-Null
    $rotator = 'a1' * 24; $migrator = 'b2' * 24

    function Start-Provision { param([string]$Case, [hashtable]$Options = @{})
        $work = (New-Item -ItemType Directory "$TestDrive\pw-$Case").FullName; $script:pgLog = "$TestDrive\pg-$Case.log"
        $environment = @{ RX_MODE = 'provision-database'; RX_PASSPHRASE = 'correct horse battery staple'; RX_WORK = $work.Replace('\', '/'); RX_DEST = $backup.Replace('\', '/'); RX_REPO = 'D:/repo'; RX_PG_BIN = $stubs.Replace('\', '/')
            RX_DB_HOST = 'db'; RX_DB_PORT = 5; RX_ADMIN_USER = 'restaurant_admin'; RX_ADMIN_PASSWORD = 'admin-marker'; RX_ROTATOR_PASSWORD = $rotator; RX_MIGRATOR_PASSWORD = $migrator; RX_RESTORE_DATA = 'true'
            STUB_LOG = $script:pgLog.Replace('\', '/'); STUB_ROTATOR = '0'; STUB_ROLES = '0'; STUB_TABLES = '0'; STUB_FACTS = 'table:orders=2:abc\r\nmigrations=8\r\n' }
        foreach ($name in $Options.Keys) { $environment[$name] = $Options[$name] }
        Invoke-BackupWorker -WorkDirectory $work -Environment $environment
        $script:pgText = [IO.File]::ReadAllText($script:pgLog); $script:pgWork = $work
    }
    function Test-Verifier { param([string]$Verifier, [string]$Password)
        $null = $Verifier -match '^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$'; $rounds, $salt, $stored, $server = $Matches[1], $Matches[2], $Matches[3], $Matches[4]
        $key = (New-Object Security.Cryptography.Rfc2898DeriveBytes([Text.Encoding]::UTF8.GetBytes($Password), [Convert]::FromBase64String($salt), [int]$rounds, [Security.Cryptography.HashAlgorithmName]::SHA256)).GetBytes(32)
        $mac = New-Object Security.Cryptography.HMACSHA256(, $key); $sha = [Security.Cryptography.SHA256]::Create()
        return ([Convert]::ToBase64String($sha.ComputeHash($mac.ComputeHash([Text.Encoding]::ASCII.GetBytes('Client Key')))) -ceq $stored -and [Convert]::ToBase64String($mac.ComputeHash([Text.Encoding]::ASCII.GetBytes('Server Key'))) -ceq $server)
    }

    It 'creates roles, sets the passwords as verifiers, restores and compares' {
        Start-Provision 'new'
        $script:pgText | Should Match '(?s)restaurant_admin postgres verify-full .*-f D:/repo/database/provisioning/vault-rotation\.sql.*restaurant_admin restaurant_prod .*prod-roles\.sql.*--single-transaction -f -.*pg_restore restaurant_migrator restaurant_prod --exit-on-error --single-transaction'
        [IO.File]::ReadAllText("$script:pgLog.dump") | Should Be 'dump-content'
        $sql = [IO.File]::ReadAllText("$script:pgLog.sql")
        foreach ($secret in $rotator, $migrator, 'admin-marker') { ($sql + $script:pgText).Contains($secret) | Should Be $false }
        $verifiers = @{}; foreach ($m in [regex]::Matches($sql, "ALTER ROLE (\w+) LOGIN PASSWORD '([^']+)';")) { $verifiers[$m.Groups[1].Value] = $m.Groups[2].Value }
        $verifiers.Count | Should Be 3
        Test-Verifier $verifiers['restaurant_vault_rotator'] $rotator | Should Be $true
        Test-Verifier $verifiers['restaurant_migrator'] $migrator | Should Be $true
        Test-Verifier $verifiers['restaurant_app'] $migrator | Should Be $false
        # The pattern of database/provisioning/vault-rotation.sql
        foreach ($v in $verifiers.Values) { $v | Should Match '^SCRAM-SHA-256[$][0-9]{4,8}:[A-Za-z0-9+/]+={0,2}[$][A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$' }
        @(Get-ChildItem $script:pgWork -File | Where-Object { $_.Name -match 'passwords|facts' }).Count | Should Be 0
    }
    It 'does not create or restore twice' {
        Start-Provision 'again' @{ STUB_ROTATOR = '1'; STUB_ROLES = '2'; STUB_TABLES = '12' }
        $script:pgText | Should Not Match 'provisioning|pg_restore'; Test-Path "$script:pgLog.sql" | Should Be $true
    }
    It 'fails when the restored data is different' { { Start-Provision 'different' @{ STUB_FACTS = 'table:orders=1:abc\r\nmigrations=8\r\n' } } | Should Throw 'exit code' }
    It 'restores nothing into a database that must start empty' { Start-Provision 'empty' @{ RX_RESTORE_DATA = 'false' }; $script:pgText | Should Not Match 'pg_restore' }
    It 'checks the passphrase before a rebuild' {
        foreach ($case in @(@('right', 'correct horse battery staple', $false), @('wrong', 'another long wrong passphrase', $true))) {
            $work = (New-Item -ItemType Directory "$TestDrive\cw-$($case[0])").FullName
            $failed = $false
            try { Invoke-BackupWorker -WorkDirectory $work -Environment @{ RX_MODE = 'check-backup'; RX_PASSPHRASE = $case[1]; RX_WORK = $work.Replace('\', '/'); RX_DEST = $backup.Replace('\', '/') } } catch { $failed = $true }
            $failed | Should Be $case[2]
        }
    }
    It 'encrypts the new certificate authority and refuses an unprotected key' {
        $folder = (New-Item -ItemType Directory "$TestDrive\ca").FullName; $work = (New-Item -ItemType Directory "$TestDrive\caw").FullName
        $ca = @{ RX_MODE = 'save-vault-ca'; RX_PASSPHRASE = 'correct horse battery staple'; RX_WORK = $work.Replace('\', '/'); RX_DEST = $folder.Replace('\', '/'); RX_CA_PASSPHRASE = 'ca-marker' }
        { Invoke-BackupWorker -WorkDirectory $work -Environment ($ca + @{ RX_CA_KEY = "-----BEGIN PRIVATE KEY-----`nabc" }) } | Should Throw 'exit code'
        @(Get-ChildItem $folder -File).Count | Should Be 0
        foreach ($part in 'one', 'two') { Invoke-BackupWorker -WorkDirectory $work -Environment ($ca + @{ RX_CA_KEY = "-----BEGIN ENCRYPTED PRIVATE KEY-----`nkey-$part" }) }
        @(Get-ChildItem $folder -File | ForEach-Object { $_.Name }) -join ',' | Should Be 'vault-ca.txt.gpg'
        [IO.File]::WriteAllText("$work\open.sh", 'gpg --batch --quiet --homedir "$(cygpath -u "$1")" --pinentry-mode loopback --passphrase "correct horse battery staple" --decrypt "$2"; gpgconf --homedir "$(cygpath -u "$1")" --kill all')
        ((& $script:Settings.GitBash "$work\open.sh".Replace('\', '/') "$work\gnupg".Replace('\', '/') "$folder\vault-ca.txt.gpg".Replace('\', '/')) -join '|') | Should Be 'ca-marker|-----BEGIN ENCRYPTED PRIVATE KEY-----|key-two'
    }
}

Describe 'Release gates' {
    $worker = [IO.File]::ReadAllText((Join-Path $script:RepoRoot 'scripts\lib\build-release.sh'))
    $ci = [IO.File]::ReadAllText((Join-Path $script:RepoRoot '.github\workflows\ci.yml'))
    It 'uses the same pinned tools, engine and build targets as the pipeline' {
        $pins = @([regex]::Matches($worker, 'sha256:[a-f0-9]{64}|[a-f0-9]{64}(?='')|https://binaries\S+?gz') | ForEach-Object { $_.Value })
        $pins.Count | Should Be 5
        foreach ($text in $pins + @('runtime-distroless', 'migration-distroless', 'ci-check', '--target runtime', 'npm run lint', 'npm run typecheck', 'npm test', '--config p/owasp-top-ten', '--config p/typescript', '--error', '--strict',
                '--severity HIGH,CRITICAL', '--list-all-pkgs', '--scanners secret', 'verify-trivy-report.py', 'security/dast/run-ci.sh')) { "$text $($ci.Contains($text))" | Should Be "$text True" }
    }
    $stubs = (New-Item -ItemType Directory "$TestDrive\gstubs").FullName
    [IO.File]::WriteAllText("$stubs\docker", (@'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
case "$*" in
  *"$STUB_FAIL"*) [ -z "$STUB_FAIL" ] || exit 1;;
esac
case "$1 $2" in
  'image inspect') [ "$STUB_MISSING" = 1 ] || echo "sha256:$(printf 'a%.0s' {1..64})";;
  'context inspect') echo npipe;;
  'login '*) cat >/dev/null;;
  'push '*) echo "x: digest: sha256:$(printf 'd%.0s' {1..64}) size: 1";;
esac
'@).Replace("`r`n", "`n"))
    [IO.File]::WriteAllText("$stubs\aws", "#!/usr/bin/env bash`necho x`n")
    function Start-Gates { param([string]$Mode, [string]$Fail = '', [string]$Missing = '0')
        $script:gateWork = Join-Path $TestDrive ([Guid]::NewGuid().ToString('N')); New-Item -ItemType Directory "$script:gateWork\source\frontend", "$script:gateWork\engine" | Out-Null
        'x' | Set-Content "$script:gateWork\engine\schema-engine"
        $old = $env:PATH; $env:PATH = "$stubs;$env:PATH"
        try {
            Invoke-BackupWorker -Script 'build-release.sh' -WorkDirectory $script:gateWork -Environment @{ RX_MODE = $Mode; RX_WORK = $script:gateWork.Replace('\', '/'); RX_COMMIT = 'c'; RX_RELEASE = 'rel'; RX_NPM_TOKEN = 'token-marker'; RX_STEPS = 'images scan backend'
                RX_REGION = 'r'; RX_REGISTRY = 'registry'; RX_IMAGE_IDS = (@('backend', 'frontend', 'migration' | ForEach-Object { "$_=sha256:$('a' * 64)" }) -join ' '); STUB_LOG = "$script:gateWork/log".Replace('\', '/'); STUB_FAIL = $Fail; STUB_MISSING = $Missing }
        }
        finally { $env:PATH = $old }
    }
    function Get-GateLog { [IO.File]::ReadAllText("$script:gateWork\log") }
    It 'builds the first image of each project without old layers and never puts the token on a command line' {
        Start-Gates 'build'
        @([regex]::Matches((Get-GateLog), 'buildx build .*--no-cache')).Count | Should Be 2
        Get-GateLog | Should Not Match 'token-marker|docker push|docker login'
        @(Get-Content "$script:gateWork\image-ids").Count | Should Be 3
    }
    It 'stops at the first failed build, scan, rule or missing image' {
        foreach ($fail in 'runtime-distroless', 'migration-distroless', 'ci-check', '--scanners vuln', 'verify-trivy-report', '--scanners secret') {
            { Start-Gates 'build' $fail } | Should Throw 'build-release.sh failed'; Test-Path "$script:gateWork\image-ids" | Should Be $false
        }
        { Start-Gates 'build' -Missing '1' } | Should Throw 'build-release.sh failed'
    }
    It 'pushes exactly the tested images under the release name' {
        Start-Gates 'push'
        foreach ($name in 'restaurant-prod-backend:app-rel', 'restaurant-prod-frontend:app-rel', 'restaurant-prod-backend:migration-rel') { Get-GateLog | Should Match "docker tag sha256:a{64} registry/$name"; Get-GateLog | Should Match "docker push registry/$name" }
        @(Get-Content "$script:gateWork\pushed-digests") -join ',' | Should Match '^backend=sha256:d{64},frontend=.*,migration='
        { Start-Gates 'push' -Missing '1' } | Should Throw 'build-release.sh failed'; Get-GateLog | Should Not Match 'docker push'
    }
}
