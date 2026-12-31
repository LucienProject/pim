import { Alert, Anchor, Button, Center, Loader, Paper, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { api, unwrap } from '../api/client'
import { ROLE_LABELS, useOpenSession } from '../session'

function Card({ title, subtitle, children, onSubmit }: { title: string; subtitle?: React.ReactNode; children: React.ReactNode; onSubmit?: () => void }) {
  return (
    <Center mih="100vh" bg="gray.0" py="xl">
      <Paper withBorder shadow="lg" radius="lg" p="xl" w={440} component="form" onSubmit={(e: React.FormEvent) => { e.preventDefault(); onSubmit?.() }}>
        <Stack>
          <div>
            <div className="q-topbar__brand" style={{ marginBottom: 16 }}>
              <img src="/quable-mark.png" alt="" style={{ height: 32 }} />
              <span className="q-topbar__name">Quable <span className="q-topbar__product">PIM</span></span>
            </div>
            <Title order={2}>{title}</Title>
            {subtitle && <Text c="dimmed" size="sm" mt={4}>{subtitle}</Text>}
          </div>
          {children}
        </Stack>
      </Paper>
    </Center>
  )
}

/** Ouvre l'application une fois la session posée par l'API. */
function useEnter() {
  const open = useOpenSession()
  const navigate = useNavigate()
  return (me: Parameters<typeof open>[0]) => { open(me); navigate('/products', { replace: true }) }
}

export function Login() {
  const enter = useEnter()
  const [params] = useSearchParams()
  const [form, setForm] = useState({ email: '', password: '' })
  const login = useMutation({ mutationFn: () => unwrap(api.POST('/auth/login', { body: form })), onSuccess: enter })
  return (
    <Card title="Connexion" onSubmit={() => login.mutate()}>
      {params.get('reset') && <Alert color="green">Mot de passe enregistré : connectez-vous.</Alert>}
      <TextInput label="Email" type="email" autoComplete="username" required autoFocus value={form.email} onChange={(e) => setForm({ ...form, email: e.currentTarget.value })} />
      <PasswordInput label="Mot de passe" autoComplete="current-password" required value={form.password} onChange={(e) => setForm({ ...form, password: e.currentTarget.value })} />
      {login.error && <Alert color="red">{login.error.message}</Alert>}
      <Button type="submit" loading={login.isPending}>Se connecter</Button>
      <Text size="sm" ta="center">
        <Anchor component={Link} to="/forgot">Mot de passe oublié ?</Anchor> · <Anchor component={Link} to="/signup">Créer un espace</Anchor>
      </Text>
    </Card>
  )
}

export function Signup() {
  const enter = useEnter()
  const [form, setForm] = useState({ company: '', name: '', email: '', password: '' })
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.currentTarget.value })
  const signup = useMutation({ mutationFn: () => unwrap(api.POST('/auth/signup', { body: form })), onSuccess: enter })
  return (
    <Card title="Créer un espace" subtitle="Votre catalogue, vos attributs, vos langues : vous serez administrateur de l'espace." onSubmit={() => signup.mutate()}>
      <TextInput label="Société" required autoFocus value={form.company} onChange={set('company')} />
      <TextInput label="Votre nom" required autoComplete="name" value={form.name} onChange={set('name')} />
      <TextInput label="Email" type="email" required autoComplete="username" value={form.email} onChange={set('email')} />
      <PasswordInput label="Mot de passe" description="10 caractères au moins" required autoComplete="new-password" value={form.password} onChange={set('password')} />
      {signup.error && <Alert color="red">{signup.error.message}</Alert>}
      <Button type="submit" loading={signup.isPending}>Créer l'espace</Button>
      <Text size="sm" ta="center">Déjà un compte ? <Anchor component={Link} to="/">Se connecter</Anchor></Text>
    </Card>
  )
}

export function Forgot() {
  const [email, setEmail] = useState('')
  const send = useMutation({ mutationFn: () => unwrap(api.POST('/auth/password-reset', { body: { email } })) })
  return (
    <Card title="Mot de passe oublié" subtitle="Nous vous envoyons un lien pour en choisir un nouveau." onSubmit={() => send.mutate()}>
      {send.isSuccess ? <Alert color="green">Si un compte existe pour {email}, un email vient de lui être envoyé. Le lien est valable une heure.</Alert> : (
        <>
          <TextInput label="Email" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.currentTarget.value)} />
          {send.error && <Alert color="red">{send.error.message}</Alert>}
          <Button type="submit" loading={send.isPending}>Envoyer le lien</Button>
        </>
      )}
      <Text size="sm" ta="center"><Anchor component={Link} to="/">Retour à la connexion</Anchor></Text>
    </Card>
  )
}

export function Reset() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const reset = useMutation({
    mutationFn: () => unwrap(api.POST('/auth/password-reset/confirm', { body: { token: params.get('token') ?? '', password } })),
    onSuccess: () => navigate('/?reset=1', { replace: true })
  })
  return (
    <Card title="Nouveau mot de passe" onSubmit={() => reset.mutate()}>
      <PasswordInput label="Mot de passe" description="10 caractères au moins" required autoFocus autoComplete="new-password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} />
      {reset.error && <Alert color="red">{reset.error.message}</Alert>}
      <Button type="submit" loading={reset.isPending}>Enregistrer</Button>
    </Card>
  )
}

export function Invitation() {
  const [params] = useSearchParams()
  const token = params.get('token') ?? ''
  const enter = useEnter()
  const [form, setForm] = useState({ name: '', password: '' })
  const invitation = useQuery({ queryKey: ['invitation', token], retry: false,
    queryFn: () => unwrap(api.GET('/auth/invitations/{token}', { params: { path: { token } } })) })
  const accept = useMutation({
    mutationFn: () => unwrap(api.POST('/auth/invitations/{token}/accept', { params: { path: { token } },
      body: invitation.data?.accountExists ? { password: form.password } : form })),
    onSuccess: enter
  })
  if (invitation.isPending) return <Center h="100vh"><Loader /></Center>
  if (invitation.error) return <Card title="Invitation"><Alert color="red">{invitation.error.message}</Alert><Anchor component={Link} to="/">Se connecter</Anchor></Card>
  const i = invitation.data
  return (
    <Card title={`Rejoindre ${i.tenant}`} subtitle={<>Invitation pour <b>{i.email}</b>, rôle {ROLE_LABELS[i.role].toLowerCase()}.</>} onSubmit={() => accept.mutate()}>
      {!i.accountExists && <TextInput label="Votre nom" required autoFocus autoComplete="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.currentTarget.value })} />}
      <PasswordInput label={i.accountExists ? 'Mot de passe de votre compte' : 'Choisissez un mot de passe'} description={i.accountExists ? undefined : '10 caractères au moins'}
        required autoComplete={i.accountExists ? 'current-password' : 'new-password'} value={form.password} onChange={(e) => setForm({ ...form, password: e.currentTarget.value })} />
      {accept.error && <Alert color="red">{accept.error.message}</Alert>}
      <Button type="submit" loading={accept.isPending}>Rejoindre l'espace</Button>
    </Card>
  )
}
