param(
    [Parameter(Mandatory=$true)][string]$AgentId,
    [Parameter(Mandatory=$true)][ValidateSet('caisse','serveur')][string]$Type
)

# ============================================================================
#  BETNABISO - Heartbeat v2
#  1. Presence : connexion WebSocket persistante (identique a la v1).
#  2. Controle a distance : interroge la plateforme toutes les ~60 s et execute
#     UNIQUEMENT les ordres signes par la plateforme (eteindre, redemarrer,
#     annuler un arret, mettre a jour ce script). Aucune commande libre.
# ============================================================================

$ScriptVersion = '2.0.0'
$WsUri   = 'wss://REMPLACER_DOMAINE_BETNABISO/ws-presence'
$ApiUri  = 'https://REMPLACER_DOMAINE_BETNABISO/api/heartbeat'
$Key     = 'AMBT2026!HB'
# Cle publique de la plateforme : seuls les ordres signes avec la cle privee
# correspondante (stockee sur le serveur) sont executes.
$PubKeyXml = '__AMBT_SIGNING_PUBKEY__'

$InstallDir = "$env:LOCALAPPDATA\BETNABISO"
$LogFile    = "$InstallDir\heartbeat_$Type.log"
$DoneFile   = "$InstallDir\commands_done_$Type.txt"

# Empeche deux instances simultanees pour le meme agent/type
$mutex = New-Object System.Threading.Mutex($false, "Global\BETNABISO_Heartbeat_${Type}_${AgentId}")
if (-not $mutex.WaitOne(0)) { exit }

function Write-Log([string]$msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
    Add-Content -Path $LogFile -Value $line -ErrorAction SilentlyContinue
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 2MB) {
        (Get-Content $LogFile -Tail 500) | Set-Content $LogFile
    }
}

