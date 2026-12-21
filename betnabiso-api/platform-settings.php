<?php
/**
 * Réglages de la plateforme pilotés par le super admin (permissions).
 * Partagé entre routes/settings.php et routes/interventions.php.
 *
 * Stockage : une ligne par clé dans app_settings, valeur en JSON.
 */

const PLATFORM_SETTINGS_DEFAULTS = [
    // Le support (et les admins) peuvent affecter une intervention à un super admin.
    'affectationSuperadmin' => false,
    // Les admins peuvent supprimer des interventions (de leur zone s'ils sont scopés).
    'suppressionAdmin'      => false,
    // Rôles autorisés à créer une intervention pour eux-mêmes (auto-intervention).
    'autoInterventions'     => ['technicien' => true, 'support' => false, 'admin' => true],
];

function ensureSettingsTable(PDO $db): void {
    static $done = false;
    if ($done) return;
    if (DB_DRIVER === 'pgsql') {
        $db->exec('CREATE TABLE IF NOT EXISTS app_settings (
            cle         VARCHAR(64) PRIMARY KEY,
            valeur      TEXT,
            "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW(),
            "updatedBy" VARCHAR(150)
        )');
    } else {
        $db->exec('CREATE TABLE IF NOT EXISTS app_settings (
            cle       VARCHAR(64) PRIMARY KEY,
            valeur    TEXT,
            updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updatedBy VARCHAR(150)
        )');
    }
    $done = true;
}

function getPlatformSettings(PDO $db): array {
    ensureSettingsTable($db);
    $out = PLATFORM_SETTINGS_DEFAULTS;
    foreach ($db->query('SELECT cle, valeur FROM app_settings')->fetchAll() as $r) {
        $k = $r['cle'];
        if (!array_key_exists($k, $out)) continue;
        $v = json_decode((string)$r['valeur'], true);
        if (is_array($out[$k])) {
            if (is_array($v)) {
                foreach ($out[$k] as $sub => $def) {
                    if (array_key_exists($sub, $v)) $out[$k][$sub] = (bool)$v[$sub];
                }
            }
        } else {
            $out[$k] = (bool)$v;
        }
    }
    return $out;
}

/** L'utilisateur courant peut-il créer une intervention pour lui-même ? */
function canAutoIntervention(array $settings, array $user): bool {
    $roles = $user['roles'] ?? [$user['role']];
    if (in_array('superadmin', $roles, true)) return true;
    foreach ($roles as $r) {
        if (!empty($settings['autoInterventions'][$r])) return true;
    }
    return false;
}

/** Le compte cible est-il un super admin ? */
function isSuperadminUser(PDO $db, ?string $userId): bool {
    $userId = trim((string)$userId);
    if ($userId === '') return false;
    $st = $db->prepare('SELECT role, roles FROM users WHERE id = ?');
    $st->execute([$userId]);
    $u = $st->fetch();
    if (!$u) return false;
    $roles = !empty($u['roles']) ? (json_decode($u['roles'], true) ?: []) : [];
    $roles[] = $u['role'];
    return in_array('superadmin', $roles, true);
}

/**
 * Refuse l'affectation à un super admin si la permission est coupée
 * (sauf si c'est un super admin qui affecte).
 */
function enforceSuperadminTarget(PDO $db, array $current, ?string $targetId): void {
    $roles = $current['roles'] ?? [$current['role']];
    if (in_array('superadmin', $roles, true)) return;
    if (!isSuperadminUser($db, $targetId)) return;
    if (!getPlatformSettings($db)['affectationSuperadmin']) {
        respond(403, ['error' => "L'affectation au super admin n'est pas autorisée. Le super admin peut l'activer dans Administration › Permissions."]);
    }
}
