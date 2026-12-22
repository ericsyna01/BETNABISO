import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from './auth.service';
import { background } from '../interceptors/loading.interceptor';

const API = `${environment.apiUrl}/push`;
const DISMISS_KEY = 'push_banner_dismissed_until';

type PushState = 'unsupported' | 'default' | 'granted' | 'denied';

/**
 * Notifications push : abonnement de l'appareil pour que l'utilisateur soit
 * alerté (intervention affectée, transport validé, relance d'un agent) même
 * application fermée.
 */
@Injectable({ providedIn: 'root' })
export class PushService {
  private http = inject(HttpClient);
  private auth = inject(AuthService);

  readonly supported = typeof window !== 'undefined'
    && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  state      = signal<PushState>(this.supported ? (Notification.permission as PushState) : 'unsupported');
  subscribed = signal(false);
  busy       = signal(false);
  private dismissedUntil = signal(Number(localStorage.getItem(DISMISS_KEY) ?? 0));

  /** Bandeau d'invitation : rôles qui reçoivent des affectations, permission pas encore demandée. */
  showBanner = computed(() =>
    this.supported
    && this.auth.isAuthenticated()
    && this.state() === 'default'
    && Date.now() > this.dismissedUntil()
    && this.auth.roles().some(r => ['technicien', 'chauffeur', 'support', 'admin', 'superadmin'].includes(r))
  );

  constructor() {
    // Déjà autorisé sur cet appareil : on (ré)enregistre l'abonnement à chaque
    // connexion, pour qu'il soit rattaché au bon compte.
    let wasLogged = false;
    effect(() => {
      const logged = this.auth.isAuthenticated();
      if (logged && this.state() === 'granted') this.subscribe(false);
      // Déconnexion : l'appareil cesse de recevoir les alertes de ce compte
      // (le serveur supprimera l'abonnement au prochain envoi, réponse 410).
      if (wasLogged && !logged) this.dropLocalSubscription();
      wasLogged = logged;
    });
  }

  dismiss(): void {
    const until = Date.now() + 7 * 24 * 3600 * 1000;
    localStorage.setItem(DISMISS_KEY, String(until));
    this.dismissedUntil.set(until);
  }

  /** Demande l'autorisation (doit venir d'un clic) puis abonne l'appareil. */
  async enable(): Promise<boolean> {
    if (!this.supported) return false;
    const perm = await Notification.requestPermission();
    this.state.set(perm as PushState);
    if (perm !== 'granted') return false;
    return this.subscribe(true);
  }

  private async subscribe(sendTest: boolean): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const { publicKey } = await firstValueFrom(this.http.get<{ publicKey: string }>(`${API}?action=key`));
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: this.b64ToBytes(publicKey),
        });
      }
      await firstValueFrom(this.http.post(API, sub.toJSON(), background()));
      this.subscribed.set(true);
      if (sendTest) await firstValueFrom(this.http.post(`${API}?action=test`, {}));
      return true;
    } catch {
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  private async dropLocalSubscription(): Promise<void> {
    this.subscribed.set(false);
    if (!this.supported) return;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      await sub?.unsubscribe();
    } catch { /* best-effort */ }
  }

  private b64ToBytes(b64url: string): Uint8Array<ArrayBuffer> {
    const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64url.length % 4) % 4);
    const raw = atob(b64);
    const out = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
}
