import type { Logger } from 'pino';

type Hook = { name: string; fn: () => Promise<void> | void };

/** Registro ordenado de hooks de cierre (01 §2.5). Se ejecutan en el orden de registro. */
export function createShutdown(log: Logger, timeoutMs: number) {
  const hooks: Hook[] = [];
  let running = false;

  async function run(signal: string, code = 0): Promise<void> {
    if (running) return;
    running = true;
    log.info({ signal }, 'apagando');
    const timer = setTimeout(() => {
      log.error('timeout de apagado; saliendo');
      process.exit(1);
    }, timeoutMs);
    timer.unref();
    for (const h of hooks) {
      try {
        await h.fn();
      } catch (err) {
        log.error({ err, hook: h.name }, 'fallo en hook de apagado');
      }
    }
    clearTimeout(timer);
    process.exit(code);
  }

  return {
    register(name: string, fn: Hook['fn']) {
      hooks.push({ name, fn });
    },
    listen() {
      process.once('SIGTERM', () => void run('SIGTERM'));
      process.once('SIGINT', () => void run('SIGINT'));
      process.on('uncaughtException', (err) => {
        log.fatal({ err }, 'uncaughtException');
        void run('uncaughtException', 1);
      });
      process.on('unhandledRejection', (err) => {
        log.fatal({ err }, 'unhandledRejection');
        void run('unhandledRejection', 1);
      });
    },
  };
}
