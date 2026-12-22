<?php
/**
 * Contrôle à distance des machines (caisse / serveur) équipées du heartbeat v2.
 *
 * Principe :
 *  - la plateforme dépose un ordre (éteindre, redémarrer, annuler, mettre à jour) ;
 *  - le script de la machine interroge l'API toutes les ~60 s, reçoit l'ordre et
 *    ne l'exécute que si sa SIGNATURE RSA est valide (clé publique intégrée au
 *    script) : la clé partagée du heartbeat ne suffit pas à commander une machine ;
 *  - la machine renvoie le résultat, visible sur la fiche de l'agent.
 *
 * La clé privée est générée au premier usage et stockée en base (app_settings),
 * jamais dans le dépôt.
 */
require_once __DIR__ . '/platform-settings.php';

const MC_ACTIONS        = ['shutdown', 'restart', 'cancel', 'update'];
const MC_TTL_SECONDS    = 15 * 60;   // un ordre non récupéré expire au bout de 15 min
const MC_POLL_SECONDS   = 60;        // intervalle d'interrogation demandé aux machines
const MC_SCRIPT_FILE    = __DIR__ . '/machine/heartbeat.ps1';
const MC_PUBKEY_MARKER  = '__AMBT_SIGNING_PUBKEY__';

function mcEnsureTables(PDO $db): void {
    static $done = false;
    if ($done) return;
    if (DB_DRIVER === 'pgsql') {
        $db->exec('CREATE TABLE IF NOT EXISTS machine_commands (
            id            VARCHAR(64)  PRIMARY KEY,
            agent_id      VARCHAR(100) NOT NULL,
            type          VARCHAR(20)  NOT NULL,
            action        VARCHAR(20)  NOT NULL,
            delay_seconds INT          NOT NULL DEFAULT 60,
            payload       TEXT,
            status        VARCHAR(20)  NOT NULL DEFAULT \'pending\',
            result        TEXT,
            created_by    VARCHAR(150),
            created_at    TIMESTAMP    NOT NULL DEFAULT NOW(),
            expires_at    TIMESTAMP    NOT NULL,
            delivered_at  TIMESTAMP,
            done_at       TIMESTAMP
        )');
        $db->exec('CREATE INDEX IF NOT EXISTS idx_mc_agent ON machine_commands (agent_id, type, status)');
        $db->exec('CREATE TABLE IF NOT EXISTS machine_scripts (
            agent_id   VARCHAR(100) NOT NULL,
            type       VARCHAR(20)  NOT NULL,
            version    VARCHAR(20),
            last_poll  TIMESTAMP    NOT NULL DEFAULT NOW(),
            PRIMARY KEY (agent_id, type)
        )');
    } else {
        $db->exec('CREATE TABLE IF NOT EXISTS machine_commands (
            id            VARCHAR(64)  PRIMARY KEY,
            agent_id      VARCHAR(100) NOT NULL,
            type          VARCHAR(20)  NOT NULL,
            action        VARCHAR(20)  NOT NULL,
            delay_seconds INT          NOT NULL DEFAULT 60,
            payload       TEXT,
            status        VARCHAR(20)  NOT NULL DEFAULT \'pending\',
            result        TEXT,
            created_by    VARCHAR(150),
            created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
            expires_at    DATETIME     NOT NULL,
            delivered_at  DATETIME,
            done_at       DATETIME,
            KEY idx_mc_agent (agent_id, type, status)
        )');
        $db->exec('CREATE TABLE IF NOT EXISTS machine_scripts (
            agent_id   VARCHAR(100) NOT NULL,
            type       VARCHAR(20)  NOT NULL,
            version    VARCHAR(20),
            last_poll  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (agent_id, type)
        )');
    }
    $done = true;
}

/** Clé de signature RSA (privée PEM + publique au format XML .NET). */
function mcSigningKey(PDO $db): array {
    ensureSettingsTable($db);
    $st = $db->prepare('SELECT valeur FROM app_settings WHERE cle = ?');
    $st->execute(['machine_signing']);
    $v = json_decode((string)$st->fetchColumn(), true);
    if (is_array($v) && !empty($v['privatePem']) && !empty($v['publicXml'])) return $v;

    $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_RSA, 'private_key_bits' => 2048]);
    openssl_pkey_export($key, $pem);
    $rsa = openssl_pkey_get_details($key)['rsa'];
    $xml = '<RSAKeyValue><Modulus>' . base64_encode($rsa['n']) . '</Modulus><Exponent>'
         . base64_encode($rsa['e']) . '</Exponent></RSAKeyValue>';
    $v = ['privatePem' => $pem, 'publicXml' => $xml];
    $db->prepare('INSERT INTO app_settings (cle, valeur) VALUES (?, ?)')->execute(['machine_signing', json_encode($v)]);
    return $v;
}

function mcSign(PDO $db, string $message): string {
    openssl_sign($message, $sig, openssl_pkey_get_private(mcSigningKey($db)['privatePem']), OPENSSL_ALGO_SHA256);
    return base64_encode($sig);
}

/** Texte exact signé pour un ordre — doit correspondre à celui reconstruit par le script. */
function mcCommandMessage(array $c): string {
    return implode('|', ['AMBT-CMD', 'v1', $c['id'], $c['agentId'], $c['type'], $c['action'],
                         (string)$c['delay'], (string)$c['expires'], $c['sha256'] ?? '']);
}

/** Script heartbeat à jour, avec la clé publique de CE serveur intégrée. */
function mcScript(PDO $db): array {
    $raw = (string)@file_get_contents(MC_SCRIPT_FILE);
    if ($raw === '') return ['content' => '', 'sha256' => '', 'version' => null];
    $content = str_replace(MC_PUBKEY_MARKER, mcSigningKey($db)['publicXml'], $raw);
    preg_match("/\\\$ScriptVersion\\s*=\\s*'([^']+)'/", $content, $mm);
    return ['content' => $content, 'sha256' => hash('sha256', $content), 'version' => $mm[1] ?? null];
}

function mcHeartbeatKeyValid(?string $key): bool {
    return is_string($key) && hash_equals('AMBT2026!HB', $key);
}

/** Formate une ligne machine_commands pour la plateforme. */
function mcFormat(array $r): array {
    $iso = fn($v) => $v ? date('c', strtotime($v)) : null;
    $status = $r['status'];
    if ($status === 'pending' && strtotime($r['expires_at']) < time()) $status = 'expired';
    return [
        'id'          => $r['id'],
        'agentId'     => $r['agent_id'],
        'type'        => $r['type'],
        'action'      => $r['action'],
        'delay'       => (int)$r['delay_seconds'],
        'status'      => $status,
        'result'      => $r['result'],
        'createdBy'   => $r['created_by'],
        'createdAt'   => $iso($r['created_at']),
        'deliveredAt' => $iso($r['delivered_at']),
        'doneAt'      => $iso($r['done_at']),
    ];
}
