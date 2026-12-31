import { ActionIcon, Alert, Badge, Button, Code, CopyButton, Group, Modal, MultiSelect, Select, Stack, Switch, Table, Tabs, Text, TextInput, Title, Tooltip } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconCheck, IconCopy } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, unwrap, type Role, type Schemas } from '../api/client'
import { useCategories } from '../api/model'
import { ROLE_LABELS, useMe } from '../session'

const fail = (e: Error) => notifications.show({ color: 'red', message: e.message, autoClose: false })
const ROLES = (Object.keys(ROLE_LABELS) as Role[]).map((r) => ({ value: r, label: ROLE_LABELS[r] }))
const useProfiles = () => useQuery({ queryKey: ['profiles'], queryFn: () => unwrap(api.GET('/profiles')) })

export function Users() {
  return (
    <Stack>
      <Title order={2}>Utilisateurs</Title>
      <Tabs defaultValue="members" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="members">Membres</Tabs.Tab>
          <Tabs.Tab value="profiles">Profils d'accès</Tabs.Tab>
          <Tabs.Tab value="tokens">Jetons d'API</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="members" pt="md"><Members /></Tabs.Panel>
        <Tabs.Panel value="profiles" pt="md"><Profiles /></Tabs.Panel>
        <Tabs.Panel value="tokens" pt="md"><Tokens /></Tabs.Panel>
      </Tabs>
    </Stack>
  )
}

/** Lien ou secret à copier : montré une seule fois. */
function Secret({ label, value }: { label: string; value: string }) {
  return (
    <Alert color="green" title={label}>
      <Group gap="xs" wrap="nowrap">
        <Code style={{ flex: 1, wordBreak: 'break-all' }}>{value}</Code>
        <CopyButton value={value}>
          {({ copied, copy }) => (
            <Tooltip label={copied ? 'Copié' : 'Copier'}>
              <ActionIcon variant="subtle" onClick={copy} aria-label="Copier">{copied ? <IconCheck size={16} /> : <IconCopy size={16} />}</ActionIcon>
            </Tooltip>
          )}
        </CopyButton>
      </Group>
    </Alert>
  )
}

// ---- Membres et invitations ----

