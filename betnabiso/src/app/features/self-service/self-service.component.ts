import { Component, computed, effect, inject, signal, OnInit, OnDestroy } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { environment } from '../../../environments/environment';
import { TypeLabelService } from '../../core/services/type-label.service';

interface SelfServiceSuivi {
  etape: 'recu' | 'assigne' | 'en_cours' | 'termine' | 'echec';
  type: string; technicien: string | null; attente: boolean;
  date: string | null; dateFin: string | null; relances: number;
}
interface SelfServiceEnCours { type: string; statut: string; dateDebut: string | null; technicien: string | null; }

@Component({
  selector: 'app-self-service',
  standalone: true,
  imports: [
    ReactiveFormsModule, MatFormFieldModule, MatInputModule, MatSelectModule,
    MatButtonModule, MatIconModule, MatProgressSpinnerModule, DatePipe, NgTemplateOutlet
  ],
  template: `
    <div class="ss-page">
      <div class="ss-card">
        <div class="ss-logo-wrap">
          <img src="logo.png" alt="A" class="ss-logo" onerror="this.style.display='none'">
        </div>

        @if (state() === 'loading') {
          <div class="ss-status">
            <mat-spinner diameter="32"></mat-spinner>
            <p>Chargement...</p>
          </div>
        }

        @if (state() === 'invalid') {
          <div class="ss-status">
            <mat-icon class="ss-icon-error">link_off</mat-icon>
            <h2>Lien invalide</h2>
            <p>Ce lien de signalement n'est plus valide. Contactez votre support BETNABISO.</p>
          </div>
        }

        @if (state() === 'sent') {
          <div class="ss-status">
            <mat-icon class="ss-icon-ok">check_circle</mat-icon>
            <h2>Signalement envoyé</h2>
            <p>Votre panne a été transmise à notre équipe. Un technicien va être assigné et vous serez recontacté sous peu.</p>
            <p class="ss-sent-hint">Gardez ce lien : en le rouvrant, vous verrez où en est votre demande.</p>
          </div>
          <ng-container *ngTemplateOutlet="suiviTpl"></ng-container>
        }

        <ng-template #suiviTpl>
          @if (suivi().length) {
            <div class="ss-suivi">
              <div class="ss-suivi-title"><mat-icon>track_changes</mat-icon> Suivi de vos demandes</div>
              @for (d of suivi(); track $index) {
                <div class="ss-demande" [class.done]="d.etape === 'termine'" [class.fail]="d.etape === 'echec'">
                  <div class="ss-demande-head">
                    <strong>{{ d.type }}</strong>
                    @if (d.date) { <span class="ss-demande-date">{{ d.date | date:'dd/MM à HH:mm' }}</span> }
                  </div>
                  <ol class="ss-steps">
                    @for (st of steps; track st.key; let idx = $index) {
                      <li [class.on]="stepIndex(d) >= idx" [class.current]="stepIndex(d) === idx">
                        <span class="ss-dot">
                          @if (stepIndex(d) > idx || (d.etape === 'termine' && idx === 3)) { <mat-icon>check</mat-icon> }
                          @else if (d.etape === 'echec' && idx === 3) { <mat-icon>close</mat-icon> }
                          @else { {{ idx + 1 }} }
                        </span>
                        <span class="ss-step-label">{{ d.etape === 'echec' && idx === 3 ? 'Non résolu' : st.label }}</span>
                      </li>
                    }
                  </ol>
                  <div class="ss-demande-info">{{ infoDemande(d) }}</div>
                </div>
              }
            </div>
          }
        </ng-template>

        @if (state() === 'form') {
          <h2 class="ss-title">Signaler une panne</h2>
          <p class="ss-sub">{{ agentNom() }} — {{ agentZone() }}</p>

          <ng-container *ngTemplateOutlet="suiviTpl"></ng-container>
          @if (enCours().length) {
            <p class="ss-encours-hint">
              Notre équipe s'occupe déjà de votre demande. Si c'est le même problème, inutile de renvoyer un signalement :
              n'envoyez ce formulaire que pour une <strong>autre panne</strong>.
            </p>
          }

          <form [formGroup]="form" (ngSubmit)="onSubmit()" class="ss-form">
            @if (error()) {
              <div class="ss-error"><mat-icon>error_outline</mat-icon><span>{{ error() }}</span></div>
            }

            <mat-form-field appearance="outline">
              <mat-label>Type de panne</mat-label>
              <mat-select formControlName="type">
                @for (t of panneTypes(); track t.id) {
                  <mat-option [value]="t.label">{{ t.label }}</mat-option>
                }
              </mat-select>
            </mat-form-field>

            <mat-form-field appearance="outline">
              <mat-label>{{ audioUrl() ? 'Décrivez le problème (optionnel)' : 'Décrivez le problème' }}</mat-label>
              <textarea matInput rows="4" maxlength="500" formControlName="description"
                        placeholder="Ex : la caisse ne s'allume plus depuis ce matin"></textarea>
            </mat-form-field>

            @if (micSupported()) {
              <div class="ss-voice">
                @if (!audioUrl() && !recording()) {
                  <button type="button" mat-stroked-button class="ss-voice-btn" (click)="startRecording()">
                    <mat-icon>mic</mat-icon>
                    <span>Ou décrire à voix haute (optionnel)</span>
                  </button>
                }
                @if (recording()) {
                  <div class="ss-voice-recording" [class.paused]="recordPaused()">
                    <span class="ss-rec-dot"></span>
                    <span>{{ recordPaused() ? 'En pause' : 'Enregistrement…' }} {{ recordTime() }}</span>
                    <button type="button" mat-icon-button (click)="stopRecording()" aria-label="Arrêter l'enregistrement">
                      <mat-icon>stop_circle</mat-icon>
                    </button>
                  </div>
                }
                @if (audioUrl() && !recording()) {
                  <div class="ss-voice-preview">
                    <mat-icon class="ss-voice-icon">graphic_eq</mat-icon>
                    <audio [src]="audioUrl()!" controls></audio>
                    <button type="button" mat-icon-button class="ss-voice-remove" (click)="clearAudio()" aria-label="Supprimer le message vocal">
                      <mat-icon>close</mat-icon>
                    </button>
                  </div>
                }
                @if (recording() && recordPaused()) {
                  <p class="ss-mic-error">Micro indisponible (page quittée, appel en cours ou micro utilisé par une autre application) : l'enregistrement reprendra dès votre retour.</p>
                }
                @if (micError()) {
                  <p class="ss-mic-error">{{ micError() }}</p>
                }
              </div>
            }

            <mat-form-field appearance="outline">
              <mat-label>Votre nom (optionnel)</mat-label>
              <input matInput formControlName="contactNom">
            </mat-form-field>

            <mat-form-field appearance="outline">
              <mat-label>Numéro pour vous rappeler (optionnel)</mat-label>
              <input matInput type="tel" formControlName="contactNumero">
            </mat-form-field>

            <input type="file" #photoInput accept="image/*"
                   style="display:none" (change)="onPhotoSelected($event)">

            @if (photoPreview()) {
              <div class="ss-photo-preview">
                <img [src]="photoPreview()" alt="Aperçu">
                <button type="button" mat-icon-button class="ss-photo-remove" (click)="clearPhoto(photoInput)">
                  <mat-icon>close</mat-icon>
                </button>
              </div>
            } @else {
              <button type="button" mat-stroked-button class="ss-photo-btn" (click)="photoInput.click()">
                <mat-icon>photo_camera</mat-icon>
                <span>Ajouter une photo (optionnel)</span>
              </button>
            }

            <button mat-raised-button color="primary" type="submit" class="ss-submit"
                    [disabled]="form.invalid || sending() || !hasContent()">
              @if (sending()) {
                <ng-container>
                  <mat-spinner diameter="18" class="ss-btn-spinner"></mat-spinner>
                  <span>Envoi...</span>
                </ng-container>
              } @else {
                <ng-container>
                  <mat-icon>send</mat-icon>
                  <span>{{ enCours().length ? 'Signaler une autre panne' : 'Envoyer le signalement' }}</span>
                </ng-container>
              }
            </button>
          </form>
        }

        <p class="ss-footer">BETNABISO — Assistance technique</p>
      </div>
    </div>
  `,
  styles: [`
    .ss-sent-hint { font-size: 13px; color: #607d8b; margin-top: 8px; }
    .ss-suivi { margin: 4px 0 16px; text-align: left; }
    .ss-suivi-title { display: flex; align-items: center; gap: 8px; font-weight: 700; color: #1a3a5c; margin-bottom: 8px;
      mat-icon { color: #1565c0; }
    }
    .ss-demande { border: 1.5px solid #e0e7ef; border-radius: 12px; padding: 10px 12px; margin-bottom: 10px; background: #fafcff;
      &.done { border-color: #a5d6a7; background: #f4fbf5; }
      &.fail { border-color: #ef9a9a; background: #fff6f6; }
    }
    .ss-demande-head { display: flex; justify-content: space-between; gap: 8px; font-size: 14px; color: #1a3a5c; }
    .ss-demande-date { font-size: 12px; color: #8a99a8; white-space: nowrap; }
    .ss-steps { list-style: none; display: flex; padding: 0; margin: 10px 0 6px; }
    .ss-steps li { flex: 1; display: flex; flex-direction: column; align-items: center; position: relative; font-size: 11px; color: #9aa7b4; text-align: center; }
    .ss-steps li::before { content: ''; position: absolute; top: 12px; left: -50%; width: 100%; height: 3px; background: #e0e7ef; z-index: 0; }
    .ss-steps li:first-child::before { display: none; }
    .ss-steps li.on::before { background: #43a047; }
    .ss-dot { width: 26px; height: 26px; border-radius: 50%; background: #e0e7ef; color: #607d8b; display: flex; align-items: center; justify-content: center;
      font-weight: 700; font-size: 12px; position: relative; z-index: 1; margin-bottom: 4px;
      mat-icon { font-size: 16px; width: 16px; height: 16px; }
    }
    .ss-steps li.on .ss-dot { background: #43a047; color: #fff; }
    .ss-steps li.current .ss-dot { box-shadow: 0 0 0 4px rgba(67,160,71,.2); }
    .ss-steps li.on { color: #2e7d32; font-weight: 600; }
    .fail .ss-steps li.current .ss-dot { background: #e53935; }
    .fail .ss-steps li.current { color: #c62828; }
    .ss-step-label { line-height: 1.2; }
    .ss-demande-info { font-size: 13px; color: #455a64; }
    .ss-encours {
      background: #fff8e1; border: 1.5px solid #ffb300; border-radius: 12px;
      padding: 12px 14px; margin: 4px 0 16px; color: #5d4037; font-size: 14px;
    }
    .ss-encours-title { display: flex; align-items: center; gap: 8px; font-weight: 700; color: #e65100; margin-bottom: 6px;
      mat-icon { color: #ff8f00; }
    }
    .ss-encours-row { padding: 3px 0 3px 32px; font-size: 13px; }
    .ss-encours-hint { margin: 0 0 16px; padding: 10px 12px; border-radius: 10px; background: #fff8e1; border: 1.5px solid #ffb300; color: #5d4037; font-size: 13px; line-height: 1.45; }
    .ss-page {
      min-height: 100vh;
      display: flex; align-items: center; justify-content: center;
      background: linear-gradient(145deg, #0d2340, #1a3a5c);
      padding: 20px;
    }
    .ss-card {
      width: 100%; max-width: 420px;
      background: white; border-radius: 18px;
      padding: 32px 24px 20px;
      box-shadow: 0 12px 48px rgba(0,0,0,0.25);
    }
    .ss-logo-wrap { display: flex; justify-content: center; margin-bottom: 16px; }
    .ss-logo { width: 56px; height: 56px; object-fit: contain; border-radius: 12px; }

    .ss-status {
      display: flex; flex-direction: column; align-items: center; text-align: center;
      gap: 8px; padding: 20px 0 10px;
      mat-icon { font-size: 42px; width: 42px; height: 42px; margin-bottom: 4px; }
      h2 { margin: 0; font-size: 18px; color: #1a2742; }
      p { margin: 0; font-size: 13.5px; color: #64748b; line-height: 1.5; }
    }
    .ss-icon-ok    { color: #2e7d32; }
    .ss-icon-error { color: #c62828; }

    .ss-title { text-align: center; margin: 0 0 4px; font-size: 19px; color: #1a2742; }
    .ss-sub   { text-align: center; margin: 0 0 20px; font-size: 13px; color: #8492a6; }

    .ss-form { display: flex; flex-direction: column; gap: 4px; }
    mat-form-field { width: 100%; }

    .ss-error {
      display: flex; align-items: center; gap: 8px;
      padding: 10px 12px; margin-bottom: 8px;
      background: #fef2f2; color: #dc2626; border: 1px solid #fecaca;
      border-radius: 10px; font-size: 13px;
      mat-icon { font-size: 18px; width: 18px; height: 18px; flex-shrink: 0; }
    }

    .ss-photo-btn {
      height: 44px; margin-top: 4px; color: #64748b; border-color: #dde3ec;
      display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    .ss-photo-preview {
      position: relative; margin-top: 4px;
      img { width: 100%; max-height: 180px; object-fit: cover; border-radius: 10px; display: block; }
    }
    .ss-photo-remove {
      position: absolute; top: 6px; right: 6px;
      background: rgba(0,0,0,0.55) !important; color: white !important;
      width: 30px; height: 30px;
      mat-icon { font-size: 18px; width: 18px; height: 18px; }
    }

    .ss-submit {
      height: 46px; margin-top: 8px;
      display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    .ss-btn-spinner { --mdc-circular-progress-active-indicator-color: white; }

    .ss-voice { margin-top: -2px; margin-bottom: 4px; }
    .ss-voice-btn {
      height: 44px; width: 100%; color: #1a3a5c; border-color: #dde3ec;
      display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    .ss-voice-recording {
      display: flex; align-items: center; gap: 10px;
      height: 44px; padding: 0 14px; border-radius: 8px;
      background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; font-size: 13.5px;
    }
    .ss-rec-dot {
      width: 9px; height: 9px; border-radius: 50%; background: #dc2626;
      animation: ss-pulse 1.2s infinite;
    }
    @keyframes ss-pulse { 0%,100% { opacity: 1; } 50% { opacity: .3; } }
    .ss-voice-recording button { margin-left: auto; color: #b91c1c; }
    .ss-voice-recording.paused { background: #fff7ed; border-color: #fed7aa; color: #9a3412;
      .ss-rec-dot { background: #ea580c; animation: none; } }
    .ss-voice-preview {
      display: flex; align-items: center; gap: 8px;
      background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 6px 8px;
      audio { flex: 1; min-width: 0; height: 34px; }
    }
    .ss-voice-icon { color: #16a34a; flex-shrink: 0; }
    .ss-voice-remove { color: #64748b !important; flex-shrink: 0; }
    .ss-mic-error { margin: 6px 0 0; font-size: 12px; color: #b91c1c; }

    .ss-footer { text-align: center; font-size: 11px; color: #b0bac9; margin: 20px 0 0; }
  `]
})
export class SelfServiceComponent implements OnInit, OnDestroy {
  private http    = inject(HttpClient);
  private route   = inject(ActivatedRoute);
  private fb      = inject(FormBuilder);
  private typeSvc = inject(TypeLabelService);

