<?php
/**
 * Notifications push (Web Push, RFC 8030 / 8291 / 8292) sans dépendance externe.
 *
 * - Les clés VAPID sont générées au premier usage et stockées dans app_settings
 *   (jamais dans le dépôt).
 * - Le contenu est chiffré en aes128gcm avec les clés de l'abonnement du navigateur.
 * - Best-effort : un échec d'envoi n'interrompt jamais la requête appelante.
 */
require_once __DIR__ . '/platform-settings.php';

function b64url_encode(string $bin): string { return rtrim(strtr(base64_encode($bin), '+/', '-_'), '='); }
function b64url_decode(string $txt): string {
    $txt = strtr($txt, '-_', '+/');
    return base64_decode($txt . str_repeat('=', (4 - strlen($txt) % 4) % 4)) ?: '';
}

function ensurePushTable(PDO $db): void {
    static $done = false;
    if ($done) return;
    if (DB_DRIVER === 'pgsql') {
        $db->exec('CREATE TABLE IF NOT EXISTS push_subscriptions (
            id          VARCHAR(64)  PRIMARY KEY,
            "userId"    VARCHAR(64)  NOT NULL,
            endpoint    VARCHAR(700) NOT NULL UNIQUE,
            p256dh      VARCHAR(200) NOT NULL,
            auth        VARCHAR(100) NOT NULL,
            "createdAt" TIMESTAMP    NOT NULL DEFAULT NOW()
        )');
        $db->exec('CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions ("userId")');
    } else {
        $db->exec('CREATE TABLE IF NOT EXISTS push_subscriptions (
            id        VARCHAR(64)  PRIMARY KEY,
            userId    VARCHAR(64)  NOT NULL,
            endpoint  VARCHAR(700) NOT NULL,
            p256dh    VARCHAR(200) NOT NULL,
            auth      VARCHAR(100) NOT NULL,
            createdAt DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_push_endpoint (endpoint(255)),
            KEY idx_push_user (userId)
        )');
    }
    $done = true;
}

/** Point EC P-256 brut (65 octets, 0x04||X||Y) → clé publique PEM. */
function ecRawToPem(string $raw): string {
    $der = hex2bin('3059301306072a8648ce3d020106082a8648ce3d030107034200') . $raw;
    return "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
}

/** Clé EC OpenSSL → point public brut 65 octets. */
function ecKeyToRaw($key): string {
    $d = openssl_pkey_get_details($key)['ec'];
    return "\x04" . str_pad($d['x'], 32, "\0", STR_PAD_LEFT) . str_pad($d['y'], 32, "\0", STR_PAD_LEFT);
}

function newEcKey() {
    return openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC]);
}

/** Clés VAPID {public (b64url brut), privatePem}, créées au premier appel. */
function getVapidKeys(PDO $db): array {
    ensureSettingsTable($db);
    $st = $db->prepare('SELECT valeur FROM app_settings WHERE cle = ?');
    $st->execute(['vapid']);
    $v = json_decode((string)$st->fetchColumn(), true);
    if (is_array($v) && !empty($v['public']) && !empty($v['privatePem'])) return $v;

    $key = newEcKey();
    openssl_pkey_export($key, $pem);
    $v = ['public' => b64url_encode(ecKeyToRaw($key)), 'privatePem' => $pem];
    $db->prepare('INSERT INTO app_settings (cle, valeur) VALUES (?, ?)')->execute(['vapid', json_encode($v)]);
    return $v;
}

/** Signature DER ECDSA → format brut R||S (64 octets) attendu par JWT ES256. */
function derToJose(string $der): string {
    $pos = 2;
    if (ord($der[1]) & 0x80) $pos += ord($der[1]) & 0x7f;
    $out = '';
    for ($i = 0; $i < 2; $i++) {
        $pos++; // 0x02
        $len = ord($der[$pos++]);
        $int = substr($der, $pos, $len);
        $pos += $len;
        $out .= str_pad(ltrim($int, "\0"), 32, "\0", STR_PAD_LEFT);
    }
    return $out;
}

function vapidAuthHeader(array $vapid, string $endpoint): string {
    $p = parse_url($endpoint);
    $aud = $p['scheme'] . '://' . $p['host'] . (isset($p['port']) ? ':' . $p['port'] : '');
    $hdr = b64url_encode(json_encode(['typ' => 'JWT', 'alg' => 'ES256']));
    $pl  = b64url_encode(json_encode(['aud' => $aud, 'exp' => time() + 12 * 3600, 'sub' => 'mailto:support@betnabiso.local']));
    openssl_sign("$hdr.$pl", $sig, openssl_pkey_get_private($vapid['privatePem']), OPENSSL_ALGO_SHA256);
    return 'vapid t=' . "$hdr.$pl." . b64url_encode(derToJose($sig)) . ', k=' . $vapid['public'];
}