function Members() {
  const me = useMe()
  const queries = useQueryClient()
  const users = useQuery({ queryKey: ['users'], queryFn: () => unwrap(api.GET('/users')) })
  const { data: profiles = [] } = useProfiles()
  const [form, setForm] = useState<{ email: string; role: Role; profile: string | null }>({ email: '', role: 'editor', profile: null })
  const [link, setLink] = useState<string | null>(null)
  const refresh = () => queries.invalidateQueries({ queryKey: ['users'] })

  const invite = useMutation({
    mutationFn: () => unwrap(api.POST('/users/invitations', { body: form })),
    onSuccess: (i) => { refresh(); setLink(i.link ?? null); setForm({ ...form, email: '' }) },
    onError: fail
  })
  const update = useMutation({
    mutationFn: (v: { email: string; role?: Role; profile?: string | null }) =>
      unwrap(api.PATCH('/users/{email}', { params: { path: { email: v.email } }, body: { role: v.role, profile: v.profile } })),
    onSuccess: refresh, onError: (e) => { refresh(); fail(e) }
  })
  const remove = useMutation({
    mutationFn: (email: string) => unwrap(api.DELETE('/users/{email}', { params: { path: { email } } })),
    onSuccess: refresh, onError: fail
  })
  const revoke = useMutation({
    mutationFn: (id: number) => unwrap(api.DELETE('/users/invitations/{id}', { params: { path: { id } } })),
    onSuccess: refresh, onError: fail
  })
  const profileOptions = profiles.map((p) => p.code)

  if (users.error) return <Alert color="red">{users.error.message}</Alert>
  return (
    <Stack>
      <Table striped>
        <Table.Thead><Table.Tr><Table.Th>Nom</Table.Th><Table.Th>Email</Table.Th><Table.Th>Rôle</Table.Th><Table.Th>Profil d'accès</Table.Th><Table.Th /></Table.Tr></Table.Thead>
        <Table.Tbody>
          {users.data?.members.map((m) => (
            <Table.Tr key={m.email}>
              <Table.Td>{m.name}{m.email === me.user?.email && <Badge ml="xs" size="xs" variant="light">vous</Badge>}</Table.Td>
              <Table.Td>{m.email}</Table.Td>
              <Table.Td>
                <Select size="xs" w={150} data={ROLES} value={m.role} allowDeselect={false} aria-label={`Rôle de ${m.email}`}
                  onChange={(role) => role && update.mutate({ email: m.email, role: role as Role })} />
              </Table.Td>
              <Table.Td>
                <Select size="xs" w={170} data={profileOptions} value={m.profile} clearable placeholder="Toutes les branches"
                  disabled={m.role === 'admin'} aria-label={`Profil de ${m.email}`} onChange={(profile) => update.mutate({ email: m.email, profile })} />
              </Table.Td>
              <Table.Td ta="right">
                <Button size="xs" color="red" variant="subtle"
                  onClick={() => confirm(`Retirer ${m.email} de l'espace ? Sa session sera fermée.`) && remove.mutate(m.email)}>Retirer</Button>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>

      <Title order={4}>Inviter</Title>
      <Group align="flex-end">
        <TextInput label="Email" type="email" w={280} value={form.email} onChange={(e) => setForm({ ...form, email: e.currentTarget.value })} />
        <Select label="Rôle" w={160} data={ROLES} value={form.role} allowDeselect={false}
          onChange={(role) => role && setForm({ ...form, role: role as Role, profile: role === 'admin' ? null : form.profile })} />
        <Select label="Profil d'accès" w={190} data={profileOptions} value={form.profile} clearable placeholder="Toutes les branches"
          disabled={form.role === 'admin'} onChange={(profile) => setForm({ ...form, profile })} />
        <Button disabled={!form.email} loading={invite.isPending} onClick={() => invite.mutate()}>Inviter</Button>
      </Group>
      <Text size="xs" c="dimmed">Admin : tout, dont le modèle et les utilisateurs. Éditeur : modifie les fiches de ses branches. Lecteur : consulte seulement.</Text>
      {link && <Secret label="Invitation créée : transmettez ce lien (valable 7 jours)" value={link} />}

      {!!users.data?.invitations.length && (
        <>
          <Title order={4}>Invitations en attente</Title>
          <Table>
            <Table.Tbody>
              {users.data.invitations.map((i) => (
                <Table.Tr key={i.id}>
                  <Table.Td>{i.email}</Table.Td>
                  <Table.Td>{ROLE_LABELS[i.role]}{i.profile && ` · ${i.profile}`}</Table.Td>
                  <Table.Td><Text size="sm" c="dimmed">expire le {new Date(i.expiresAt).toLocaleDateString('fr-FR')}</Text></Table.Td>
                  <Table.Td ta="right"><Button size="xs" variant="subtle" color="gray" onClick={() => revoke.mutate(i.id)}>Annuler</Button></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </>
      )}
    </Stack>
  )
}

// ---- Profils d'accès ----

function Profiles() {
  const queries = useQueryClient()
  const profiles = useProfiles()
  const { data: categories = [] } = useCategories()
  const [editing, setEditing] = useState<Schemas['Profile'] | 'new' | null>(null)
  const remove = useMutation({
    mutationFn: (code: string) => unwrap(api.DELETE('/profiles/{code}', { params: { path: { code } } })),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['profiles'] }), onError: fail
  })
  const label = (code: string) => categories.find((c) => c.code === code)?.path ?? code
  if (profiles.error) return <Alert color="red">{profiles.error.message}</Alert>
  return (
    <Stack>
      <Text size="sm" c="dimmed">Un profil limite un éditeur ou un lecteur à des branches de l'arborescence, sous-nœuds compris.</Text>
      <Table striped>
        <Table.Thead><Table.Tr><Table.Th>Profil</Table.Th><Table.Th>Branches</Table.Th><Table.Th /></Table.Tr></Table.Thead>
        <Table.Tbody>
          {profiles.data?.map((p) => (
            <Table.Tr key={p.code}>
              <Table.Td><Text ff="monospace" size="sm">{p.code}</Text></Table.Td>
              <Table.Td>{p.allCategories ? <Badge variant="light">toute l'arborescence</Badge> : p.categories.map(label).join(', ') || <Text span c="dimmed" size="sm">aucune</Text>}</Table.Td>
              <Table.Td ta="right">
                <Group gap="xs" justify="flex-end">
                  <Button size="xs" variant="subtle" onClick={() => setEditing(p)}>Modifier</Button>
                  <Button size="xs" variant="subtle" color="red" onClick={() => confirm(`Supprimer le profil « ${p.code} » ?`) && remove.mutate(p.code)}>Supprimer</Button>
                </Group>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Group><Button onClick={() => setEditing('new')}>Nouveau profil</Button></Group>
      {editing && <ProfileForm profile={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </Stack>
  )
}

function ProfileForm({ profile, onClose }: { profile: Schemas['Profile'] | null; onClose: () => void }) {
  const queries = useQueryClient()
  const { data: categories = [] } = useCategories()
  const [code, setCode] = useState(profile?.code ?? '')
  const [all, setAll] = useState(profile?.allCategories ?? false)
  const [branches, setBranches] = useState<string[]>(profile?.categories ?? [])
  const save = useMutation({
    mutationFn: () => profile
      ? unwrap(api.PATCH('/profiles/{code}', { params: { path: { code: profile.code } }, body: { allCategories: all, categories: branches } }))
      : unwrap(api.POST('/profiles', { body: { code, allCategories: all, categories: branches } })),
    onSuccess: () => { queries.invalidateQueries({ queryKey: ['profiles'] }); onClose() },
    onError: fail
  })
  return (
    <Modal opened onClose={onClose} title={profile ? `Profil « ${profile.code} »` : 'Nouveau profil'}>
      <Stack>
        {!profile && <TextInput label="Code" required value={code} onChange={(e) => setCode(e.currentTarget.value)} />}
        <Switch label="Toute l'arborescence" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} />
        <MultiSelect label="Branches" searchable disabled={all} value={branches} onChange={setBranches} limit={100}
          data={categories.map((c) => ({ value: c.code, label: c.path }))} />
        <Group justify="flex-end"><Button loading={save.isPending} disabled={!profile && !code} onClick={() => save.mutate()}>Enregistrer</Button></Group>
      </Stack>
    </Modal>
  )
}

// ---- Jetons d'API ----

function Tokens() {
  const queries = useQueryClient()
  const tokens = useQuery({ queryKey: ['tokens'], queryFn: () => unwrap(api.GET('/tokens')) })
  const { data: profiles = [] } = useProfiles()
  const [form, setForm] = useState<{ name: string; profile: string | null }>({ name: '', profile: null })
  const [secret, setSecret] = useState<string | null>(null)
  const refresh = () => queries.invalidateQueries({ queryKey: ['tokens'] })
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/tokens', { body: form })),
    onSuccess: (t) => { refresh(); setSecret(t.token); setForm({ name: '', profile: null }) },
    onError: fail
  })
  const revoke = useMutation({
    mutationFn: (name: string) => unwrap(api.DELETE('/tokens/{name}', { params: { path: { name } } })),
    onSuccess: refresh, onError: fail
  })
  if (tokens.error) return <Alert color="red">{tokens.error.message}</Alert>
  return (
    <Stack>
      <Text size="sm" c="dimmed">Pour les intégrations (ERP, site, scripts) : en-tête <Code>Authorization: Bearer …</Code>. Sans profil, un jeton administre l'espace.</Text>
      <Table striped>
        <Table.Thead><Table.Tr><Table.Th>Nom</Table.Th><Table.Th>Profil</Table.Th><Table.Th>Créé le</Table.Th><Table.Th /></Table.Tr></Table.Thead>
        <Table.Tbody>
          {tokens.data?.map((t) => (
            <Table.Tr key={`${t.name}-${t.createdAt}`} c={t.revokedAt ? 'dimmed' : undefined}>
              <Table.Td>{t.name}</Table.Td>
              <Table.Td>{t.profile ?? 'accès complet'}</Table.Td>
              <Table.Td>{new Date(t.createdAt).toLocaleDateString('fr-FR')}</Table.Td>
              <Table.Td ta="right">{t.revokedAt ? 'révoqué'
                : <Button size="xs" color="red" variant="subtle" onClick={() => confirm(`Révoquer le jeton « ${t.name} » ? Les intégrations qui l'utilisent cesseront de fonctionner.`) && revoke.mutate(t.name)}>Révoquer</Button>}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Group align="flex-end">
        <TextInput label="Nom du jeton" w={240} value={form.name} onChange={(e) => setForm({ ...form, name: e.currentTarget.value })} />
        <Select label="Profil d'accès" w={200} data={profiles.map((p) => p.code)} value={form.profile} clearable placeholder="Accès complet"
          onChange={(profile) => setForm({ ...form, profile })} />
        <Button disabled={!form.name} loading={create.isPending} onClick={() => create.mutate()}>Créer</Button>
      </Group>
      {secret && <Secret label="Jeton créé : copiez-le maintenant, il ne sera plus affiché" value={secret} />}
    </Stack>
  )
}
