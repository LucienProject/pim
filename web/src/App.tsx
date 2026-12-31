import { Alert, AppShell, Burger, Button, Center, Group, Loader, Menu, Modal, NavLink, PasswordInput, Select, Stack, Text } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { IconBinaryTree, IconChevronDown, IconPhoto, IconDownload, IconPackage, IconSchema, IconUpload, IconUsers } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { BrowserRouter, Navigate, NavLink as RouterLink, Route, Routes } from 'react-router'
import { api, unwrap, whenUnauthorized, type Role } from './api/client'
import { Forgot, Invitation, Login, Reset, Signup } from './pages/Auth'
import { Categories } from './pages/Categories'
import { Exports } from './pages/Exports'
import { ImportDetail } from './pages/ImportDetail'
import { Imports } from './pages/Imports'
import { MediaLibrary } from './pages/Media'
import { Model } from './pages/Model'
import { ProductPage } from './pages/Product'
import { Products } from './pages/Products'
import { Users } from './pages/Users'
import { ME, ROLE_LABELS, useMe, useOpenSession, useSession } from './session'

const ALL: Role[] = ['admin', 'editor', 'reader']
const NAV: { to: string; label: string; icon: typeof IconPackage; roles: Role[] }[] = [
  { to: '/products', label: 'Produits', icon: IconPackage, roles: ALL },
  { to: '/categories', label: 'Arborescence', icon: IconBinaryTree, roles: ALL },
  { to: '/media', label: 'Médias', icon: IconPhoto, roles: ALL },
  { to: '/imports', label: 'Imports', icon: IconUpload, roles: ['admin'] },
  { to: '/exports', label: 'Exports', icon: IconDownload, roles: ['admin'] },
  { to: '/model', label: 'Modèle', icon: IconSchema, roles: ['admin'] },
  { to: '/users', label: 'Utilisateurs', icon: IconUsers, roles: ['admin'] }
]

export function App() {
  return <BrowserRouter><Root /></BrowserRouter>
}

function Root() {
  const session = useSession()
  const open = useOpenSession()
  const queries = useQueryClient()
  // Session expirée en cours de route (401) : retour à la connexion, sans rien garder du client.
  // Hors session (mot de passe faux à la connexion), il n'y a rien à fermer.
  useEffect(() => whenUnauthorized(() => { if (queries.getQueryData(ME)) open(null) }), [])
  if (session.isPending) return <Center h="100vh"><Loader /></Center>
  if (session.error) return <Center h="100vh"><Alert color="red">{session.error.message}</Alert></Center>
  // Pages accessibles sans session (et avec : accepter une invitation ouvre une nouvelle session).
  const shared = (
    <>
      <Route path="/invitation" element={<Invitation />} />
      <Route path="/reset" element={<Reset />} />
    </>
  )
  if (!session.data) {
    return (
      <Routes>
        {shared}
        <Route path="/signup" element={<Signup />} />
        <Route path="/forgot" element={<Forgot />} />
        <Route path="*" element={<Login />} />
      </Routes>
    )
  }
  const role = session.data.role
  const allowed = (to: string) => NAV.find((n) => n.to === to)!.roles.includes(role)
  return (
    <Routes>
      {shared}
      <Route path="*" element={
        <Shell>
          <Routes>
            <Route path="/" element={<Navigate to="/products" replace />} />
            <Route path="/products" element={<Products />} />
            <Route path="/products/:code" element={<ProductPage />} />
            <Route path="/categories" element={<Categories />} />
            <Route path="/media" element={<MediaLibrary />} />
            {allowed('/imports') && <Route path="/imports" element={<Imports />} />}
            {allowed('/imports') && <Route path="/imports/:id" element={<ImportDetail />} />}
            {allowed('/exports') && <Route path="/exports" element={<Exports />} />}
            {allowed('/model') && <Route path="/model" element={<Model />} />}
            {allowed('/users') && <Route path="/users" element={<Users />} />}
            <Route path="*" element={<Navigate to="/products" replace />} />
          </Routes>
        </Shell>
      } />
    </Routes>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  const me = useMe()
  const open = useOpenSession()
  const [opened, { toggle }] = useDisclosure()
  const [password, passwordModal] = useDisclosure(false)
  const logout = useMutation({ mutationFn: () => unwrap(api.POST('/auth/logout')), onSettled: () => open(null) })
  const switchTo = useMutation({
    mutationFn: (tenant: string) => unwrap(api.POST('/auth/switch', { body: { tenant } })),
    onSuccess: open,
    onError: (e) => notifications.show({ color: 'red', message: e.message })
  })
  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 220, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="lg">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <Text fw={700} size="lg">PIM</Text>
            {me.tenants.length > 1 ? (
              <Select size="xs" w={220} value={me.tenant.code} allowDeselect={false} aria-label="Espace"
                data={me.tenants.map((t) => ({ value: t.code, label: t.name ?? t.code }))} onChange={(v) => v && v !== me.tenant.code && switchTo.mutate(v)} />
            ) : <Text c="dimmed">{me.tenant.name ?? me.tenant.code}</Text>}
          </Group>
          <Menu position="bottom-end">
            <Menu.Target>
              <Button variant="subtle" color="gray" rightSection={<IconChevronDown size={14} />}>
                {me.user?.name ?? 'Jeton d’API'}
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Label>{me.user?.email} · {ROLE_LABELS[me.role]}{me.profile && ` · ${me.profile}`}</Menu.Label>
              {me.user && <Menu.Item onClick={passwordModal.open}>Changer de mot de passe</Menu.Item>}
              <Menu.Item onClick={() => logout.mutate()}>Se déconnecter</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm">
        {NAV.filter((n) => n.roles.includes(me.role)).map(({ to, label, icon: Icon }) => (
          <NavLink key={to} component={RouterLink} to={to} label={label} leftSection={<Icon size={18} stroke={1.6} />} />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
      <PasswordChange opened={password} onClose={passwordModal.close} />
    </AppShell>
  )
}

function PasswordChange({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const [form, setForm] = useState({ current: '', password: '' })
  const change = useMutation({
    mutationFn: () => unwrap(api.POST('/auth/password', { body: form })),
    onSuccess: () => { notifications.show({ color: 'green', message: 'Mot de passe changé ; vos autres sessions sont fermées.' }); setForm({ current: '', password: '' }); onClose() }
  })
  return (
    <Modal opened={opened} onClose={onClose} title="Changer de mot de passe">
      <Stack component="form" onSubmit={(e: React.FormEvent) => { e.preventDefault(); change.mutate() }}>
        <PasswordInput label="Mot de passe actuel" required autoComplete="current-password" value={form.current} onChange={(e) => setForm({ ...form, current: e.currentTarget.value })} />
        <PasswordInput label="Nouveau mot de passe" description="10 caractères au moins" required autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.currentTarget.value })} />
        {change.error && <Alert color="red">{change.error.message}</Alert>}
        <Group justify="flex-end"><Button type="submit" loading={change.isPending}>Enregistrer</Button></Group>
      </Stack>
    </Modal>
  )
}
