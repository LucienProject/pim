import { Alert, Button, Card, Group, MultiSelect, SegmentedControl, Select, Stack, Table, Text, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api, download, unwrap } from '../api/client'
import { useAttributes, useChannels, useLocales } from '../api/model'
import { StatusBadge } from '../components/Status'

const seconds = (from: string, to: string | null) => (to ? `${Math.round((new Date(to).getTime() - new Date(from).getTime()) / 100) / 10} s` : '—')

/** Export d'un canal : arborescence, affectations et produits, dans une archive ZIP. */
export function Exports() {
  const queries = useQueryClient()
  const { data: channels = [] } = useChannels()
  const { data: locales = [] } = useLocales()
  const { data: attributes = [] } = useAttributes()
  const [channel, setChannel] = useState<string | null>(null)
  const [format, setFormat] = useState<'jsonl' | 'csv'>('jsonl')
  const [langs, setLangs] = useState<string[]>([])
  const [attrs, setAttrs] = useState<string[]>([])
  useEffect(() => { if (!channel && channels[0]) setChannel(channels[0].code) }, [channels])
  const list = useQuery({
    queryKey: ['exports'], queryFn: () => unwrap(api.GET('/exports')),
    refetchInterval: (q) => (q.state.data?.some((x) => x.status === 'running' || x.status === 'queued') ? 1000 : false)
  })
  const start = useMutation({
    mutationFn: () => unwrap(api.POST('/channels/{channel}/exports', { params: { path: { channel: channel! } }, body: {
      format, ...(langs.length ? { locales: langs } : {}), ...(attrs.length ? { attributes: attrs } : {})
    } })),
    onSuccess: (r) => { queries.invalidateQueries({ queryKey: ['exports'] }); notifications.show({ message: `Export ${r.id} lancé` }) },
    onError: (e) => notifications.show({ color: 'red', message: e.message, autoClose: false })
  })

  return (
    <Stack>
      <Title order={2}>Exports de canal</Title>
      <Card withBorder>
        <Stack gap="sm">
          <Group grow align="flex-end">
            <Select label="Canal" data={channels.map((c) => c.code)} value={channel} onChange={setChannel} allowDeselect={false} />
            <div>
              <Text size="sm" fw={500} mb={4}>Format des produits</Text>
              <SegmentedControl fullWidth value={format} onChange={(v) => setFormat(v as typeof format)} data={[{ value: 'jsonl', label: 'JSONL' }, { value: 'csv', label: 'CSV' }]} />
            </div>
          </Group>
          <MultiSelect label="Langues" placeholder="Toutes" searchable data={locales.map((l) => l.code)} value={langs} onChange={setLangs} />
          <MultiSelect label="Attributs" placeholder="Tous ceux du type" searchable limit={100} data={attributes.map((a) => a.code)} value={attrs} onChange={setAttrs} />
          <Group justify="flex-end"><Button disabled={!channel} loading={start.isPending} onClick={() => start.mutate()}>Lancer l'export</Button></Group>
        </Stack>
      </Card>
      {list.error && <Alert color="red">{list.error.message}</Alert>}
      <Table striped highlightOnHover>
        <Table.Thead><Table.Tr><Table.Th>N°</Table.Th><Table.Th>Canal</Table.Th><Table.Th>Statut</Table.Th><Table.Th>Lancé le</Table.Th><Table.Th>Durée</Table.Th><Table.Th>Contenu</Table.Th><Table.Th /></Table.Tr></Table.Thead>
        <Table.Tbody>
          {(list.data ?? []).map((x) => {
            const report = x.report as { products?: number; nodes?: number; error?: string } | null
            return (
              <Table.Tr key={x.id}>
                <Table.Td>{x.id}</Table.Td>
                <Table.Td>{x.channel}</Table.Td>
                <Table.Td><StatusBadge status={x.status} /></Table.Td>
                <Table.Td>{new Date(x.startedAt).toLocaleString('fr-FR')}</Table.Td>
                <Table.Td>{seconds(x.startedAt, x.finishedAt)}</Table.Td>
                <Table.Td><Text size="sm" c={report?.error ? 'red' : undefined} lineClamp={2}>
                  {report?.error ?? (report?.products !== undefined ? `${report.products.toLocaleString('fr-FR')} produits, ${report.nodes} nœuds` : '—')}
                </Text></Table.Td>
                <Table.Td>{x.file && <Button size="xs" variant="light" onClick={() => download(`/exports/${x.id}/file`, `export-${x.channel}-${x.id}.zip`)}>Télécharger</Button>}</Table.Td>
              </Table.Tr>
            )
          })}
        </Table.Tbody>
      </Table>
    </Stack>
  )
}