  private token = '';
  state      = signal<'loading' | 'invalid' | 'form' | 'sent'>('loading');
  enCours = signal<SelfServiceEnCours[]>([]);
  suivi = signal<SelfServiceSuivi[]>([]);
  agentNom   = signal('');
  agentZone  = signal('');
  error      = signal('');
  sending    = signal(false);
  photoPreview = signal<string | null>(null);
  private pendingPhoto: File | null = null;

  // Message vocal : alternative à la description écrite pour un agent qui ne
  // se sent pas à l'aise pour décrire une panne par texte.
  recording     = signal(false);
  recordSeconds = signal(0);
  recordPaused  = signal(false);
  audioUrl      = signal<string | null>(null);
  micError      = signal<string | null>(null);
  private audioBlob: Blob | null = null;
  private audioExt = 'webm';
  private mediaRecorder: MediaRecorder | null = null;
  private micStream: MediaStream | null = null;
  private audioChunks: Blob[] = [];
  private recordTimerId: ReturnType<typeof setInterval> | null = null;
  private onRecorderStopped: (() => void) | null = null;

  recordTime = computed(() => {
    const s = this.recordSeconds();
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  });

  panneTypes = computed(() => this.typeSvc.getByCategorie('panne'));

  form = this.fb.group({
    type: ['', Validators.required],
    description: ['', [Validators.maxLength(500)]],
    contactNom: [''],
    contactNumero: [''],
  });

