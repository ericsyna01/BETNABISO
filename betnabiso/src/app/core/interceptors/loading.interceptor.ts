import { HttpContext, HttpContextToken, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { finalize } from 'rxjs/operators';
import { LoadingService } from '../services/loading.service';

/**
 * Marque une requête comme automatique (présence, position GPS, abonnement
 * push…) : elle n'affiche pas la barre de chargement, réservée aux actions
 * de l'utilisateur.
 */
export const BACKGROUND_REQUEST = new HttpContextToken<boolean>(() => false);
export const background = () => ({ context: new HttpContext().set(BACKGROUND_REQUEST, true) });

export const loadingInterceptor: HttpInterceptorFn = (req, next) => {
  // Les GET sont silencieux : données déjà en localStorage, la synchro est transparente
  if (req.method === 'GET' || req.context.get(BACKGROUND_REQUEST)) return next(req);

  const loadingSvc = inject(LoadingService);
  loadingSvc.show();
  return next(req).pipe(finalize(() => loadingSvc.hide()));
};
