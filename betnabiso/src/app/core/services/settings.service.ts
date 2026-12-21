import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from './auth.service';
import { SseService } from './sse.service';

/** Rôles concernés par la permission « auto-intervention ». */
export type AutoInterventionRole = 'technicien' | 'support' | 'admin';

export interface PlatformSettings {
  /** Le support (et les admins) peuvent affecter une intervention à un super admin. */
  affectationSuperadmin: boolean;
  /** Les admins peuvent supprimer des interventions. */
  suppressionAdmin: boolean;
  /** Rôles autorisés à créer une intervention pour eux-mêmes. */
  autoInterventions: Record<AutoInterventionRole, boolean>;
}

export const DEFAULT_SETTINGS: PlatformSettings = {
  affectationSuperadmin: false,
  suppressionAdmin: false,
  autoInterventions: { technicien: true, support: false, admin: true },
};

const KEY = 'betnabiso_settings';
const API = `${environment.apiUrl}/settings`;

@Injectable({ providedIn: 'root' })
export class SettingsService {
  private http   = inject(HttpClient);
  private auth   = inject(AuthService);
  private sseSvc = inject(SseService);

  private _settings = signal<PlatformSettings>(this.readStorage());
  settings = this._settings.asReadonly();

  affectationSuperadmin = computed(() => this._settings().affectationSuperadmin);

  /** L'utilisateur connecté peut-il supprimer des interventions ? */
  canDeleteInterventions = computed(() => {
    const roles = this.auth.roles();
    if (roles.includes('superadmin')) return true;
    return roles.includes('admin') && this._settings().suppressionAdmin;
  });

  /** L'utilisateur connecté peut-il créer une intervention pour lui-même ? */
  canAutoIntervention = computed(() => {
    const roles = this.auth.roles();
    if (roles.includes('superadmin')) return true;
    const auto = this._settings().autoInterventions;
    return roles.some(r => auto[r as AutoInterventionRole]);
  });

  constructor() {
    effect(() => {
      if (this.auth.isAuthenticated()) this.load();
    });
    this.sseSvc.dataUpdate$.subscribe(type => {
      if (type === 'settings') this.load();
    });
  }

  private readStorage(): PlatformSettings {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
      return raw ? this.normalize(raw) : DEFAULT_SETTINGS;
    } catch { return DEFAULT_SETTINGS; }
  }

  private normalize(raw: any): PlatformSettings {
    return {
      affectationSuperadmin: !!raw?.affectationSuperadmin,
      suppressionAdmin: !!raw?.suppressionAdmin,
      autoInterventions: { ...DEFAULT_SETTINGS.autoInterventions, ...(raw?.autoInterventions ?? {}) },
    };
  }

  private apply(raw: any): void {
    const s = this.normalize(raw);
    this._settings.set(s);
    localStorage.setItem(KEY, JSON.stringify(s));
  }

  async load(): Promise<void> {
    try { this.apply(await firstValueFrom(this.http.get<PlatformSettings>(API))); } catch { /* garde le cache */ }
  }

  async update(patch: Partial<PlatformSettings>): Promise<void> {
    this.apply(await firstValueFrom(this.http.put<PlatformSettings>(API, patch)));
  }
}