  constructor() {
    effect(() => {
      const list = this.panneTypes();
      if (list.length && !this.form.value.type) {
        this.form.patchValue({ type: list[0].label });
      }
    });
  }

  ngOnInit(): void {
    this.token = this.route.snapshot.paramMap.get('token') ?? '';
    if (!this.token) { this.state.set('invalid'); return; }

    this.loadAgent(true);
  }

  /** Charge l'agent, ses interventions ouvertes et le suivi de ses demandes. */
  private loadAgent(first: boolean): void {
    this.http.get<{ nomAgent: string; zone: string; enCours?: SelfServiceEnCours[]; suivi?: SelfServiceSuivi[] }>(
      `${environment.apiUrl}/self-service/${this.token}`
    ).subscribe({
      next: (agent) => {
        this.agentNom.set(agent.nomAgent);
        this.agentZone.set(agent.zone);
        this.enCours.set(agent.enCours ?? []);
        this.suivi.set(agent.suivi ?? []);
        if (first) this.state.set('form');
      },
      error: () => { if (first) this.state.set('invalid'); },
    });
  }

  readonly steps = [
    { key: 'recu',     label: 'Reçu' },
    { key: 'assigne',  label: 'Technicien assigné' },
    { key: 'en_cours', label: 'En cours' },
    { key: 'termine',  label: 'Terminé' },
  ];

