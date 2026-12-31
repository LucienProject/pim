import { Alert, AppShell, Avatar, Burger, Button, Center, Group, Loader, Menu, Modal, NavLink, PasswordInput, Select, Stack, Text, TextInput, Tooltip, UnstyledButton } from '@mantine/core'
import { useDisclosure, useLocalStorage } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { IconBinaryTree, IconChevronDown, IconUserCog, IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand, IconPhoto, IconDownload, IconPackage, IconSchema, IconSearch, IconUpload, IconUsers } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { BrowserRouter, Navigate, NavLink as RouterLink, Route, Routes, useNavigate } from 'react-router'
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
// Menu, comme celui du PIM Quable : le travail courant en haut, l'administration en bas.
const NAV: { to: string; label: string; icon: typeof IconPackage; roles: Role[]; admin?: boolean }[] = [
  { to: '/products', label: 'Produits', icon: IconPackage, roles: ALL },
  { to: '/categories', label: 'Arborescence', icon: IconBinaryTree, roles: ALL },
  { to: '/media', label: 'Médias', icon: IconPhoto, roles: ALL },
  { to: '/imports', label: 'Imports', icon: IconUpload, roles: ['admin'] },
  { to: '/exports', label: 'Exports', icon: IconDownload, roles: ['admin'] },
  { to: '/model', label: 'Modèle', icon: IconSchema, roles: ['admin'], admin: true },
  { to: '/users', label: 'Utilisateurs', icon: IconUsers, roles: ['admin'], admin: true }
]
const initials = (name: string) => name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((x) => x[0]!.toUpperCase()).join('')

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
  const [collapsed, setCollapsed] = useLocalStorage({ key: 'pim.nav.collapsed', defaultValue: false })
  const [password, passwordModal] = useDisclosure(false)
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const admin = NAV.filter((n) => n.roles.includes(me.role) && n.admin)
  const [adminOpen, setAdminOpen] = useLocalStorage({ key: 'pim.nav.admin', defaultValue: true })
  const logout = useMutation({ mutationFn: () => unwrap(api.POST('/auth/logout')), onSettled: () => open(null) })
  const switchTo = useMutation({
    mutationFn: (tenant: string) => unwrap(api.POST('/auth/switch', { body: { tenant } })),
    onSuccess: open,
    onError: (e) => notifications.show({ color: 'red', message: e.message })
  })
  return (
    <AppShell header={{ height: 64 }} navbar={{ width: collapsed ? 64 : 264, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="xl">
      <AppShell.Header className="q-topbar">
        <Group h="100%" px="lg" justify="space-between" wrap="nowrap">
          <Group gap="md" wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" color="white" aria-label="Menu" />
            <RouterLink to="/products" className="q-topbar__brand" aria-label="Accueil">
              <span className="q-topbar__logo"><img src="/quable-mark-white.png" alt="" /></span>
              <span className="q-topbar__name">Quable</span>
            </RouterLink>
          </Group>
          {/* Recherche de la barre du haut : ouvre la fiche d'un produit par son code. */}
          <form className="q-topbar__search" onSubmit={(e) => { e.preventDefault(); if (code.trim()) { navigate(`/products/${encodeURIComponent(code.trim())}`); setCode('') } }}>
            <TextInput placeholder="Ouvrir un produit par son code…" value={code} onChange={(e) => setCode(e.currentTarget.value)} aria-label="Code du produit à ouvrir"
              rightSection={<IconSearch size={16} />} classNames={{ input: 'q-topbar__search-input' }} visibleFrom="md" />
          </form>
          <Group gap="sm" wrap="nowrap">
            {me.tenants.length > 1 ? (
              <Select size="xs" w={200} value={me.tenant.code} allowDeselect={false} aria-label="Espace" classNames={{ input: 'q-topbar__search-input' }}
                data={me.tenants.map((t) => ({ value: t.code, label: t.name ?? t.code }))} onChange={(v) => v && v !== me.tenant.code && switchTo.mutate(v)} />
            ) : <Text size="sm" className="q-topbar__tenant">{me.tenant.name ?? me.tenant.code}</Text>}
            <Menu position="bottom-end">
              <Menu.Target>
                <UnstyledButton aria-label={me.user?.name ?? 'Jeton d’API'} className="q-topbar__account">
                  <Group gap={6} wrap="nowrap">
                    <Avatar size={28} radius="xl" color="quable" variant="filled">{initials(me.user?.name ?? me.user?.email ?? 'API')}</Avatar>
                    <Text size="sm" c="white" visibleFrom="md">{me.user?.name ?? 'Jeton d’API'}</Text>
                    <IconChevronDown size={14} color="white" />
                  </Group>
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>{me.user?.email} · {ROLE_LABELS[me.role]}{me.profile && ` · ${me.profile}`}</Menu.Label>
                {me.user && <Menu.Item onClick={passwordModal.open}>Changer de mot de passe</Menu.Item>}
                <Menu.Item onClick={() => logout.mutate()}>Se déconnecter</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm" className="q-nav" data-collapsed={collapsed || undefined}>
        <UnstyledButton className="q-nav__collapse" onClick={() => setCollapsed(!collapsed)} aria-label={collapsed ? 'Déplier le menu' : 'Réduire le menu'} visibleFrom="sm">
          {collapsed ? <IconLayoutSidebarLeftExpand size={18} /> : <><IconLayoutSidebarLeftCollapse size={18} /><span>Réduire</span></>}
        </UnstyledButton>
        <div className="q-nav__top">
          {NAV.filter((n) => n.roles.includes(me.role) && !n.admin).map(({ to, label, icon: Icon }) => (
            <Tooltip key={to} label={label} position="right" disabled={!collapsed}>
              <NavLink component={RouterLink} to={to} label={collapsed ? undefined : label} aria-label={label} className="q-nav__item"
                leftSection={<Icon size={20} stroke={1.5} />} />
            </Tooltip>
          ))}
        </div>
        {/* Administration : un groupe dépliable en bas du menu, comme dans le PIM Quable. */}
        {admin.length > 0 && (
          <div className="q-nav__bottom">
            {collapsed ? admin.map(({ to, label, icon: Icon }) => (
              <Tooltip key={to} label={label} position="right">
                <NavLink component={RouterLink} to={to} aria-label={label} className="q-nav__item" leftSection={<Icon size={20} stroke={1.5} />} />
              </Tooltip>
            )) : (
              <NavLink label="Administration" className="q-nav__item q-nav__group" leftSection={<IconUserCog size={20} stroke={1.5} />}
                opened={adminOpen} onChange={setAdminOpen} childrenOffset={0}>
                <Text className="q-nav__section">Données</Text>
                {admin.map(({ to, label }) => (
                  <NavLink key={to} component={RouterLink} to={to} label={label} aria-label={label} className="q-nav__item q-nav__subitem" />
                ))}
              </NavLink>
            )}
          </div>
        )}
      </AppShell.Navbar>
      <AppShell.Main className="q-main">{children}</AppShell.Main>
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
