<?php
// Réglages / permissions de la plateforme — lecture pour tous, écriture super admin.
require_once __DIR__ . '/../platform-settings.php';

$current = requireAuth();
$m       = method();
$db      = getDB();

if ($m === 'GET') {
    respond(200, getPlatformSettings($db));
}

if ($m === 'PUT' || $m === 'PATCH') {
    requireRole(['superadmin'], $current);
    $b      = body();
    $before = getPlatformSettings($db);
    $auteur = trim($current['prenom'] . ' ' . $current['nom']);

    $updates = [];
    foreach (['affectationSuperadmin', 'suppressionAdmin'] as $flag) {
        if (array_key_exists($flag, $b)) $updates[$flag] = (bool)$b[$flag];
    }
    if (isset($b['autoInterventions']) && is_array($b['autoInterventions'])) {
        $auto = $before['autoInterventions'];
        foreach ($auto as $role => $_) {
            if (array_key_exists($role, $b['autoInterventions'])) $auto[$role] = (bool)$b['autoInterventions'][$role];
        }
        $updates['autoInterventions'] = $auto;
    }
    if (!$updates) respond(400, ['error' => 'Aucun réglage reconnu']);

    foreach ($updates as $cle => $val) {
        $json = json_encode($val);
        if (DB_DRIVER === 'pgsql') {
            $db->prepare('INSERT INTO app_settings (cle, valeur, "updatedAt", "updatedBy") VALUES (?, ?, NOW(), ?)
                          ON CONFLICT (cle) DO UPDATE SET valeur = EXCLUDED.valeur, "updatedAt" = NOW(), "updatedBy" = EXCLUDED."updatedBy"')
               ->execute([$cle, $json, $auteur]);
        } else {
            $db->prepare('INSERT INTO app_settings (cle, valeur, updatedAt, updatedBy) VALUES (?, ?, NOW(), ?)
                          ON DUPLICATE KEY UPDATE valeur = VALUES(valeur), updatedAt = NOW(), updatedBy = VALUES(updatedBy)')
               ->execute([$cle, $json, $auteur]);
        }
    }

    $after = getPlatformSettings($db);
    try {
        $db->prepare(
            'INSERT INTO audit_logs (id,"userId","userNom","userRole",action,resource,"resourceId",details,"createdAt")
             VALUES (?,?,?,?,?,?,?,?,NOW())'
        )->execute([
            bin2hex(random_bytes(16)), $current['user_id'], $auteur, $current['role'],
            'update', 'settings', 'permissions', json_encode(['avant' => $before, 'apres' => $after], JSON_UNESCAPED_UNICODE),
        ]);
    } catch (\Throwable $e) { error_log('audit settings: ' . $e->getMessage()); }

    publishEvent('settings');
    respond(200, $after);
}

respond(405, ['error' => 'Méthode non autorisée']);