  stepIndex(d: SelfServiceSuivi): number {
    return ({ recu: 0, assigne: 1, en_cours: 2, termine: 3, echec: 3 } as const)[d.etape];
  }

  infoDemande(d: SelfServiceSuivi): string {
    const t = d.technicien ? d.technicien : 'un technicien';
    switch (d.etape) {
      case 'recu':     return 'Votre signalement a bien été reçu. Un technicien va être assigné.';
      case 'assigne':  return `${t} est assigné et va intervenir.`;
      case 'en_cours': return d.attente
        ? `${t} s'en occupe ; l'intervention est momentanément en attente.`
        : `${t} travaille sur votre demande.`;
      case 'termine':  return `Intervention terminée${d.dateFin ? ' le ' + new Date(d.dateFin).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}.`;
      case 'echec':    return "L'intervention n'a pas pu résoudre le problème. Notre équipe va revenir vers vous.";
    }
  }

  onPhotoSelected(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    this.pendingPhoto = file;
    const reader = new FileReader();
    reader.onload = e => this.photoPreview.set(e.target!.result as string);
    reader.readAsDataURL(file);
  }

  clearPhoto(input: HTMLInputElement): void {
    this.pendingPhoto = null;
    this.photoPreview.set(null);
    input.value = '';
  }

