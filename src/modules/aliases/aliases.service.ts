import { Types, type ClientSession } from 'mongoose';
import { Errors } from '../../lib/http/errors.js';
import { foldText, normalizeRef } from '../../lib/normalize/reference.js';
import { aliasUsable, type AliasDoc } from './aliases.model.js';
import { aliasesRepo } from './aliases.repo.js';
import type { CreateAliasBody, ListAliasesQuery } from './aliases.schemas.js';

const isDupKey = (err: unknown) => (err as { code?: number }).code === 11000;
const isObjectIdHex = (s: string) => /^[a-f0-9]{24}$/.test(s);

const encodeCursor = (id: Types.ObjectId) => Buffer.from(id.toString(), 'hex').toString('base64url');
function decodeCursor(c: string): string {
  const hex = Buffer.from(c, 'base64url').toString('hex');
  if (!isObjectIdHex(hex) || Buffer.from(hex, 'hex').toString('base64url') !== c) {
    throw Errors.validation([{ path: 'cursor', message: 'Cursor no válido' }]);
  }
  return hex;
}

export function toPublicAlias(a: AliasDoc) {
  return {
    id: a._id.toString(),
    bankRef: a.bankSig,
    salesRef: a.salesSig,
    hits: a.hits,
    rejects: a.rejects,
    usable: aliasUsable(a),
    source: a.source,
    lastUsedAt: a.lastUsedAt ?? null,
  };
}

export const aliasesService = {
  async list(businessId: string, query: ListAliasesQuery) {
    const q = query.q ? foldText(query.q) : undefined;
    const before = query.cursor ? new Types.ObjectId(decodeCursor(query.cursor)) : undefined;
    const rows = await aliasesRepo.list(businessId, {
      ...(q ? { q } : {}),
      limit: query.limit + 1,
      ...(before ? { before } : {}),
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toPublicAlias),
      nextCursor: rows.length > query.limit && last ? encodeCursor(last._id) : null,
    };
  },

  async create(businessId: string, userId: string, body: CreateAliasBody) {
    const bankSig = normalizeRef(body.bankRef).refSig;
    const salesSig = normalizeRef(body.salesRef).refSig;
    const details = [
      ...(bankSig ? [] : [{ path: 'bankRef', message: 'La referencia no contiene texto utilizable (solo números o ruido)' }]),
      ...(salesSig ? [] : [{ path: 'salesRef', message: 'La referencia no contiene texto utilizable (solo números o ruido)' }]),
    ];
    if (details.length > 0) throw Errors.validation(details);
    try {
      return toPublicAlias(await aliasesRepo.create(businessId, { bankSig, salesSig, createdBy: userId }));
    } catch (err) {
      if (isDupKey(err)) throw Errors.conflict('El alias ya existe');
      throw err;
    }
  },

  async remove(businessId: string, id: string): Promise<void> {
    if (!(await aliasesRepo.deleteById(businessId, id))) throw Errors.notFound('Alias no encontrado');
  },
};

/** Aprende (o refuerza) un alias confirmado. Lo usará 4.1b dentro de su transacción. */
export async function learn(args: {
  businessId: string;
  bankSig: string;
  salesSig: string;
  matchId?: string | Types.ObjectId;
  session?: ClientSession;
}): Promise<void> {
  if (!args.bankSig || !args.salesSig) return;
  await aliasesRepo.upsertHit(args.businessId, args.bankSig, args.salesSig, args.matchId, args.session);
}

/** Penaliza un alias existente al rechazar (no crea uno nuevo). */
export async function unlearn(args: {
  businessId: string;
  bankSig: string;
  salesSig: string;
  session?: ClientSession;
}): Promise<void> {
  if (!args.bankSig || !args.salesSig) return;
  await aliasesRepo.incRejects(args.businessId, args.bankSig, args.salesSig, args.session);
}
