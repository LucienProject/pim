// Erreurs métier typées : l'API les traduit en statuts HTTP sans analyser leurs messages.
export class NotFoundError extends Error { readonly status = 404 }
export class InvalidError extends Error { readonly status = 422 }
export class ForbiddenError extends Error { readonly status = 403 }
export class ConflictError extends Error { readonly status = 409 }
export class UnauthorizedError extends Error { readonly status = 401 }
export class TooManyRequestsError extends Error { readonly status = 429 }
