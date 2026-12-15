import type { CookieOptions, RequestHandler } from 'express';
import { Errors } from '../../lib/http/errors.js';
import { SESSION_COOKIE } from './auth.middleware.js';
import type { AuthService } from './auth.service.js';
import type { LoginBody } from './auth.schemas.js';

/** Prefijo __Host-: exige Secure, Path=/ y sin Domain (no se comparte con subdominios). */
const cookieBase: CookieOptions = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' };

export function createAuthController(service: AuthService, ttlSeconds: number) {
  const login: RequestHandler = async (req, res) => {
    const { token, user } = await service.login(req.body as LoginBody, String(req.id));
    res.cookie(SESSION_COOKIE, token, { ...cookieBase, maxAge: ttlSeconds * 1000 });
    res.status(200).json({ data: user });
  };

  const logout: RequestHandler = async (req, res) => {
    if (!req.auth) throw Errors.unauthorized();
    await service.logout(req.auth, String(req.id));
    res.clearCookie(SESSION_COOKIE, cookieBase);
    res.status(204).end();
  };

  const me: RequestHandler = async (req, res) => {
    if (!req.auth) throw Errors.unauthorized();
    res.json({ data: await service.me(req.auth) });
  };

  return { login, logout, me };
}