[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12

# ── Controle a distance ─────────────────────────────────────────────────────

$script:PollSeconds = 60
$script:NextPoll    = (Get-Date).AddSeconds((Get-Random -Minimum 5 -Maximum 40))
$script:Results     = New-Object System.Collections.ArrayList
$script:Relaunch    = $false

function Test-CommandSignature([string]$message, [string]$sigB64) {
    if ($PubKeyXml -notlike '<RSAKeyValue>*') { return $false }
    try {
        $x = [xml]$PubKeyXml
        $p = New-Object System.Security.Cryptography.RSAParameters
        $p.Modulus  = [Convert]::FromBase64String($x.RSAKeyValue.Modulus)
        $p.Exponent = [Convert]::FromBase64String($x.RSAKeyValue.Exponent)
        $data = [System.Text.Encoding]::UTF8.GetBytes($message)
        $sig  = [Convert]::FromBase64String($sigB64)
    } catch {
        Write-Log "Signature illisible : $($_.Exception.Message)"
        return $false
    }
    # 1) API moderne (.NET 4.6+ / PowerShell 7)
    try {
        $rsa = [System.Security.Cryptography.RSA]::Create()
        $rsa.ImportParameters($p)
        return [bool]$rsa.VerifyData($data, $sig,
            [System.Security.Cryptography.HashAlgorithmName]::SHA256,
            [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    } catch { }
    # 2) Repli .NET plus ancien : fournisseur RSA/AES (supporte SHA-256)
    try {
        $csp = New-Object System.Security.Cryptography.CspParameters 24
        $old = New-Object System.Security.Cryptography.RSACryptoServiceProvider -ArgumentList $csp
        $old.PersistKeyInCsp = $false
        $old.ImportParameters($p)
        return [bool]$old.VerifyData($data, 'SHA256', $sig)
    } catch {
        Write-Log "Verification de signature impossible : $($_.Exception.Message)"
        return $false
    }
}

function Test-AlreadyDone([string]$id) {
    if (-not (Test-Path $DoneFile)) { return $false }
    return [bool](Select-String -Path $DoneFile -SimpleMatch -Pattern $id -Quiet)
}

function Set-Done([string]$id) {
    Add-Content -Path $DoneFile -Value $id -ErrorAction SilentlyContinue
    if ((Get-Item $DoneFile -ErrorAction SilentlyContinue).Length -gt 64KB) {
        (Get-Content $DoneFile -Tail 300) | Set-Content $DoneFile
    }
}

function Add-Result([string]$id, [string]$status, [string]$message) {
    [void]$script:Results.Add(@{ id = $id; status = $status; message = $message })
    Write-Log "Ordre $id : $status $message"
}

function Invoke-Api([string]$action, $payload) {
    $json  = $payload | ConvertTo-Json -Depth 5 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    return Invoke-RestMethod -Uri "${ApiUri}?action=$action" -Method Post -Body $bytes `
        -ContentType 'application/json; charset=utf-8' -TimeoutSec 20 -UseBasicParsing
}

function Invoke-Update($cmd) {
    $resp  = Invoke-Api 'script' @{ key = $Key; agentId = $AgentId; type = $Type }
    $bytes = [Convert]::FromBase64String($resp.content)
    $sha   = [System.Security.Cryptography.SHA256]::Create()
    $hash  = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
    if ($hash -ne $cmd.sha256) { throw "Empreinte du script differente de celle signee ($hash)" }

    $target = "$InstallDir\heartbeat.ps1"
    [System.IO.File]::WriteAllBytes("$target.new", $bytes)
    if (Test-Path $target) { Copy-Item $target "$target.bak" -Force }
    Move-Item "$target.new" $target -Force
    $script:Relaunch = $true
    return "Script mis a jour en version $($resp.version)"
}

function Invoke-SignedCommand($cmd) {
    $id = [string]$cmd.id
    if (-not $id -or (Test-AlreadyDone $id)) { return }

    $message = 'AMBT-CMD|v1|' + $id + '|' + $cmd.agentId + '|' + $cmd.type + '|' + $cmd.action + '|' +
               [string]$cmd.delay + '|' + [string]$cmd.expires + '|' + [string]$cmd.sha256
    if (-not (Test-CommandSignature $message ([string]$cmd.sig))) {
        Add-Result $id 'rejected' 'Signature invalide : ordre ignore'
        Set-Done $id; return
    }
    if ($cmd.agentId -ne $AgentId -or $cmd.type -ne $Type) {
        Add-Result $id 'rejected' 'Ordre destine a une autre machine'
        Set-Done $id; return
    }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if ([int64]$cmd.expires + 3600 -lt $now) {
        Add-Result $id 'rejected' 'Ordre expire'
        Set-Done $id; return
    }
    Set-Done $id

    $delay = [Math]::Max(0, [Math]::Min(600, [int]$cmd.delay))
    $msg   = 'BETNABISO : arret demande par la plateforme. Enregistrez votre travail.'
    try {
        switch ($cmd.action) {
            'shutdown' {
                & shutdown.exe /s /f /t $delay /c $msg | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "shutdown.exe code $LASTEXITCODE" }
                Add-Result $id 'done' "Arret programme dans ${delay}s"
            }
            'restart' {
                & shutdown.exe /r /f /t $delay /c ($msg -replace 'arret', 'redemarrage') | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "shutdown.exe code $LASTEXITCODE" }
                Add-Result $id 'done' "Redemarrage programme dans ${delay}s"
            }
            'cancel' {
                & shutdown.exe /a | Out-Null
                if ($LASTEXITCODE -eq 1116) { Add-Result $id 'done' 'Aucun arret en cours' }
                elseif ($LASTEXITCODE -ne 0) { throw "shutdown.exe code $LASTEXITCODE" }
                else { Add-Result $id 'done' 'Arret annule' }
            }
            'update' {
                Add-Result $id 'done' (Invoke-Update $cmd)
            }
            default { Add-Result $id 'rejected' "Action inconnue : $($cmd.action)" }
        }
    } catch {
        Add-Result $id 'failed' $_.Exception.Message
    }
}

function Invoke-Poll {
    $script:NextPoll = (Get-Date).AddSeconds($script:PollSeconds + (Get-Random -Minimum 0 -Maximum 10))
    try {
        $results = @($script:Results.ToArray())
        $resp = Invoke-Api 'poll' @{
            key = $Key; agentId = $AgentId; type = $Type; version = $ScriptVersion; results = $results
        }
        $script:Results.Clear()
        if ($resp.pollSeconds) { $script:PollSeconds = [Math]::Max(30, [int]$resp.pollSeconds) }
        $hadCommand = $false
        foreach ($c in @($resp.commands)) {
            if ($null -ne $c) { Invoke-SignedCommand $c; $hadCommand = $true }
        }
        # Renvoyer tout de suite le resultat (la machine peut s'eteindre ensuite).
        if ($hadCommand -and $script:Results.Count -gt 0) {
            Invoke-Api 'poll' @{
                key = $Key; agentId = $AgentId; type = $Type; version = $ScriptVersion
                results = @($script:Results.ToArray())
            } | Out-Null
            $script:Results.Clear()
        }
    } catch {
        Write-Log "Interrogation plateforme impossible : $($_.Exception.Message)"
    }

    if ($script:Relaunch) {
        Write-Log 'Redemarrage du heartbeat sur la nouvelle version'
        try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
        Start-Process -FilePath 'wscript.exe' -ArgumentList @("`"$InstallDir\heartbeat_launcher.vbs`"", "`"$AgentId`"", "`"$Type`"")
        exit 0
    }
}

function Wait-WithPolling([int]$seconds) {
    $until = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $until) {
        if ((Get-Date) -ge $script:NextPoll) { Invoke-Poll }
        Start-Sleep -Seconds 1
    }
}

# ── Presence (WebSocket) ────────────────────────────────────────────────────

Write-Log "Demarrage heartbeat v$ScriptVersion"
# Decalage aleatoire au demarrage pour eviter que toutes les machines se connectent en meme temps
Start-Sleep -Seconds (Get-Random -Minimum 0 -Maximum 6)

$backoffSeconds = 5

while ($true) {
    $ws = New-Object System.Net.WebSockets.ClientWebSocket

    try {
        $connectCts = New-Object System.Threading.CancellationTokenSource
        $connectCts.CancelAfter(10000)

        $ws.ConnectAsync([Uri]$WsUri, $connectCts.Token).GetAwaiter().GetResult()

        $authMsg  = @{ agentId = $AgentId; type = $Type; key = $Key } | ConvertTo-Json -Compress
        $sendBuf  = [System.Text.Encoding]::UTF8.GetBytes($authMsg)
        $sendSeg  = New-Object System.ArraySegment[byte] (,$sendBuf)
        $ws.SendAsync($sendSeg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $connectCts.Token).GetAwaiter().GetResult() | Out-Null

        Write-Log 'Connecte, authentification envoyee'
        $backoffSeconds = 5

        $recvBuf  = New-Object byte[] 1024
        $recvSeg  = New-Object System.ArraySegment[byte] (,$recvBuf)
        $recvTask = $null

        # Reception non bloquante : on verifie la connexion chaque seconde et on
        # interroge la plateforme a intervalle regulier, sans gener la presence.
        while ($ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
            if ($null -eq $recvTask) {
                $recvTask = $ws.ReceiveAsync($recvSeg, [System.Threading.CancellationToken]::None)
            }
            if ($recvTask.Wait(1000)) {
                $result   = $recvTask.Result
                $recvTask = $null
                if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
                    Write-Log "Ferme par le serveur : $($result.CloseStatus) $($result.CloseStatusDescription)"
                    break
                } elseif ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Text) {
                    $msg = [System.Text.Encoding]::UTF8.GetString($recvBuf, 0, $result.Count)
                    Write-Log "Recu : $msg"
                }
            }
            if ((Get-Date) -ge $script:NextPoll) { Invoke-Poll }
        }
    } catch {
        $detail = ''
        $ex = $_.Exception
        while ($ex) {
            $detail += " -> $($ex.GetType().Name): $($ex.Message)"
            $ex = $ex.InnerException
        }
        Write-Log "Erreur :$detail"
    } finally {
        try { $ws.Dispose() } catch {}
    }

    Write-Log "Deconnecte, nouvelle tentative dans ${backoffSeconds}s"
    # Pendant l'attente, le controle a distance continue de fonctionner.
    Wait-WithPolling $backoffSeconds
    $backoffSeconds = [Math]::Min($backoffSeconds * 2, 60)
}