/** Chiffrement aes128gcm (RFC 8291) du contenu pour un abonnement. */
function encryptPushPayload(string $payload, string $p256dhB64, string $authB64): string {
    $uaPub   = b64url_decode($p256dhB64);
    $authSec = b64url_decode($authB64);
    $local   = newEcKey();
    $asPub   = ecKeyToRaw($local);
    $ecdh    = openssl_pkey_derive(openssl_pkey_get_public(ecRawToPem($uaPub)), $local);
    if ($ecdh === false) throw new RuntimeException('ECDH impossible');

    $ikm   = hash_hkdf('sha256', $ecdh, 32, "WebPush: info\0" . $uaPub . $asPub, $authSec);
    $salt  = random_bytes(16);
    $cek   = hash_hkdf('sha256', $ikm, 16, "Content-Encoding: aes128gcm\0", $salt);
    $nonce = hash_hkdf('sha256', $ikm, 12, "Content-Encoding: nonce\0", $salt);
    $ct    = openssl_encrypt($payload . "\x02", 'aes-128-gcm', $cek, OPENSSL_RAW_DATA, $nonce, $tag);
    return $salt . pack('N', 4096) . chr(strlen($asPub)) . $asPub . $ct . $tag;
}

/** Envoie un push à un abonnement. Retourne le code HTTP (0 si échec réseau). */
function sendWebPush(array $vapid, array $sub, string $payload): int {
    $body = encryptPushPayload($payload, $sub['p256dh'], $sub['auth']);
    $ctx = stream_context_create(['http' => [
        'method'        => 'POST',
        'header'        => implode("\r\n", [
            'Content-Type: application/octet-stream',
            'Content-Encoding: aes128gcm',
            'TTL: 86400',
            'Urgency: high',
            'Authorization: ' . vapidAuthHeader($vapid, $sub['endpoint']),
            'Content-Length: ' . strlen($body),
        ]),
        'content'       => $body,
        'timeout'       => 4,
        'ignore_errors' => true,
    ]]);
    @file_get_contents($sub['endpoint'], false, $ctx);
    $status = 0;
    foreach ($http_response_header ?? [] as $h) {
        if (preg_match('#^HTTP/\S+\s+(\d{3})#', $h, $m)) $status = (int)$m[1];
    }
    return $status;
}

/**
 * Notifie un utilisateur sur tous ses appareils abonnés.
 * $data : title, body, url (chemin dans l'application), tag (optionnel).
 */
function pushToUser(PDO $db, ?string $userId, array $data): void {
    $userId = trim((string)$userId);
    if ($userId === '') return;
    try {
        ensurePushTable($db);
        $st = $db->prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE trim("userId") = ?');
        $st->execute([$userId]);
        $subs = $st->fetchAll();
        if (!$subs) return;
        $vapid   = getVapidKeys($db);
        $payload = json_encode($data + ['url' => '/', 'tag' => 'betnabiso'], JSON_UNESCAPED_UNICODE);
        foreach ($subs as $s) {
            $code = sendWebPush($vapid, $s, $payload);
            if ($code === 404 || $code === 410) {
                // Abonnement expiré ou désinstallé : on le retire.
                $db->prepare('DELETE FROM push_subscriptions WHERE id = ?')->execute([$s['id']]);
            } elseif ($code >= 400 || $code === 0) {
                error_log("push: HTTP $code pour l'abonnement {$s['id']}");
            }
        }
    } catch (Throwable $e) {
        error_log('push: ' . $e->getMessage());
    }
}

/**
 * Met un push en file : il part APRÈS l'envoi de la réponse HTTP au client
 * (fastcgi_finish_request), pour ne jamais ralentir l'action de l'utilisateur.
 */
function queuePush(?string $userId, array $data): void {
    static $queue = null;
    if (trim((string)$userId) === '') return;
    if ($queue === null) {
        $queue = [];
        register_shutdown_function(function () use (&$queue) {
            if (!$queue) return;
            if (function_exists('fastcgi_finish_request')) @fastcgi_finish_request();
            try { $db = getDB(); } catch (Throwable $e) { return; }
            foreach ($queue as [$uid, $d]) pushToUser($db, $uid, $d);
        });
    }
    $queue[] = [$userId, $data];
}
