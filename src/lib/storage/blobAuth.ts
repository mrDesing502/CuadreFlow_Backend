/**
 * Credenciales de Vercel Blob. Con token RW se pasa explícito; sin él no se pasa nada y el SDK usa
 * OIDC: token de la cabecera `x-vercel-oidc-token` (contexto de la petición en la Function, vía
 * `@vercel/oidc`; en local, VERCEL_OIDC_TOKEN) y el store de BLOB_STORE_ID.
 */
export const blobAuth = (token?: string): { token?: string } => (token ? { token } : {});
