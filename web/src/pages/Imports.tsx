import { Alert, Anchor, Card, Group, SegmentedControl, Stack, Table, Text, Title } from '@mantine/core'
import { Dropzone } from '@mantine/dropzone'
import { notifications } from '@mantine/notifications'
import { IconFileSpreadsheet, IconUpload, IconX } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, raw, unwrap, type Import } from '../api/client'
import { StatusBadge } from '../components/Status'
import { KIND_NAMES } from './ImportDetail'

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export function Imports() {
  const [kind, setKind] = useState<Import['kind']>('products')
  const [busy, setBusy] = useState(false)
  const navigate = useNavigate()
  const list = useQuery({ queryKey: ['imports'], queryFn: () => unwrap(api.GET('/imports')), refetchInterval: (q) => (q.state.data?.some((i) => i.status === 'running' || i.status === 'queued') ? 2000 : false) })

  /** Le fichier part tel quel dans le corps : l'API le reçoit en flux et l'analyse. */
  const upload = async (file: File) => {
    setBusy(true)
    try {
      const type = file.name.toLowerCase().endsWith('.xlsx') ? XLSX : 'text/csv'
      const created: Import = await (await raw(`/imports?kind=${kind}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, headers: { 'Content-Type': type } })).json()
      navigate(`/imports/${created.id}`)
    } catch (e) {
      notifications.show({ color: 'red', message: (e as Error).message, autoClose: false })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Stack>
      <Title order={2}>Imports</Title>
      <Card withBorder>
        <Stack>
          <SegmentedControl value={kind} onChange={(v) => setKind(v as typeof kind)} w="fit-content"
            data={(Object.keys(KIND_NAMES) as Import['kind'][]).map((value) => ({ value, label: KIND_NAMES[value] }))} />
          <Dropzone onDrop={([f]) => f && upload(f)} loading={busy} multiple={false} maxSize={2 * 1024 ** 3}
            accept={{ 'text/csv': ['.csv', '.txt'], [XLSX]: ['.xlsx'] }}
            onReject={() => notifications.show({ color: 'red', message: 'Fichier CSV ou XLSX attendu' })}>
            <Group justify="center" gap="xl" mih={120} style={{ pointerEvents: 'none' }}>
              <Dropzone.Accept><IconUpload size={44} stroke={1.5} /></Dropzone.Accept>
              <Dropzone.Reject><IconX size={44} stroke={1.5} /></Dropzone.Reject>
              <Dropzone.Idle><IconFileSpreadsheet size={44} stroke={1.5} /></Dropzone.Idle>
              <div>
                <Text size="lg">Déposez un fichier CSV ou Excel, ou cliquez pour le choisir</Text>
                <Text size="sm" c="dimmed">Rien n'est importé avant que vous ayez vérifié la correspondance des colonnes.</Text>
              </div>
            </Group>
          </Dropzone>
        </Stack>
      </Card>
      {list.error && <Alert color="red">{list.error.message}</Alert>}
      <Table striped highlightOnHover>
        <Table.Thead><Table.Tr><Table.Th>N°</Table.Th><Table.Th>Fichier</Table.Th><Table.Th>Contenu</Table.Th><Table.Th>Statut</Table.Th><Table.Th>Résultat</Table.Th><Table.Th>Déposé le</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>
          {(list.data ?? []).map((i) => (
            <Table.Tr key={i.id}>
              <Table.Td><Anchor component={Link} to={`/imports/${i.id}`}>{i.id}</Anchor></Table.Td>
              <Table.Td>{i.fileName}</Table.Td>
              <Table.Td>{KIND_NAMES[i.kind]}</Table.Td>
              <Table.Td><StatusBadge status={i.status} dryRun={i.dryRun} /></Table.Td>
              <Table.Td><Text size="sm">{i.counts ? `${i.counts.created} créés, ${i.counts.updated} modifiés, ${i.counts.unchanged} inchangés, ${i.counts.failed} en erreur` : '—'}</Text></Table.Td>
              <Table.Td>{new Date(i.createdAt).toLocaleString('fr-FR')}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Stack>
  )
}
