import type { Role } from '../users/users.model.js';

export interface AuthContext {
  userId: string;
  businessId: string;
  role: Role;
  sessionToken: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    /** Presente solo detrás de requireAuth. */
    auth?: AuthContext;
  }
}
