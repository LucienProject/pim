import { Badge } from '@mantine/core'

const STATUS: Record<string, [string, string]> = {
  draft: ['gray', 'à lancer'], queued: ['yellow', 'en attente'], running: ['blue', 'en cours'], done: ['green', 'terminé'], failed: ['red', 'en échec']
}
export const StatusBadge = ({ status, dryRun }: { status: string; dryRun?: boolean }) => {
  const [color, label] = STATUS[status] ?? ['gray', status]
  return <Badge color={color} variant="light">{label}{dryRun && status !== 'draft' ? ' (vérification)' : ''}</Badge>
}
