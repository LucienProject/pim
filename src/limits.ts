// Limites de débit en mémoire, par processus. Prototype : plusieurs instances d'API auront chacune les leurs ;
// en production, un compteur partagé (PostgreSQL ou Redis) prendra le relais.
import { TooManyRequestsError } from './errors.ts'

export class RateLimit {
  private readonly hits = new Map<string, number[]>()
  private readonly max: number
  private readonly windowMs: number
  private readonly message: string
  constructor(max: number, windowMs: number, message: string) { this.max = max; this.windowMs = windowMs; this.message = message }

  /** Refuse (429) si la clé a déjà atteint sa limite dans la fenêtre. */
  check(key: string): void {
    const now = Date.now()
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs)
    this.hits.set(key, recent)
    if (recent.length >= this.max) throw new TooManyRequestsError(this.message)
  }

  hit(key: string): void {
    const list = this.hits.get(key) ?? []
    list.push(Date.now())
    this.hits.set(key, list)
    if (this.hits.size > 50_000) this.hits.delete(this.hits.keys().next().value!) // borne la mémoire
  }

  reset(key: string): void { this.hits.delete(key) }
}
