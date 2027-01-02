# Integration test: the real Update-Monitoring function against a real n8n 3.7.6 in a temporary container without any
# network, so that no e-mail and no AWS request is possible. Invented data only; the container restaurant-n8n is not used.
# Run from the repository root: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tests\n8n-credential.test.ps1
. (Join-Path $PSScriptRoot '..\restonex.ps1')
$name = 'restonex-test-n8n-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$real = $script:Settings.N8nContainer
$realBefore = (& docker ps -a --filter "name=^/$real$" --format '{{.ID}} {{.State}}') -join ''

function Invoke-N8n([string]$Shell, [string]$Text = '') {
    $output = $Text | & docker exec -i $name sh -c $Shell
    if ($LASTEXITCODE -ne 0) { throw "n8n command failed: $Shell" }
    return ($output -join "`n")
}
function Read-Credentials {
    $text = Invoke-N8n 'n8n export:credentials --all --decrypted 2>/dev/null'
    return @($text.Substring($text.IndexOf('[')) | ConvertFrom-Json | ForEach-Object { $_ })
}
function Assert([bool]$Condition, [string]$Text) { if (-not $Condition) { throw "FAIL: $Text" }; Write-Host "ok - $Text" }
# No AWS call: an invented answer of AWS STS.
function Invoke-Aws2([string[]]$Arguments) {
    if (($Arguments -join ' ') -cnotmatch '^sts assume-role --role-arn arn:aws:iam::123456789012:role/restaurant-prod-n8n-security-reader ') { throw 'unexpected AWS call' }
    return [pscustomobject]@{ Credentials = [pscustomobject]@{ AccessKeyId = $script:newKey; SecretAccessKey = 'new/secret+"quoted"'; SessionToken = 'new+token/==' } }
}

$script:newKey = 'ASIAINVENTED'
$failed = $false
try {
    $null = Invoke-Native -Command 'docker' -Arguments @('run', '-d', '--name', $name, '--network', 'none', '--tmpfs', '/home/node/.n8n:uid=1000,gid=1000,mode=0700',
        '--env', 'N8N_DIAGNOSTICS_ENABLED=false', '--env', 'N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true', 'n8nio/n8n:3.7.6')
    $deadline = (Get-Date).AddSeconds(90)
    while (-not ((& docker exec $name sh -c 'wget -q -O - http://127.0.0.1:5678/healthz/readiness 2>/dev/null || true') -match 'ok')) {
        if ((Get-Date) -gt $deadline) { throw 'n8n did not start' }
        Start-Sleep -Milliseconds 500
    }
    $old = '[{"id":"awsTest000000001","name":"Restonex AWS","type":"aws","data":{"region":"us-east-2","accessKeyId":"ASIAOLD","secretAccessKey":"old","temporaryCredentials":true,"sessionToken":"old"}},' +
        '{"id":"smtpTest00000001","name":"Mail","type":"smtp","data":{"host":"mail.invalid","user":"u","password":"unchanged"}}]'
    $null = Invoke-N8n 'cat >/tmp/c.json; n8n import:credentials --input=/tmp/c.json >/dev/null 2>&1; code=$?; rm -f /tmp/c.json; exit $code' $old
    # Standard input: PowerShell 5.1 would change the quotes in an argument.
    $query = 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/home/node/.n8n/database.sqlite");console.log(JSON.stringify(d.prepare("SELECT * FROM shared_credentials ORDER BY credentialsId").all().map(({updatedAt,...r})=>r)))'
    $shared = Invoke-N8n 'node - 2>/dev/null' $query
    $stored = @((Invoke-N8n 'n8n export:credentials --all 2>/dev/null') -split "`n") -join ''
    Assert (-not $stored.Contains('ASIAOLD')) 'the list used by Up contains no readable secret'

    $script:Settings.N8nContainer = $name
    $queue = [regex]::Match([IO.File]::ReadAllText((Join-Path $script:RepoRoot 'monitoring\n8n\workflows\restonex-security-incidents.json')), 'https://sqs\.[^"''\s]+').Value.TrimEnd('/', '\')
    $shown = (Update-Monitoring -Queue $queue -Account '123456789012' 6>&1 | Out-String)
    Assert ($shown.Contains('PASS: n8n has new AWS access') -and -not $shown.Contains('ASIA')) 'Update-Monitoring succeeds and prints no secret'

    $after = Read-Credentials
    $aws = @($after | Where-Object { $_.type -ceq 'aws' }); $mail = @($after | Where-Object { $_.type -ceq 'smtp' })
    Assert ($after.Count -eq 2 -and $aws.Count -eq 1 -and $aws[0].id -ceq 'awsTest000000001' -and $aws[0].name -ceq 'Restonex AWS') 'the same credential was updated, so workflows keep using it'
    $d = $aws[0].data
    Assert ($d.accessKeyId -ceq 'ASIAINVENTED' -and $d.secretAccessKey -ceq 'new/secret+"quoted"' -and $d.sessionToken -ceq 'new+token/==' -and $d.region -ceq 'us-east-2' -and $d.temporaryCredentials -eq $true) 'the new values are stored exactly'
    Assert ($mail[0].data.password -ceq 'unchanged') 'the e-mail login is unchanged'
    Assert ((Invoke-N8n 'node - 2>/dev/null' $query) -ceq $shared -and $shared.Contains('awsTest000000001')) 'owner and sharing are unchanged'
    Assert ((Invoke-N8n 'ls /tmp') -notmatch 'aws-access') 'no temporary file remains'
    # A terminal with code page 65001 makes PowerShell 5.1 put three invisible bytes before the text (failure of 2027-01-02).
    $encoding = [Console]::InputEncoding
    try {
        [Console]::InputEncoding = New-Object Text.UTF8Encoding $true
        $bytes = ('x' | & docker exec -i $name od -An -tx1) -join ''
        Assert ($bytes -match 'ef bb bf') 'the test reproduces the invisible bytes'
        $script:newKey = 'ASIASECOND'
        Update-Monitoring -Queue $queue -Account '123456789012' 6>$null
    }
    finally { [Console]::InputEncoding = $encoding }
    $after = Read-Credentials
    Assert (@($after | Where-Object { $_.type -ceq 'aws' })[0].data.accessKeyId -ceq 'ASIASECOND') 'the renewal works in a UTF-8 terminal'
    Assert ($after.Count -eq 2) 'a second renewal creates no duplicate'
}
catch { Write-Host $_.Exception.Message; $failed = $true }
finally {
    $null = & docker rm -f -v $name
    if (((& docker ps -a --filter "name=^/$real$" --format '{{.ID}} {{.State}}') -join '') -cne $realBefore) { Write-Host "FAIL: $real changed"; $failed = $true }
}
if ($failed) { Write-Host 'N8N-CREDENTIAL-TEST-FAIL'; exit 1 }
Write-Host 'N8N-CREDENTIAL-TEST-PASS'
