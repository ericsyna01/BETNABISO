<?php
const HB_OFFLINE_THRESHOLD = 60;  // secondes sans nouvelle donnee avant de considerer une machine hors ligne
const HB_POLL_IDLE         = 120; // intervalle (s) demande aux clients legacy pas encore migres au WebSocket

$m = method();
$b  = body();
$db = getDB();

// Auto-création table machine_status
if (DB_DRIVER === 'pgsql') {
    $db->exec("CREATE TABLE IF NOT EXISTS machine_status (
        id                  SERIAL PRIMARY KEY,
        agent_id            VARCHAR(100) NOT NULL,
        type                VARCHAR(20)  NOT NULL,
        first_seen          TIMESTAMP    NOT NULL DEFAULT NOW(),
        last_seen           TIMESTAMP    NOT NULL DEFAULT NOW(),
        ip                  VARCHAR(45),
        ip_change_count     INT          NOT NULL DEFAULT 0,
        last_ip_change_at   TIMESTAMP    DEFAULT NULL,
        duplicate_suspected BOOLEAN      NOT NULL DEFAULT FALSE,
        offline_alerted_at  TIMESTAMP    DEFAULT NULL,
        UNIQUE (agent_id, type)
    )");
    $db->exec('ALTER TABLE machine_status ADD COLUMN IF NOT EXISTS first_seen TIMESTAMP NOT NULL DEFAULT NOW()');
    $db->exec('ALTER TABLE machine_status ADD COLUMN IF NOT EXISTS ip_change_count INT NOT NULL DEFAULT 0');
    $db->exec('ALTER TABLE machine_status ADD COLUMN IF NOT EXISTS last_ip_change_at TIMESTAMP DEFAULT NULL');
    $db->exec('ALTER TABLE machine_status ADD COLUMN IF NOT EXISTS duplicate_suspected BOOLEAN NOT NULL DEFAULT FALSE');
    $db->exec('ALTER TABLE machine_status ADD COLUMN IF NOT EXISTS offline_alerted_at TIMESTAMP DEFAULT NULL');
    $db->exec('ALTER TABLE machine_status ADD COLUMN IF NOT EXISTS online_since TIMESTAMP DEFAULT NOW()');
} else {
    $db->exec("CREATE TABLE IF NOT EXISTS machine_status (
        id                  INT AUTO_INCREMENT PRIMARY KEY,
        agent_id            VARCHAR(100) NOT NULL,
        type                VARCHAR(20)  NOT NULL,
        first_seen          DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ip                  VARCHAR(45),
        ip_change_count     INT          NOT NULL DEFAULT 0,
        last_ip_change_at   DATETIME     DEFAULT NULL,
        duplicate_suspected TINYINT(1)   NOT NULL DEFAULT 0,
        offline_alerted_at  DATETIME     DEFAULT NULL,
        UNIQUE KEY uq_agent_type (agent_id, type)
    )");
    foreach (['first_seen' => 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP', 'ip_change_count' => 'INT NOT NULL DEFAULT 0', 'last_ip_change_at' => 'DATETIME DEFAULT NULL', 'duplicate_suspected' => 'TINYINT(1) NOT NULL DEFAULT 0', 'offline_alerted_at' => 'DATETIME DEFAULT NULL'] as $col => $def) {
        $exists = $db->query("SHOW COLUMNS FROM machine_status LIKE '$col'")->fetch();
        if (!$exists) $db->exec("ALTER TABLE machine_status ADD COLUMN $col $def");
    }
}

// ══════════════════════════════════════════════════════════════════════════
//  Contrôle à distance (heartbeat v2) — voir machine-control.php
// ══════════════════════════════════════════════════════════════════════════
require_once __DIR__ . '/../machine-control.php';
$mcAction = param('action');

if (in_array($mcAction, ['poll', 'script', 'command', 'commands', 'fleet', 'bulk-update'], true)) {
    mcEnsureTables($db);
}

// ── Machine : récupère ses ordres et renvoie les résultats des précédents ──
if ($m === 'POST' && $mcAction === 'poll') {
    $agentId = trim((string)($b['agentId'] ?? ''));
    $type    = (string)($b['type'] ?? '');
    if (!mcHeartbeatKeyValid($b['key'] ?? null)) respond(403, ['error' => 'Clé invalide']);
    if ($agentId === '' || strlen($agentId) > 100 || !in_array($type, ['caisse', 'serveur'], true)) {
        respond(400, ['error' => 'Paramètres invalides']);
    }
    $version = substr(preg_replace('/[^0-9A-Za-z.\-]/', '', (string)($b['version'] ?? '')), 0, 20);

    if (DB_DRIVER === 'pgsql') {
        $db->prepare('INSERT INTO machine_scripts (agent_id, type, version, last_poll) VALUES (?, ?, ?, NOW())
                      ON CONFLICT (agent_id, type) DO UPDATE SET version = EXCLUDED.version, last_poll = NOW()')
           ->execute([$agentId, $type, $version]);
    } else {
        $db->prepare('INSERT INTO machine_scripts (agent_id, type, version, last_poll) VALUES (?, ?, ?, NOW())
                      ON DUPLICATE KEY UPDATE version = VALUES(version), last_poll = NOW()')
           ->execute([$agentId, $type, $version]);
    }

    // Résultats des ordres déjà reçus (exécuté / refusé / erreur)
    $results = $b['results'] ?? [];
    if (!is_array($results)) $results = [];
    if (isset($results['id'])) $results = [$results];   // PowerShell peut envoyer un objet seul
    foreach (array_slice($results, 0, 20) as $res) {
        if (!is_array($res)) continue;
        $st = in_array($res['status'] ?? '', ['done', 'failed', 'rejected'], true) ? $res['status'] : null;
        if (!$st || empty($res['id'])) continue;
        $db->prepare('UPDATE machine_commands SET status = ?, result = ?, done_at = NOW()
                      WHERE id = ? AND agent_id = ? AND type = ? AND status IN (\'sent\', \'pending\')')
           ->execute([$st, mb_substr((string)($res['message'] ?? ''), 0, 500), (string)$res['id'], $agentId, $type]);
    }

    $q = $db->prepare("SELECT * FROM machine_commands
                       WHERE agent_id = ? AND type = ? AND status = 'pending' AND expires_at > NOW()
                       ORDER BY created_at ASC LIMIT 5");
    $q->execute([$agentId, $type]);
    $out = [];
    foreach ($q->fetchAll() as $c) {
        $payload = json_decode((string)$c['payload'], true) ?: [];
        $cmd = [
            'id' => $c['id'], 'agentId' => $agentId, 'type' => $type, 'action' => $c['action'],
            'delay' => (int)$c['delay_seconds'], 'expires' => strtotime($c['expires_at']),
            'sha256' => $payload['sha256'] ?? '',
        ];
        $cmd['sig'] = mcSign($db, mcCommandMessage($cmd));
        $out[] = $cmd;
        $db->prepare("UPDATE machine_commands SET status = 'sent', delivered_at = NOW() WHERE id = ?")->execute([$c['id']]);
    }
    if ($out) publishEvent('machine_commands');
    respond(200, ['commands' => $out, 'pollSeconds' => MC_POLL_SECONDS, 'serverTime' => time()]);
}

// ── Machine : télécharge le script à jour (après un ordre « update » signé) ──
if ($m === 'POST' && $mcAction === 'script') {
    if (!mcHeartbeatKeyValid($b['key'] ?? null)) respond(403, ['error' => 'Clé invalide']);
    $s = mcScript($db);
    respond(200, ['version' => $s['version'], 'sha256' => $s['sha256'], 'content' => base64_encode($s['content'])]);
}

// ── Plateforme : donner un ordre à une machine (super admin) ──
if ($m === 'POST' && $mcAction === 'command') {
    $current = requireAuth();
    requireRole(['superadmin'], $current);
    $agentId = trim((string)($b['agentId'] ?? ''));
    $type    = (string)($b['type'] ?? '');
    $action  = (string)($b['action'] ?? '');
    $delay   = max(0, min(600, (int)($b['delay'] ?? 60)));
    if (!in_array($type, ['caisse', 'serveur'], true) || !in_array($action, MC_ACTIONS, true)) {
        respond(400, ['error' => 'Ordre invalide']);
    }
    $ag = $db->prepare('SELECT "nomAgent" AS nom FROM agents WHERE id = ?');
    $ag->execute([$agentId]);
    $agent = $ag->fetch();
    if (!$agent) respond(404, ['error' => 'Agent introuvable']);

    $sc = $db->prepare('SELECT version, last_poll FROM machine_scripts WHERE agent_id = ? AND type = ?');
    $sc->execute([$agentId, $type]);
    if (!$sc->fetch()) {
        respond(409, ['error' => "Cette machine n'a pas encore le nouveau script (heartbeat v2) : mise à jour manuelle requise une fois."]);
    }

    $payload = [];
    if ($action === 'update') $payload['sha256'] = mcScript($db)['sha256'];
    if ($action === 'cancel') {
        // Un arrêt pas encore récupéré par la machine est simplement annulé côté serveur.
        $db->prepare("UPDATE machine_commands SET status = 'cancelled', done_at = NOW()
                      WHERE agent_id = ? AND type = ? AND status = 'pending' AND action IN ('shutdown', 'restart')")
           ->execute([$agentId, $type]);
    }
    $id = bin2hex(random_bytes(16));
    $auteur = trim($current['prenom'] . ' ' . $current['nom']);
    $db->prepare('INSERT INTO machine_commands (id, agent_id, type, action, delay_seconds, payload, status, created_by, expires_at)
                  VALUES (?, ?, ?, ?, ?, ?, \'pending\', ?, ?)')
       ->execute([$id, $agentId, $type, $action, $delay, json_encode($payload), $auteur, date('Y-m-d H:i:s', time() + MC_TTL_SECONDS)]);
    try {
        $db->prepare('INSERT INTO audit_logs (id,"userId","userNom","userRole",action,resource,"resourceId",details,"createdAt")
                      VALUES (?,?,?,?,?,?,?,?,NOW())')
           ->execute([bin2hex(random_bytes(16)), $current['user_id'], $auteur, $current['role'],
                      'MACHINE_' . strtoupper($action), 'machine', $agentId,
                      json_encode(['agent' => $agent['nom'], 'type' => $type, 'delai' => $delay], JSON_UNESCAPED_UNICODE)]);
    } catch (Throwable $e) {}
    publishEvent('machine_commands');
    $r = $db->prepare('SELECT * FROM machine_commands WHERE id = ?');
    $r->execute([$id]);
    respond(201, mcFormat($r->fetch()));
}

// ── Plateforme : proposer la mise à jour du script à toutes les machines v2 ──
if ($m === 'POST' && $mcAction === 'bulk-update') {
    $current = requireAuth();
    requireRole(['superadmin'], $current);
    $s = mcScript($db);
    $rows = $db->query("SELECT agent_id, type, version FROM machine_scripts")->fetchAll();
    $auteur = trim($current['prenom'] . ' ' . $current['nom']);
    $n = 0;
    foreach ($rows as $r) {
        if ($r['version'] === $s['version']) continue;
        $db->prepare('INSERT INTO machine_commands (id, agent_id, type, action, delay_seconds, payload, status, created_by, expires_at)
                      VALUES (?, ?, ?, \'update\', 0, ?, \'pending\', ?, ?)')
           ->execute([bin2hex(random_bytes(16)), $r['agent_id'], $r['type'], json_encode(['sha256' => $s['sha256']]),
                      $auteur, date('Y-m-d H:i:s', time() + 24 * 3600)]);
        $n++;
    }
    respond(200, ['queued' => $n, 'version' => $s['version']]);
}

// ── Plateforme : historique des ordres + version du script d'un agent ──
if ($m === 'GET' && $mcAction === 'commands') {
    requireAuth();
    $agentId = trim((string)param('agentId'));
    $q = $db->prepare('SELECT * FROM machine_commands WHERE agent_id = ? ORDER BY created_at DESC LIMIT 20');
    $q->execute([$agentId]);
    $sc = $db->prepare('SELECT type, version, last_poll FROM machine_scripts WHERE agent_id = ?');
    $sc->execute([$agentId]);
    $scripts = ['caisse' => null, 'serveur' => null];
    foreach ($sc->fetchAll() as $r) {
        $scripts[$r['type']] = [
            'version'  => $r['version'],
            'lastPoll' => date('c', strtotime($r['last_poll'])),
            'active'   => (time() - strtotime($r['last_poll'])) < 5 * MC_POLL_SECONDS,
        ];
    }
    respond(200, [
        'commands'      => array_map('mcFormat', $q->fetchAll()),
        'scripts'       => $scripts,
        'latestVersion' => mcScript($db)['version'],
    ]);
}

// ── Plateforme : état du parc (versions du script) ──
if ($m === 'GET' && $mcAction === 'fleet') {
    requireAuth();
    $latest = mcScript($db)['version'];
    $rows = $db->query('SELECT version, COUNT(*) AS n FROM machine_scripts GROUP BY version')->fetchAll();
    $parVersion = [];
    foreach ($rows as $r) $parVersion[$r['version'] ?: '?'] = (int)$r['n'];
    $total = (int)$db->query('SELECT COUNT(*) FROM machine_status')->fetchColumn();
    respond(200, ['latestVersion' => $latest, 'parVersion' => $parVersion,
                  'v2' => array_sum($parVersion), 'totalMachines' => $total]);
}

// ── POST : synchronisation groupée depuis le service de présence (VPS WebSocket) ──
// Une seule requête, quel que soit le nombre de machines connectées en direct.
// La détection de doublon (même agent connecté depuis deux IP différentes) est
// calculée côté service de présence ; on se contente ici de stocker le résultat.
if ($m === 'POST' && param('action') === 'bulk-sync') {
    $key = $b['key'] ?? '';
    if ($key !== 'AMBT2026!HB') {
        respond(403, ['error' => 'Clé invalide']);
    }
    $online = $b['online'] ?? [];
    if (!is_array($online)) {
        respond(400, ['error' => 'Paramètres invalides']);
    }

    $updated = 0;
    foreach ($online as $entry) {
        $agentId = trim($entry['agentId'] ?? '');
        $type    = $entry['type'] ?? '';
        $ip      = $entry['ip'] ?? '0.0.0.0';
        $dup     = !empty($entry['duplicateSuspected']);
        if (!$agentId || !in_array($type, ['caisse', 'serveur'], true)) continue;

        try {
            $r = $db->prepare("SELECT id FROM agents WHERE id = ? OR identifiant = ? LIMIT 1");
            $r->execute([$agentId, $agentId]);
            $found = $r->fetch();
            if ($found) $agentId = $found['id'];
        } catch (Exception $e) { /* agents table indisponible → on garde l'id tel quel */ }

        if (DB_DRIVER === 'pgsql') {
            // online_since ne recule que si la machine avait dépassé le seuil hors-ligne
            // depuis son dernier ping : ça marque le début d'une nouvelle session continue
            // plutôt que la première connexion jamais vue (first_seen).
            $db->prepare(
                "INSERT INTO machine_status (agent_id, type, first_seen, last_seen, online_since, ip, duplicate_suspected)
                 VALUES (?, ?, NOW(), NOW(), NOW(), ?, ?)
                 ON CONFLICT (agent_id, type) DO UPDATE SET
                    online_since = CASE WHEN EXTRACT(EPOCH FROM (NOW() - machine_status.last_seen)) > " . HB_OFFLINE_THRESHOLD . "
                                        THEN NOW() ELSE machine_status.online_since END,
                    last_seen = NOW(), ip = EXCLUDED.ip,
                    duplicate_suspected = EXCLUDED.duplicate_suspected,
                    offline_alerted_at = NULL"
            )->execute([$agentId, $type, $ip, $dup ? 't' : 'f']);
        } else {
            $db->prepare(
                "INSERT INTO machine_status (agent_id, type, first_seen, last_seen, online_since, ip, duplicate_suspected)
                 VALUES (?, ?, NOW(), NOW(), NOW(), ?, ?)
                 ON DUPLICATE KEY UPDATE
                    online_since = IF(TIMESTAMPDIFF(SECOND, last_seen, NOW()) > " . HB_OFFLINE_THRESHOLD . ", NOW(), online_since),
                    last_seen = NOW(), ip = VALUES(ip),
                    duplicate_suspected = VALUES(duplicate_suspected),
                    offline_alerted_at = NULL"
            )->execute([$agentId, $type, $ip, $dup ? 1 : 0]);
        }
        $updated++;
    }
    if ($updated > 0) publishEvent('machine_status');
    respond(200, ['status' => 'ok', 'updated' => $updated]);
}

// ── POST : ping legacy (clients pas encore migrés vers le service de présence) ──
// N'écrit plus en base : le bulk-sync du VPS est désormais la seule source de vérité
// pour le statut. On répond juste pour que le client legacy espace ses tentatives.
if ($m === 'POST') {
    $key     = $b['key']     ?? '';
    $agentId = trim($b['agentId'] ?? '');
    $type    = $b['type']    ?? '';

    if ($key !== 'AMBT2026!HB') {
        respond(403, ['error' => 'Clé invalide']);
    }
    if (!$agentId || !in_array($type, ['caisse', 'serveur'], true)) {
        respond(400, ['error' => 'Paramètres invalides']);
    }
    if (strcasecmp($agentId, 'REMPLACER_ICI') === 0) {
        respond(400, ['error' => "AGENT_ID non configuré : ouvrir le fichier .bat et remplacer REMPLACER_ICI par l'identifiant réel de l'agent"]);
    }

    // Log temporaire pour identifier quelles machines legacy pingent encore, le temps de la migration.
    @file_put_contents(
        __DIR__ . '/../legacy_pings.log',
        date('Y-m-d H:i:s') . " ip={$_SERVER['REMOTE_ADDR']} agentId=$agentId type=$type\n",
        FILE_APPEND
    );

    respond(200, ['status' => 'inactive', 'nextPollSeconds' => HB_POLL_IDLE]);
}

// ── GET /heartbeat/summary : comptage global ──────────────────────────────────
if ($m === 'GET' && ($GLOBALS['path_id'] ?? '') === 'summary') {
    requireAuth();
    if ($cached = cacheGet('hb:summary')) respond(200, $cached);

    $seuil    = date('Y-m-d H:i:s', time() - HB_OFFLINE_THRESHOLD);
    $seuil24h = date('Y-m-d H:i:s', time() - 86400);
    $stmt  = $db->prepare(
        "SELECT
           SUM(CASE WHEN type='caisse'  AND last_seen >= ? THEN 1 ELSE 0 END) AS caisse_online,
           SUM(CASE WHEN type='serveur' AND last_seen >= ? THEN 1 ELSE 0 END) AS serveur_online,
           COUNT(DISTINCT agent_id) AS total_monitored,
           SUM(CASE WHEN duplicate_suspected THEN 1 ELSE 0 END) AS duplicates_suspected,
           COUNT(DISTINCT CASE WHEN last_seen >= ? AND online_since <= ? THEN agent_id END) AS long_online_agents
         FROM machine_status"
    );
    $stmt->execute([$seuil, $seuil, $seuil, $seuil24h]);
    $r = $stmt->fetch(PDO::FETCH_ASSOC);
    $data = [
        'caisseOnline'        => (int)($r['caisse_online']         ?? 0),
        'serveurOnline'       => (int)($r['serveur_online']        ?? 0),
        'totalMonitored'      => (int)($r['total_monitored']       ?? 0),
        'duplicatesSuspected' => (int)($r['duplicates_suspected']  ?? 0),
        'longOnlineAgents'    => (int)($r['long_online_agents']    ?? 0),
    ];
    cacheSet('hb:summary', $data, 5);
    respond(200, $data);
}

// ── GET /heartbeat/all : statut de toutes les machines ───────────────────────
if ($m === 'GET' && ($GLOBALS['path_id'] ?? '') === 'all') {
    requireAuth();
    if ($cached = cacheGet('hb:all')) respond(200, $cached);

    $stmt = $db->query("SELECT agent_id, type, first_seen, last_seen, online_since, ip, duplicate_suspected FROM machine_status");
    $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

    $result = [];
    foreach ($rows as $row) {
        $aid       = $row['agent_id'];
        $lastTs    = strtotime($row['last_seen']);
        $firstTs   = strtotime($row['first_seen']);
        $onlineTs  = strtotime($row['online_since']);
        $diff      = time() - $lastTs;
        $online    = $diff < HB_OFFLINE_THRESHOLD;
        if (!isset($result[$aid])) $result[$aid] = ['caisse' => null, 'serveur' => null];
        $result[$aid][$row['type']] = [
            'online'             => $online,
            'minutesAgo'         => (int)floor($diff / 60),
            'ip'                 => $row['ip'],
            'duplicateSuspected' => (bool)$row['duplicate_suspected'],
            // Incoherent pour les agents migres (colonne ajoutee apres leur premier ping reel) → on cache
            'firstSeen'          => $firstTs <= $lastTs ? date('c', $firstTs) : null,
            // Duree de la session en cours (reinitialisee des qu'un ping arrive apres une coupure) ;
            // n'a de sens que si la machine est actuellement en ligne.
            'onlineSince'        => ($online && $onlineTs <= $lastTs) ? date('c', $onlineTs) : null,
        ];
    }
    cacheSet('hb:all', $result, 5);
    respond(200, $result);
}

// ── GET /heartbeat/{agentId} : statut d'un agent ─────────────────────────────
if ($m === 'GET') {
    requireAuth();
    $agentId = $GLOBALS['path_id'] ?? param('agentId');
    if (!$agentId) respond(400, ['error' => 'agentId requis']);

    $stmt = $db->prepare("SELECT type, first_seen, last_seen, online_since, ip, duplicate_suspected FROM machine_status WHERE agent_id = ?");
    $stmt->execute([$agentId]);
    $rows = $stmt->fetchAll();

    $seuil = HB_OFFLINE_THRESHOLD;
    $result = ['caisse' => null, 'serveur' => null];

    foreach ($rows as $row) {
        $ts       = strtotime($row['last_seen']);
        $firstTs  = strtotime($row['first_seen']);
        $onlineTs = strtotime($row['online_since']);
        $diff     = time() - $ts;
        $online   = $diff < $seuil;
        $result[$row['type']] = [
            'online'             => $online,
            'lastSeen'           => date('c', $ts),
            'minutesAgo'         => (int)floor($diff / 60),
            'ip'                 => $row['ip'],
            'duplicateSuspected' => (bool)$row['duplicate_suspected'],
            // Incoherent pour les agents migres (colonne ajoutee apres leur premier ping reel) → on cache
            'firstSeen'          => $firstTs <= $ts ? date('c', $firstTs) : null,
            'onlineSince'        => ($online && $onlineTs <= $ts) ? date('c', $onlineTs) : null,
        ];
    }

    respond(200, $result);
}

// ── GET /heartbeat (tous les agents) ─────────────────────────────────────────
respond(405, ['error' => 'Méthode non autorisée']);
