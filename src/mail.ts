// Emails sortants. Prototype : ils sont écrits dans catalog.mail_outbox (dans la transaction qui les décide)
// et journalisés ; un vrai envoi (SMTP, service d'emails) lira cette table.
import type pg from 'pg'
import { directoryQuery } from './tenants.ts'

/** Adresse de l'interface, pour les liens des emails. */
export const APP_URL = (process.env.PIM_APP_URL ?? 'http://localhost:5173').replace(/\/$/, '')

export async function queueMail(c: pg.ClientBase, to: string, subject: string, body: string): Promise<void> {
  await c.query('INSERT INTO catalog.mail_outbox (recipient, subject, body) VALUES ($1, $2, $3)', [to, subject, body])
  // Les liens donnent accès à un compte : jamais dans les journaux de production.
  if (process.env.NODE_ENV !== 'production' && process.env.PIM_LOG_MAILS !== '0') console.log(`[email] ${to} — ${subject}\n${body}\n`)
}

export async function recentMails(limit = 10) {
  return directoryQuery<{ recipient: string; subject: string; body: string; created_at: Date }>(
    'SELECT recipient, subject, body, created_at FROM catalog.mail_outbox ORDER BY id DESC LIMIT $1', [limit])
}
