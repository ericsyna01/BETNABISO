import { Component, DestroyRef, Input, OnChanges, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatSnackBar } from '@angular/material/snack-bar';
import {
  AgentMachineCommands, HeartbeatService, MachineAction, MachineCommand, MachineType,
} from '../../../core/services/heartbeat.service';
import { ConfirmService } from '../../../core/services/confirm.service';
import { SseService } from '../../../core/services/sse.service';

const ACTION_LABEL: Record<MachineAction, string> = {
  shutdown: 'Extinction', restart: 'Redémarrage', cancel: 'Annulation de l\u2019arrêt', update: 'Mise à jour du script',
};
const STATUS_LABEL: Record<MachineCommand['status'], string> = {
  pending: 'En attente de la machine', sent: 'Reçu par la machine', done: 'Exécuté',
  failed: 'Échec', rejected: 'Refusé par la machine', cancelled: 'Annulé', expired: 'Expiré (machine injoignable)',
};

/**
 * Contrôle à distance d'une caisse / d'un serveur (super admin) :
 * éteindre, redémarrer, annuler un arrêt, mettre à jour le script heartbeat.
 */
@Component({
  selector: 'app-machine-remote',
  standalone: true,
  imports: [DatePipe, MatButtonModule, MatIconModule, MatMenuModule, MatTooltipModule],
  template: `
    <div class="mr">
      <div class="mr-title"><mat-icon>settings_remote</mat-icon> Contrôle à distance</div>
      @for (t of types; track t.key) {
        <div class="mr-row">
          <div class="mr-head">
            <mat-icon class="mr-ic">{{ t.icon }}</mat-icon>
            <strong>{{ t.label }}</strong>
            @if (script(t.key); as s) {
              @if (s.active) {
                <span class="mr-chip ok" [matTooltip]="'Dernier contact : ' + (s.lastPoll | date:'dd/MM HH:mm')">Actif · v{{ s.version }}</span>
              } @else {
                <span class="mr-chip off">Injoignable depuis le {{ s.lastPoll | date:'dd/MM HH:mm' }}</span>
              }
              @if (data()?.latestVersion && s.version !== data()!.latestVersion) {
                <span class="mr-chip warn">v{{ data()!.latestVersion }} disponible</span>
              }
            } @else {
              <span class="mr-chip warn"
                    matTooltip="Lancer une fois UPDATE_HEARTBEAT.bat sur cette machine (AnyDesk / TeamViewer) pour activer le contrôle à distance">
                Ancien script : mise à jour manuelle requise
              </span>
            }
          </div>

          @if (script(t.key)) {
            <div class="mr-actions">
              <button mat-stroked-button class="mr-danger" [disabled]="busy()" [matMenuTriggerFor]="offMenu">
                <mat-icon>power_settings_new</mat-icon> Éteindre
              </button>
              <mat-menu #offMenu="matMenu">
                <button mat-menu-item (click)="send(t.key, 'shutdown', 60)">Dans 1 minute</button>
                <button mat-menu-item (click)="send(t.key, 'shutdown', 300)">Dans 5 minutes</button>
              </mat-menu>
              <button mat-stroked-button [disabled]="busy()" [matMenuTriggerFor]="rstMenu">
                <mat-icon>restart_alt</mat-icon> Redémarrer
              </button>
              <mat-menu #rstMenu="matMenu">
                <button mat-menu-item (click)="send(t.key, 'restart', 60)">Dans 1 minute</button>
                <button mat-menu-item (click)="send(t.key, 'restart', 300)">Dans 5 minutes</button>
              </mat-menu>
              <button mat-button [disabled]="busy()" (click)="send(t.key, 'cancel', 0)"
                      matTooltip="Annule un arrêt ou un redémarrage programmé">
                <mat-icon>block</mat-icon> Annuler l'arrêt
              </button>
              @if (data()?.latestVersion && script(t.key)!.version !== data()!.latestVersion) {
                <button mat-button [disabled]="busy()" (click)="send(t.key, 'update', 0)">
                  <mat-icon>system_update_alt</mat-icon> Mettre à jour
                </button>
              }
            </div>
          }

          @for (c of commandsFor(t.key); track c.id) {
            <div class="mr-cmd" [class]="'st-' + c.status">
              <mat-icon>{{ statusIcon(c) }}</mat-icon>
              <span class="mr-cmd-main">
                <strong>{{ actionLabel(c) }}</strong>
                @if (c.action === 'shutdown' || c.action === 'restart') { ({{ c.delay < 60 ? c.delay + ' s' : (c.delay / 60) + ' min' }}) }
                — {{ statusLabel(c) }}{{ c.result ? ' : ' + c.result : '' }}
              </span>
              <span class="mr-cmd-meta">{{ c.createdBy }} · {{ c.createdAt | date:'dd/MM HH:mm' }}</span>
            </div>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    .mr { margin-top: 14px; padding-top: 12px; border-top: 1px dashed #d6dee6; }
    .mr-title { display: flex; align-items: center; gap: 6px; font-weight: 700; color: #1a3a5c; font-size: 13px; margin-bottom: 8px;
      mat-icon { font-size: 18px; width: 18px; height: 18px; color: #5e35b1; }
    }
    .mr-row { padding: 8px 0; border-bottom: 1px solid #f0f3f6; &:last-child { border-bottom: none; } }
    .mr-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 13px; color: #1a3a5c; }
    .mr-ic { font-size: 18px; width: 18px; height: 18px; color: #5a6b7c; }
    .mr-chip { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
      &.ok   { background: #e6f4ea; color: #2e7d32; }
      &.off  { background: #eceff1; color: #546e7a; }
      &.warn { background: #fff3e0; color: #e65100; }
    }
    .mr-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 4px;
      button { font-size: 12px; height: 32px; }
      .mr-danger { color: #c62828; border-color: #ef9a9a; }
    }
    .mr-cmd { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: #455a64; padding: 3px 0;
      mat-icon { font-size: 16px; width: 16px; height: 16px; }
      &.st-done mat-icon { color: #2e7d32; }
      &.st-failed mat-icon, &.st-rejected mat-icon { color: #c62828; }
      &.st-pending mat-icon, &.st-sent mat-icon { color: #f57c00; }
    }
    .mr-cmd-main { flex: 1 1 200px; }
    .mr-cmd-meta { color: #90a4ae; font-size: 11px; }
    :host-context(html.dark-mode) {
      .mr { border-color: #2a3644; }
      .mr-title, .mr-head { color: #e2e8f0; }
      .mr-cmd { color: #b0bec5; }
      .mr-row { border-color: #2a3644; }
    }
  `],
})
export class MachineRemoteComponent implements OnChanges {
  @Input({ required: true }) agentId!: string;
  @Input() agentNom = '';

