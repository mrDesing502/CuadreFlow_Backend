import { Errors } from '../../lib/http/errors.js';

export interface Gate {
  /** Espera un cupo (acotado) o lanza 503. Devuelve `release`, idempotente. */
  acquire(): Promise<() => void>;
}

/**
 * Un solo cupo por proceso: la vista previa parsea el xlsx dentro del API y es lo más pesado en
 * memoria que hace; serializarla acota el pico. Si el cupo no se libera en `waitMs`, 503.
 */
export function createGate({ waitMs }: { waitMs: number }): Gate {
  let busy = false;
  const waiters: (() => void)[] = [];

  const makeRelease = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiters.shift();
      if (next) next();
      else busy = false;
    };
  };

  return {
    acquire() {
      if (!busy) {
        busy = true;
        return Promise.resolve(makeRelease());
      }
      return new Promise((resolve, reject) => {
        const grant = () => {
          clearTimeout(timer);
          resolve(makeRelease());
        };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(grant);
          if (i >= 0) waiters.splice(i, 1);
          reject(Errors.serviceUnavailable('Hay otra vista previa en curso; intenta de nuevo en unos segundos'));
        }, waitMs);
        waiters.push(grant);
      });
    },
  };
}
