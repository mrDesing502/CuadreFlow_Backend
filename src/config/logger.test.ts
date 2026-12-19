import { Writable } from 'node:stream';
import { pino } from 'pino';
import { pinoHttp } from 'pino-http';
import { describe, expect, it } from 'vitest';
import { errSerializer, httpErrSerializer, REDACT_PATHS } from './logger.js';

function capture() {
  const lines: string[] = [];
  const dest = new Writable({
    write(chunk: Buffer, _e, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  const log = pino({ serializers: { err: errSerializer }, redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, dest);
  return { log, out: () => lines.join('') };
}

function bulkError() {
  const e = Object.assign(new Error('E11000 duplicate key error collection: x index: k dup key: { ref: "SECRETO-123" }'), {
    name: 'MongoBulkWriteError',
    code: 11000,
    writeErrors: [{ code: 11000, errmsg: 'dup key: { ref: "SECRETO-123" }', op: { payerName: 'Juan Perez', amountCents: 987654321, raw: 'FILA-SECRETA' } }],
    result: { insertedIds: [{ _id: 'x' }] },
    insertedDocs: [{ payerName: 'Maria', desc: 'FILA-SECRETA' }],
  });
  return e;
}

describe('errSerializer', () => {
  it('conserva nombre, código y stack, sin filas ni valores de clave', () => {
    const { log, out } = capture();
    log.error({ err: bulkError() }, 'fallo');
    const text = out();
    expect(text).not.toMatch(/SECRETO|SECRETA|Juan|Maria|987654321/);
    const j = JSON.parse(text) as { err: { type: string; code: number; message: string; stack: string } };
    expect(j.err.type).toBe('MongoBulkWriteError');
    expect(j.err.code).toBe(11000);
    expect(j.err.message).toMatch(/E11000/);
    expect(j.err.stack).toContain('logger.test');
  });

  it('oculta también llaves anidadas o sin cerrar', () => {
    for (const m of ['dup key: { a: { b: 1 }, ref: "SECRETO" } fin', 'dup key: { ref: "SECRETO']) {
      const { log, out } = capture();
      log.error({ err: new Error(m) }, 'x');
      expect(out()).not.toContain('SECRETO');
      expect(out()).toContain('dup key');
    }
  });

  it('errores normales conservan su mensaje', () => {
    const { log, out } = capture();
    log.error({ err: new TypeError('algo falló') }, 'x');
    expect(JSON.parse(out()).err).toMatchObject({ type: 'TypeError', message: 'algo falló' });
  });

  it('pino-http (req.log) tampoco registra filas', () => {
    const { log, out } = capture();
    const http = pinoHttp({ logger: log, serializers: { err: httpErrSerializer } });
    http.logger.error({ err: bulkError() }, 'a');
    const req = { headers: {}, url: '/x', method: 'GET' } as never;
    const res = { on: () => undefined, setHeader: () => undefined } as never;
    http(req, res);
    (req as { log: typeof log }).log.error({ err: bulkError() }, 'b');
    expect(out()).toContain('MongoBulkWriteError');
    expect(out()).not.toMatch(/SECRETO|SECRETA|Juan|Maria|987654321/);
  });

  it('acepta valores que no son Error', () => {
    const { log, out } = capture();
    log.error({ err: 'texto' }, 'x');
    expect(out()).toContain('texto');
  });
});
