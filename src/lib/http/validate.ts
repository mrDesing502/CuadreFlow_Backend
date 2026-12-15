import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';

interface Schemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Valida y reemplaza req.body/query/params por el valor parseado (04, requisito 5).
 * Los esquemas de body deben ser `.strict()`. Nada crudo llega a mongoose.
 */
export function validate(schemas: Schemas): RequestHandler {
  return (req, _res, next) => {
    if (schemas.params) {
      Object.defineProperty(req, 'params', { value: schemas.params.parse(req.params), writable: true });
    }
    if (schemas.query) {
      // En Express 5 req.query es un getter: se redefine con el valor validado.
      Object.defineProperty(req, 'query', { value: schemas.query.parse(req.query), writable: true });
    }
    if (schemas.body) {
      req.body = schemas.body.parse(req.body ?? {});
    }
    next();
  };
}
