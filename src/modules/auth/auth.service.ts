import { Errors } from '../../lib/http/errors.js';
import { activityService } from '../activity/activity.service.js';
import { toPublicUser, usersService } from '../users/users.service.js';
import type { SessionStore } from './session.store.js';
import type { LoginBody } from './auth.schemas.js';
import type { AuthContext } from './auth.types.js';

export function createAuthService(sessions: SessionStore) {
  return {
    async login(input: LoginBody, requestId?: string) {
      const user = await usersService.verifyCredentials(input.email, input.password);
      if (!user) throw Errors.invalidCredentials();
      const pub = toPublicUser(user);
      // Token nuevo en cada login: evita fijación de sesión.
      // `sv` sale del mismo documento cuyo hash se verificó: si la contraseña cambia entre medias, no vale.
      const token = await sessions.create({
        userId: pub.id,
        businessId: pub.businessId,
        role: pub.role,
        sv: user.sessionVersion ?? 0,
      });
      await activityService.record({ businessId: pub.businessId, userId: pub.id, action: 'auth.login', requestId });
      return { token, user: pub };
    },

    async logout(auth: AuthContext, requestId?: string) {
      await sessions.destroy(auth.sessionToken);
      await activityService.record({
        businessId: auth.businessId,
        userId: auth.userId,
        action: 'auth.logout',
        requestId,
      });
    },

    async me(auth: AuthContext) {
      const user = await usersService.findActiveById(auth.userId);
      if (!user) throw Errors.unauthorized();
      return toPublicUser(user);
    },
  };
}
export type AuthService = ReturnType<typeof createAuthService>;
