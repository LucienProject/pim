// Utilisateur connecté (GET /auth/me), partagé par toute l'application via TanStack Query.
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError, unwrap, type Me } from './api/client'

export const ME = ['me']

/** null : personne n'est connecté (l'API a répondu 401). */
export function useSession() {
  return useQuery({
    queryKey: ME, staleTime: Infinity, retry: false,
    queryFn: async (): Promise<Me | null> => {
      try {
        return await unwrap(api.GET('/auth/me'))
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null
        throw e
      }
    }
  })
}

/** Utilisateur connecté : à n'appeler que sous l'application authentifiée. */
export function useMe(): Me {
  return useSession().data!
}

/** Après connexion, changement d'espace ou déconnexion : plus rien du client précédent ne doit rester en cache. */
export function useOpenSession() {
  const queries = useQueryClient()
  return (me: Me | null) => {
    // Pas de clear() : il détacherait aussi la requête « me », que l'application observe pour savoir qui est connecté.
    queries.removeQueries({ predicate: (q) => q.queryKey[0] !== ME[0] })
    queries.setQueryData(ME, me)
  }
}

export const ROLE_LABELS = { admin: 'Administrateur', editor: 'Éditeur', reader: 'Lecteur' } as const
