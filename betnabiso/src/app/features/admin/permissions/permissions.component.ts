import { Component, computed, inject, signal } from '@angular/core';
import { MatCardModule } from '@angular/material/card';
import { MatIconModule } from '@angular/material/icon';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatButtonModule } from '@angular/material/button';
import { MatTooltipModule } from '@angular/material/tooltip';
import { HeartbeatService, MachineFleet } from '../../../core/services/heartbeat.service';
import { ConfirmService } from '../../../core/services/confirm.service';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { AutoInterventionRole, SettingsService } from '../../../core/services/settings.service';
import { UserService } from '../../../core/services/user.service';

@Component({
  selector: 'app-permissions',
  standalone: true,
  imports: [MatCardModule, MatIconModule, MatSlideToggleModule, MatSnackBarModule, MatButtonModule, MatTooltipModule],
  template: `
    <div class="perm-page">
      <p class="perm-intro">
        <mat-icon>verified_user</mat-icon>
        Ces réglages s'appliquent à toute la plateforme. Seul le super admin peut les modifier ;
        le serveur refuse toute action non autorisée, même si quelqu'un contourne l'interface.
      </p>

      <!-- Affectation au super admin -->
      <mat-card class="perm-card">
        <div class="perm-head">
          <div class="perm-icon blue"><mat-icon>forward_to_inbox</mat-icon></div>
          <div class="perm-text">
            <h3>Affecter des interventions au super admin</h3>
            <p>
              Quand c'est activé, le support (et les admins) voient le super admin dans la liste
              « Affecter » et dans la réaffectation, et peuvent lui envoyer des interventions.
            </p>
            @if (superadmins().length) {
              <p class="perm-meta">
                Concerné : {{ superadmins().join(', ') }}
              </p>
            }
          </div>
          <mat-slide-toggle color="primary"
                            [checked]="settings().affectationSuperadmin"
                            [disabled]="saving()"
                            (change)="setAffectation($event.checked)">
          </mat-slide-toggle>
        </div>
      </mat-card>

      <!-- Suppression par les admins -->
      <mat-card class="perm-card">
        <div class="perm-head">
          <div class="perm-icon red"><mat-icon>delete_forever</mat-icon></div>
          <div class="perm-text">
            <h3>Suppression des interventions par les admins</h3>
            <p>
              Quand c'est activé, les admins voient l'option « Supprimer » sur les interventions
              (limitée à leur zone s'ils en ont une). La suppression est définitive et reste tracée
              dans le Journal d'audit. Le super admin garde toujours ce droit.
            </p>
          </div>
          <mat-slide-toggle color="primary"
                            [checked]="settings().suppressionAdmin"
                            [disabled]="saving()"
                            (change)="setSuppression($event.checked)">
          </mat-slide-toggle>
        </div>
      </mat-card>

      <!-- Parc de machines (contrôle à distance) -->
      <mat-card class="perm-card">
        <div class="perm-head">
          <div class="perm-icon purple"><mat-icon>settings_remote</mat-icon></div>
          <div class="perm-text">
            <h3>Contrôle à distance des machines</h3>
            <p>
              Éteindre, redémarrer ou mettre à jour une caisse / un serveur depuis la fiche de l'agent
              (réservé au super admin). Chaque machine doit d'abord recevoir une fois le nouveau script
              (UPDATE_HEARTBEAT.bat) ; les mises à jour suivantes se font ensuite d'ici.
            </p>
            @if (fleet(); as f) {
              <p class="perm-meta">
                {{ f.v2 }} machine(s) sur {{ f.totalMachines }} avec le nouveau script ·
                dernière version : v{{ f.latestVersion }}
                @for (v of versions(); track v.k) { · v{{ v.k }} : {{ v.n }} }
              </p>
            }
          </div>
          <button mat-stroked-button [disabled]="saving() || !aMettreAJour()" (click)="bulkUpdate()"
                  matTooltip="Envoie la nouvelle version signée à toutes les machines qui ont une version plus ancienne">
            <mat-icon>system_update_alt</mat-icon> Tout mettre à jour
          </button>
        </div>
      </mat-card>

      <!-- Auto-interventions -->
      <mat-card class="perm-card">
        <div class="perm-head">
          <div class="perm-icon green"><mat-icon>person_add_alt</mat-icon></div>
          <div class="perm-text">
            <h3>Auto-interventions</h3>
            <p>
              Permet à un utilisateur de créer lui-même une intervention à son nom
              (menu « Nouvelle intervention »), sans passer par une affectation du support.
              Le super admin garde toujours ce droit.
            </p>
          </div>
        </div>
        <div class="role-list">
          @for (r of roles; track r.key) {
            <div class="role-row">
              <mat-icon class="role-ic">{{ r.icon }}</mat-icon>
              <div class="role-text">
                <span class="role-name">{{ r.label }}</span>
                <span class="role-desc">{{ r.desc }}</span>
              </div>
              <span class="role-state" [class.on]="settings().autoInterventions[r.key]">
                {{ settings().autoInterventions[r.key] ? 'Autorisé' : 'Bloqué' }}
              </span>
              <mat-slide-toggle color="primary"
                                [checked]="settings().autoInterventions[r.key]"
                                [disabled]="saving()"
                                (change)="setAuto(r.key, $event.checked)">
              </mat-slide-toggle>
            </div>
          }
        </div>
      </mat-card>
    </div>
  `,
  styles: [`
    .perm-page { display: flex; flex-direction: column; gap: 16px; max-width: 860px; }
    .perm-intro {
      display: flex; gap: 10px; align-items: flex-start; margin: 0;
      background: #eef5fc; color: #1a3a5c; border-radius: 10px; padding: 12px 14px; font-size: 13px;
      mat-icon { color: #1565c0; flex-shrink: 0; }
    }
    .perm-card { padding: 18px 20px; border-radius: 12px; }
    .perm-head { display: flex; gap: 14px; align-items: flex-start; }
    .perm-icon {
      width: 42px; height: 42px; border-radius: 10px; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center;
      &.blue  { background: #e3f0fc; color: #1565c0; }
      &.green { background: #e6f4ea; color: #2e7d32; }
      &.red   { background: #fdecea; color: #c62828; }
      &.purple { background: #ede7f6; color: #5e35b1; }
    }
    .perm-text { flex: 1; min-width: 0;
      h3 { margin: 0 0 4px; font-size: 15px; font-weight: 600; color: #1a3a5c; }
      p  { margin: 0; font-size: 13px; color: #5a6b7c; line-height: 1.45; }
    }
    .perm-meta { margin-top: 6px !important; font-size: 12px !important; color: #8a99a8 !important; }
    .role-list { margin-top: 14px; border-top: 1px solid #eef1f4; }
    .role-row {
      display: flex; align-items: center; gap: 12px; padding: 12px 4px;
      border-bottom: 1px solid #f3f5f7;
      &:last-child { border-bottom: none; }
    }
    .role-ic { color: #5a6b7c; }
    .role-text { flex: 1; min-width: 0; display: flex; flex-direction: column;
      .role-name { font-weight: 600; font-size: 14px; color: #1a3a5c; }
      .role-desc { font-size: 12px; color: #8a99a8; }
    }
    .role-state {
      font-size: 11px; font-weight: 600; padding: 3px 10px; border-radius: 999px;
      background: #fdecea; color: #c62828;
      &.on { background: #e6f4ea; color: #2e7d32; }
    }
    @media (max-width: 600px) {
      .perm-card { padding: 14px; }
      .role-state { display: none; }
    }
    :host-context(html.dark-mode) {
      .perm-intro { background: #1e3a52; color: #e2e8f0; }
      .perm-text h3, .role-text .role-name { color: #e2e8f0; }
      .perm-text p, .role-ic { color: #94a3b8; }
      .role-list, .role-row { border-color: #2a3644; }
    }
  `]
})
export class PermissionsComponent {
  private settingsSvc = inject(SettingsService);
  private userSvc     = inject(UserService);
  private snack       = inject(MatSnackBar);