  private hb      = inject(HeartbeatService);
  private confirm = inject(ConfirmService);
  private snack   = inject(MatSnackBar);

  data = signal<AgentMachineCommands | null>(null);
  busy = signal(false);

  readonly types: { key: MachineType; label: string; icon: string }[] = [
    { key: 'caisse',  label: 'Caisse',  icon: 'point_of_sale' },
    { key: 'serveur', label: 'Serveur', icon: 'dns' },
  ];

  private hasOpen = computed(() => (this.data()?.commands ?? []).some(c => c.status === 'pending' || c.status === 'sent'));

  constructor() {
    const sub = inject(SseService).dataUpdate$.subscribe(t => { if (t === 'machine_commands') this.load(); });
    // Tant qu'un ordre attend la machine, on rafraîchit régulièrement.
    const timer = setInterval(() => { if (this.hasOpen()) this.load(); }, 15000);
    inject(DestroyRef).onDestroy(() => { sub.unsubscribe(); clearInterval(timer); });
  }

  ngOnChanges(): void { this.load(); }

  async load(): Promise<void> {
    if (!this.agentId) return;
    try { this.data.set(await this.hb.getCommands(this.agentId)); } catch { /* garde l'état */ }
  }

  script(t: MachineType) { return this.data()?.scripts?.[t] ?? null; }

  commandsFor(t: MachineType): MachineCommand[] {
    return (this.data()?.commands ?? []).filter(c => c.type === t).slice(0, 4);
  }

  actionLabel(c: MachineCommand): string { return ACTION_LABEL[c.action] ?? c.action; }
  statusLabel(c: MachineCommand): string { return STATUS_LABEL[c.status] ?? c.status; }
  statusIcon(c: MachineCommand): string {
    return ({ done: 'check_circle', failed: 'error', rejected: 'gpp_bad', pending: 'hourglass_top',
              sent: 'downloading', cancelled: 'cancel', expired: 'schedule' } as Record<string, string>)[c.status] ?? 'info';
  }

  async send(type: MachineType, action: MachineAction, delay: number): Promise<void> {
    const machine = type === 'caisse' ? 'la caisse' : 'le serveur';
    const qui = this.agentNom ? ` de ${this.agentNom}` : '';
    const quand = delay >= 60 ? `dans ${delay / 60} minute${delay >= 120 ? 's' : ''}` : 'immédiatement';
    const textes: Record<MachineAction, [string, string, string, boolean]> = {
      shutdown: [`Éteindre ${machine}${qui} ${quand} ?\n\nLa personne sur place verra un avertissement. Le travail non enregistré sera perdu.`, 'Éteindre la machine', 'Éteindre', true],
      restart:  [`Redémarrer ${machine}${qui} ${quand} ?\n\nLa personne sur place verra un avertissement.`, 'Redémarrer la machine', 'Redémarrer', true],
      cancel:   [`Annuler l'arrêt ou le redémarrage programmé de ${machine}${qui} ?`, 'Annuler l\u2019arrêt', 'Annuler l\u2019arrêt', false],
      update:   [`Mettre à jour le script heartbeat de ${machine}${qui} ?\n\nLa machine télécharge la nouvelle version signée et redémarre le heartbeat (quelques secondes).`, 'Mise à jour du script', 'Mettre à jour', false],
    };
    const [msg, title, label, danger] = textes[action];
    const ok = await this.confirm.ask(msg, title, label, danger);
    if (!ok) return;
    this.busy.set(true);
    try {
      await this.hb.sendCommand(this.agentId, type, action, delay);
      this.snack.open('Ordre envoyé : la machine l\u2019exécutera dans la minute', 'OK', { duration: 3500, panelClass: 'success-snack' });
      await this.load();
    } catch (e: any) {
      this.snack.open(e?.error?.error ?? 'Ordre non envoyé', 'Fermer', { duration: 5000, panelClass: 'error-snack' });
    } finally {
      this.busy.set(false);
    }
  }
}