  micSupported(): boolean {
    return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  }

  hasContent(): boolean {
    return !!(this.form.value.description ?? '').trim() || !!this.audioBlob;
  }

  async startRecording(): Promise<void> {
    this.micError.set(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.micStream = stream;
      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const mimeType = candidates.find(m => MediaRecorder.isTypeSupported?.(m)) ?? '';
      this.audioExt = mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : 'webm';
      this.mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      this.audioChunks = [];
      this.mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) this.audioChunks.push(e.data); };
      this.mediaRecorder.onstop = () => {
        this.stopMicStream();
        this.audioBlob = new Blob(this.audioChunks, { type: mimeType || 'audio/webm' });
        if (this.audioUrl()) URL.revokeObjectURL(this.audioUrl()!);
        this.audioUrl.set(URL.createObjectURL(this.audioBlob));
        this.onRecorderStopped?.();
        this.onRecorderStopped = null;
      };
      // Sur mobile, quitter la page (appel, autre appli, écran verrouillé) ou
      // perdre le micro coupe la piste sans erreur : MediaRecorder continue
      // alors sans recevoir de son, ce qui laissait un fichier long dont seule
      // la fin était audible. On met l'enregistrement en pause pendant ce temps.
      const track = stream.getAudioTracks()[0];
      if (track) {
        track.onmute = () => this.pauseRecording();
        track.onunmute = () => this.resumeRecording();
        track.onended = () => { if (this.recording()) this.stopRecording(); };
      }
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.mediaRecorder.start();
      this.recording.set(true);
      this.recordPaused.set(false);
      this.recordSeconds.set(0);
      this.recordTimerId = setInterval(() => {
        if (this.recordPaused()) return;
        this.recordSeconds.update(s => s + 1);
        if (this.recordSeconds() >= 120) this.stopRecording(); // limite 2 min
      }, 1000);
    } catch {
      this.micError.set("Impossible d'accéder au micro. Vérifiez les autorisations du navigateur.");
    }
  }

  private onVisibilityChange = (): void => {
    if (document.hidden) this.pauseRecording();
    else if (!this.micStream?.getAudioTracks()[0]?.muted) this.resumeRecording();
  };

  private pauseRecording(): void {
    if (this.mediaRecorder?.state === 'recording') this.mediaRecorder.pause();
    if (this.recording()) this.recordPaused.set(true);
  }

  private resumeRecording(): void {
    if (this.mediaRecorder?.state === 'paused') this.mediaRecorder.resume();
    this.recordPaused.set(false);
  }

  stopRecording(): void {
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') this.mediaRecorder.stop();
    this.recording.set(false);
    this.recordPaused.set(false);
    if (this.recordTimerId) { clearInterval(this.recordTimerId); this.recordTimerId = null; }
  }

  /** Comme stopRecording(), mais attend que le blob audio soit réellement prêt
   *  (MediaRecorder.onstop est asynchrone) avant de continuer. */
  private stopRecordingAndWait(): Promise<void> {
    if (!this.recording() || !this.mediaRecorder) return Promise.resolve();
    return new Promise(resolve => {
      this.onRecorderStopped = resolve;
      this.stopRecording();
    });
  }

  /** Coupe réellement le micro (arrêt des pistes), au-delà du simple arrêt du MediaRecorder. */
  private stopMicStream(): void {
    this.micStream?.getTracks().forEach(t => t.stop());
    this.micStream = null;
  }

  clearAudio(): void {
    this.audioBlob = null;
    if (this.audioUrl()) URL.revokeObjectURL(this.audioUrl()!);
    this.audioUrl.set(null);
  }

  // Page publique accessible par QR code sur des terminaux parfois partagés :
  // le micro ne doit jamais rester actif après qu'on quitte la page ou qu'on
  // envoie le formulaire, même si l'utilisateur n'a pas cliqué "Arrêter".
  ngOnDestroy(): void {
    if (this.recordTimerId) clearInterval(this.recordTimerId);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') this.mediaRecorder.stop();
    this.stopMicStream();
  }

  async onSubmit(): Promise<void> {
    if (this.form.invalid) return;
    await this.stopRecordingAndWait();
    if (!this.hasContent()) {
      this.error.set('Décrivez le problème par écrit ou par message vocal');
      return;
    }
    this.sending.set(true);
    this.error.set('');

    const fd = new FormData();
    const v = this.form.value;
    fd.append('type', v.type ?? '');
    fd.append('description', v.description ?? '');
    fd.append('contactNom', v.contactNom ?? '');
    fd.append('contactNumero', v.contactNumero ?? '');
    if (this.pendingPhoto) fd.append('photo', this.pendingPhoto);
    if (this.audioBlob) fd.append('audio', this.audioBlob, `message.${this.audioExt}`);

    this.http.post(`${environment.apiUrl}/self-service/${this.token}`, fd).subscribe({
      next: () => { this.state.set('sent'); this.sending.set(false); this.loadAgent(false); },
      error: (err) => {
        this.error.set(err?.error?.error ?? 'Une erreur est survenue, réessayez.');
        this.sending.set(false);
      },
    });
  }
}