  settings = this.settingsSvc.settings;
  saving   = signal(false);

  superadmins = computed(() =>
    this.userSvc.getByRole('superadmin').map(u => `${u.prenom} ${u.nom}`)
  );

  roles: { key: AutoInterventionRole; label: string; icon: string; desc: string }[] = [
    { key: 'technicien', label: 'Techniciens', icon: 'engineering',          desc: 'Créer une intervention constatée sur le terrain' },
    { key: 'support',    label: 'Support',     icon: 'support_agent',        desc: 'Traiter lui-même une demande au lieu de l’affecter' },
    { key: 'admin',      label: 'Admins',      icon: 'admin_panel_settings', desc: 'Créer une intervention à son propre nom' },
  ];

  private hb      = inject(HeartbeatService);
  private confirm = inject(ConfirmService);
  fleet = signal<MachineFleet | null>(null);
  versions = computed(() => Object.entries(this.fleet()?.parVersion ?? {}).map(([k, n]) => ({ k, n })));
  aMettreAJour = computed(() => {
    const f = this.fleet();
    if (!f) return 0;
    return Object.entries(f.parVersion).filter(([v]) => v !== f.latestVersion).reduce((a, [, n]) => a + n, 0);
  });

  constructor() {
    this.settingsSvc.load();
    this.hb.getFleet().then(f => this.fleet.set(f)).catch(() => {});
  }

  async bulkUpdate(): Promise<void> {
    const n = this.aMettreAJour();
    if (!await this.confirm.ask(
      `Envoyer la version v${this.fleet()?.latestVersion} du script à ${n} machine(s) ?\n\nChaque machine la télécharge, vérifie sa signature puis redémarre son heartbeat (quelques secondes).`,
      'Mettre à jour les machines', 'Tout mettre à jour')) return;
    try {
      const r = await this.hb.bulkUpdate();
      this.snack.open(`${r.queued} machine(s) vont se mettre à jour`, 'OK', { duration: 3500, panelClass: 'success-snack' });
    } catch {
      this.snack.open('Erreur : mise à jour non lancée', 'Fermer', { duration: 3500, panelClass: 'error-snack' });
    }
  }

  setAffectation(on: boolean): Promise<void> {
    return this.save({ affectationSuperadmin: on },
      on ? 'Le support peut maintenant affecter au super admin' : 'Affectation au super admin désactivée');
  }

  setSuppression(on: boolean): Promise<void> {
    return this.save({ suppressionAdmin: on },
      on ? 'Les admins peuvent maintenant supprimer des interventions' : 'Suppression réservée au super admin');
  }

  setAuto(role: AutoInterventionRole, on: boolean): Promise<void> {
    const auto = { ...this.settings().autoInterventions, [role]: on };
    const label = this.roles.find(r => r.key === role)?.label ?? role;
    return this.save({ autoInterventions: auto },
      `Auto-interventions ${on ? 'autorisées' : 'bloquées'} pour : ${label}`);
  }

  private async save(patch: Parameters<SettingsService['update']>[0], msg: string): Promise<void> {
    this.saving.set(true);
    try {
      await this.settingsSvc.update(patch);
      this.snack.open(msg, 'OK', { duration: 2500, panelClass: 'success-snack' });
    } catch {
      this.snack.open('Erreur : réglage non enregistré', 'Fermer', { duration: 3500, panelClass: 'error-snack' });
      await this.settingsSvc.load();
    } finally {
      this.saving.set(false);
    }
  }
}
