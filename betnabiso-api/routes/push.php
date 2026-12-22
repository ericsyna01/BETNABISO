<?php
// Abonnements aux notifications push (Web Push) de l'utilisateur connecté.
require_once __DIR__ . '/../push.php';

$current = requireAuth();
$m       = method();
$db      = getDB();
$action  = param('action');
ensurePushTable($db);

if ($m === 'GET' && $action === 'key') {
    respond(200, ['publicKey' => getVapidKeys($db)['public']]);
}

if ($m === 'POST' && $action === 'test') {
    pushToUser($db, $current['user_id'], [
        'title' => 'Notifications activées',
        'body'  => 'Vous recevrez une alerte quand une intervention vous est affectée.',
        'url'   => '/dashboard', 'tag' => 'test',
    ]);
    respond(200, ['ok' => true]);
}

if ($m === 'POST') {
    $b        = body();
    $endpoint = trim((string)($b['endpoint'] ?? ''));
    $p256dh   = trim((string)($b['keys']['p256dh'] ?? ''));
    $auth     = trim((string)($b['keys']['auth'] ?? ''));
    if (!preg_match('#^https://#', $endpoint) || strlen($endpoint) > 700 || $p256dh === '' || $auth === ''
        || strlen(b64url_decode($p256dh)) !== 65 || strlen(b64url_decode($auth)) !== 16) {
        respond(400, ['error' => 'Abonnement invalide']);
    }
    // Un même appareil (endpoint) ne peut appartenir qu'à un utilisateur : on
    // le réattribue au compte connecté (cas d'un téléphone partagé).
    $db->prepare('DELETE FROM push_subscriptions WHERE endpoint = ?')->execute([$endpoint]);
    $db->prepare('INSERT INTO push_subscriptions (id, "userId", endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)')
       ->execute([bin2hex(random_bytes(16)), trim($current['user_id']), $endpoint, $p256dh, $auth]);
    respond(201, ['ok' => true]);
}

if ($m === 'DELETE') {
    $endpoint = trim((string)(body()['endpoint'] ?? param('endpoint') ?? ''));
    $db->prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND trim("userId") = ?')
       ->execute([$endpoint, trim($current['user_id'])]);
    respond(200, ['ok' => true]);
}

respond(405, ['error' => 'Méthode non autorisée']);
