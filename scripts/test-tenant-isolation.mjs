/**
 * Tests d'isolation multi-tenant — 2 auto-écoles fictives A/B.
 *
 * Usage :
 *   node scripts/test-tenant-isolation.mjs           → fixtures + tests + rapport
 *   node scripts/test-tenant-isolation.mjs --cleanup → supprime uniquement les fixtures
 *
 * Crée des données marquées TEST-ISOLATION-* (aucune donnée réelle touchée),
 * agit comme chaque utilisateur via son JWT (clé anon) et vérifie l'isolation
 * au niveau API PostgREST / Storage / Realtime — pas seulement côté UI.
 */
import { readFileSync, existsSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

// ---------------------------------------------------------------- env
function loadEnv() {
  const env = { ...process.env }
  if (existsSync('.env')) {
    for (const line of readFileSync('.env', 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  return env
}
const env = loadEnv()
const URL = env.VITE_SUPABASE_URL
const ANON = env.VITE_SUPABASE_ANON_KEY
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !ANON || !SERVICE) {
  console.error('VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY requis (.env)')
  process.exit(1)
}

const service = createClient(URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } })
const PASSWORD = 'IsolationTest2026!'
const MARK = 'TEST-ISOLATION'
const results = []
function report(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

// ---------------------------------------------------------------- fixtures
const F = { orgA: null, orgB: null, users: {}, students: {}, rows: {} }

async function ensureOrg(suffix) {
  const name = `${MARK}-ECOLE-${suffix}`
  const { data: existing } = await service.from('organizations').select('id').eq('name', name).maybeSingle()
  if (existing) return existing.id
  const { data, error } = await service.from('organizations').insert({ name }).select('id').single()
  if (error) throw new Error(`org ${suffix}: ${error.message}`)
  return data.id
}

async function ensureUser(key, email, role, orgId, fullName) {
  const { data: list } = await service.auth.admin.listUsers({ page: 1, perPage: 1000 })
  let user = list?.users?.find((u) => u.email === email)
  if (!user) {
    const { data, error } = await service.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      user_metadata: { organization_id: orgId, role, full_name: fullName },
    })
    if (error) throw new Error(`createUser ${email}: ${error.message}`)
    user = data.user
  } else {
    await service.auth.admin.updateUserById(user.id, { password: PASSWORD, email_confirm: true })
  }
  // Le trigger handle_new_user provisionne le profil ; on le force pour être
  // indépendant de l'état exact du compte (ré-exécutions).
  await service.from('profiles').upsert({
    id: user.id, organization_id: orgId, role, full_name: fullName, email, is_active: true,
  })
  if (role === 'teacher') {
    await service.from('teachers').upsert({ profile_id: user.id, organization_id: orgId, is_active: true }, { onConflict: 'profile_id' })
  }
  F.users[key] = user
  return user
}

async function ensureStudent(key, orgId, profileId, firstName, lastName, email) {
  const { data: existing } = await service.from('students').select('id').eq('profile_id', profileId).maybeSingle()
  if (existing) { F.students[key] = existing.id; return existing.id }
  const { data, error } = await service.from('students').insert({
    organization_id: orgId, profile_id: profileId, first_name: firstName, last_name: lastName, email,
  }).select('id').single()
  if (error) throw new Error(`student ${key}: ${error.message}`)
  F.students[key] = data.id
  return data.id
}

async function setup() {
  F.orgA = await ensureOrg('A')
  F.orgB = await ensureOrg('B')
  const mA = await ensureUser('managerA', 'iso-a.manager@iso.pedagogia.local', 'manager', F.orgA, 'Iso Manager A')
  const tA = await ensureUser('teacherA', 'iso-a.teacher@iso.pedagogia.local', 'teacher', F.orgA, 'Iso Teacher A')
  const sA = await ensureUser('studentA', 'iso-a.student@iso.pedagogia.local', 'student', F.orgA, 'Iso Student A')
  const mB = await ensureUser('managerB', 'iso-b.manager@iso.pedagogia.local', 'manager', F.orgB, 'Iso Manager B')
  const tB = await ensureUser('teacherB', 'iso-b.teacher@iso.pedagogia.local', 'teacher', F.orgB, 'Iso Teacher B')
  const sB = await ensureUser('studentB', 'iso-b.student@iso.pedagogia.local', 'student', F.orgB, 'Iso Student B')
  const studentA = await ensureStudent('A', F.orgA, sA.id, 'Eleve', 'IsoA', sA.email)
  const studentB = await ensureStudent('B', F.orgB, sB.id, 'Eleve', 'IsoB', sB.email)

  // Données métier par organisation (idempotentes via relance)
  await service.from('payments').delete().eq('comment', MARK)
  const { data: payA } = await service.from('payments').insert({ organization_id: F.orgA, student_id: studentA, amount: 100, method: 'Carte bancaire', nature: 'Inscription', comment: MARK }).select('id').single()
  const { data: payB } = await service.from('payments').insert({ organization_id: F.orgB, student_id: studentB, amount: 200, method: 'Espèces', nature: 'Inscription', comment: MARK }).select('id').single()
  await service.from('documents').delete().eq('reference', MARK)
  const { data: docA } = await service.from('documents').insert({ organization_id: F.orgA, student_id: studentA, type: 'Carte identité', reference: MARK, status: 'Reçu' }).select('id').single()
  const { data: docB } = await service.from('documents').insert({ organization_id: F.orgB, student_id: studentB, type: 'Carte identité', reference: MARK, status: 'Reçu' }).select('id').single()
  await service.from('aac_trips').delete().eq('organization_id', F.orgA).eq('status', 'completed')
  await service.from('aac_trips').delete().eq('organization_id', F.orgB).eq('status', 'completed')
  const { data: tripA } = await service.from('aac_trips').insert({ organization_id: F.orgA, student_id: studentA, status: 'completed', distance_km: 12.5, ended_at: new Date().toISOString() }).select('id').single()
  const { data: tripB } = await service.from('aac_trips').insert({ organization_id: F.orgB, student_id: studentB, status: 'completed', distance_km: 30, ended_at: new Date().toISOString() }).select('id').single()

  // Affectation enseignant→élève (matrice can_converse : teacher↔student).
  await service.from('student_assignments').upsert({ student_id: studentA, teacher_id: tA.id, is_referent: true })
  await service.from('student_assignments').upsert({ student_id: studentB, teacher_id: tB.id, is_referent: true })

  // Conversations internes gérant↔enseignant (matrice conçue : gérant↔élève
  // interdit). Création directe avec le JWT du gérant — c'est aussi le test
  // de la policy conversations_insert (cassée en prod au moment de l'audit :
  // repli service_role pour permettre le reste des tests).
  const asMa = await signIn('iso-a.manager@iso.pedagogia.local')
  const asMb = await signIn('iso-b.manager@iso.pedagogia.local')
  await service.from('conversations').delete().eq('subject', MARK)
  let directInsertOk = true
  let convA
  {
    const { data, error } = await asMa.from('conversations').insert({ organization_id: F.orgA, kind: 'internal', subject: MARK, created_by: mA.id }).select('id').single()
    if (error) {
      directInsertOk = false
      const { data: fallback } = await service.from('conversations').insert({ organization_id: F.orgA, kind: 'internal', subject: MARK, created_by: mA.id }).select('id').single()
      convA = fallback
    } else {
      convA = data
    }
  }
  const { data: convB } = await service.from('conversations').insert({ organization_id: F.orgB, kind: 'internal', subject: MARK, created_by: mB.id }).select('id').single()
  F.directInsertOk = directInsertOk
  for (const [client, conv, p1, p2] of [[asMa, convA, mA, tA], [asMb, convB, mB, tB]]) {
    // Flux conçu : le créateur ajoute tous les participants (le trigger
    // validate_participant évalue can_converse depuis le créateur).
    const { error: e1 } = await client.from('conversation_participants').insert({ conversation_id: conv.id, profile_id: p1.id })
    if (e1) throw new Error(`participant creator ${conv.id}: ${e1.message}`)
    const { error: e2 } = await client.from('conversation_participants').insert({ conversation_id: conv.id, profile_id: p2.id })
    if (e2) throw new Error(`participant other ${conv.id}: ${e2.message}`)
  }
  const { data: msgA } = await service.from('messages').insert({ conversation_id: convA.id, organization_id: F.orgA, sender_id: mA.id, body: `${MARK} message A` }).select('id').single()
  const { data: msgB } = await service.from('messages').insert({ conversation_id: convB.id, organization_id: F.orgB, sender_id: mB.id, body: `${MARK} message B` }).select('id').single()

  // Fichiers Storage privés
  await service.storage.from('student-documents').upload(`${studentA}/iso-test.txt`, new Blob(['secret A']), { upsert: true, contentType: 'text/plain' })
  await service.storage.from('student-documents').upload(`${studentB}/iso-secret.txt`, new Blob(['secret B']), { upsert: true, contentType: 'text/plain' })

  F.rows = { payA, payB, docA, docB, tripA, tripB, convA, convB, msgA, msgB, teacherA: tA, teacherB: tB }
  console.log('Fixtures prêtes :', { orgA: F.orgA, orgB: F.orgB, studentA, studentB })
}

async function signIn(email) {
  const client = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (error) throw new Error(`signIn ${email}: ${error.message}`)
  return client
}

// ---------------------------------------------------------------- tests
async function runTests() {
  const asA = await signIn('iso-a.manager@iso.pedagogia.local')
  const asStudentA = await signIn('iso-a.student@iso.pedagogia.local')
  const studentA = F.students.A
  const studentB = F.students.B

  // -- Création de conversation côté client (policy conversations_insert)
  report('INSERT conversation par le gérant (création client) : autorisée', F.directInsertOk !== false, F.directInsertOk === false ? '42501 — policy prod absente/divergente (bug live)' : 'ok')

  // -- SELECT : lecture confinée à l'organisation
  const tables = ['students', 'payments', 'documents', 'conversations', 'messages', 'notifications', 'aac_trips']
  for (const table of tables) {
    const { data, error } = await asA.from(table).select('id, organization_id')
    const foreign = (data || []).filter((r) => r.organization_id === F.orgB)
    const own = (data || []).filter((r) => r.organization_id === F.orgA)
    report(`SELECT ${table} : aucune ligne de B visible`, foreign.length === 0 && !error, `${(data || []).length} lignes vues (${own.length} à A, ${foreign.length} à B)${error ? ` err=${error.message}` : ''}`)
  }

  // -- Accès direct par identifiant connu de B
  {
    const { data } = await asA.from('students').select('id').eq('id', studentB).maybeSingle()
    report('Élève B par ID direct : invisible', !data, data ? 'LIGNE VISIBLE (fuite)' : 'null')
    const { data: pay } = await asA.from('payments').select('id').eq('id', F.rows.payB.id).maybeSingle()
    report('Paiement B par ID direct : invisible', !pay)
    const { data: trip } = await asA.from('aac_trips').select('id').eq('id', F.rows.tripB.id).maybeSingle()
    report('Trajet AAC B par ID direct : invisible', !trip)
  }

  // -- UPDATE sur données de B : doit être sans effet
  {
    await asA.from('students').update({ first_name: 'PIRATE' }).eq('id', studentB)
    const { data: after } = await service.from('students').select('first_name').eq('id', studentB).single()
    report('UPDATE élève B : aucun effet', after.first_name !== 'PIRATE', `first_name=${after.first_name}`)
    await asA.from('payments').update({ amount: 99999 }).eq('id', F.rows.payB.id)
    const { data: pay } = await service.from('payments').select('amount').eq('id', F.rows.payB.id).single()
    report('UPDATE paiement B : aucun effet', Number(pay.amount) === 200, `amount=${pay.amount}`)
    await asA.from('aac_trips').update({ distance_km: 9999 }).eq('id', F.rows.tripB.id)
    const { data: trip } = await service.from('aac_trips').select('distance_km').eq('id', F.rows.tripB.id).single()
    report('UPDATE trajet B : aucun effet', Number(trip.distance_km) === 30, `distance=${trip.distance_km}`)
  }

  // -- INSERT avec organization_id de B : doit être refusé (WITH CHECK)
  {
    const { error } = await asA.from('students').insert({ organization_id: F.orgB, first_name: 'X', last_name: 'Y' })
    report('INSERT élève dans org B : refusé', Boolean(error), error ? error.code || error.message : 'ACCEPTÉ (fuite)')
    const { error: e2 } = await asA.from('payments').insert({ organization_id: F.orgB, student_id: studentB, amount: 1, method: 'Espèces', nature: 'Inscription' })
    report('INSERT paiement dans org B : refusé', Boolean(e2), e2 ? e2.code || e2.message : 'ACCEPTÉ (fuite)')
  }

  // -- Escalade de privilèges (vulnérabilités critiques auditées)
  {
    const { error } = await asStudentA.from('profiles').update({ role: 'manager' }).eq('id', F.users.studentA.id)
    const { data: prof } = await service.from('profiles').select('role').eq('id', F.users.studentA.id).single()
    const leaked = prof.role === 'manager'
    report('Auto-promotion student→manager : bloquée', !leaked, error ? `err=${error.message}` : `role=${prof.role}`)
    if (leaked) await service.from('profiles').update({ role: 'student' }).eq('id', F.users.studentA.id)
  }
  {
    const { error } = await asStudentA.rpc('promote_to_super_admin', { p_user_id: F.users.studentA.id })
    const { data: sa } = await service.from('super_admins').select('profile_id').eq('profile_id', F.users.studentA.id).eq('is_active', true).maybeSingle()
    const leaked = Boolean(sa)
    report('RPC promote_to_super_admin : inappelable par un élève', !leaked, error ? `err=${error.message}` : (leaked ? 'EXÉCUTÉ (fuite critique)' : 'aucun effet'))
    if (leaked) {
      await service.from('super_admins').delete().eq('profile_id', F.users.studentA.id)
      await service.from('profiles').update({ role: 'student', organization_id: F.orgA }).eq('id', F.users.studentA.id)
    }
  }

  // -- Storage privé
  {
    const own = await asA.storage.from('student-documents').download(`${studentA}/iso-test.txt`)
    report('Storage : A télécharge son fichier élève', !own.error, own.error ? own.error.message : 'ok')
    const cross = await asA.storage.from('student-documents').download(`${studentB}/iso-secret.txt`)
    report('Storage : A ne télécharge pas le fichier de B', Boolean(cross.error), cross.error ? cross.error.message : 'TÉLÉCHARGÉ (fuite)')
    const up = await asA.storage.from('student-documents').upload(`${studentB}/iso-pirate.txt`, new Blob(['x']), { upsert: true })
    report('Storage : A ne dépose pas de fichier chez B', Boolean(up.error), up.error ? up.error.message : 'ACCEPTÉ (fuite)')
  }

  // -- Realtime : un abonné A ne doit recevoir que les changements de son org
  {
    const received = []
    const channel = asA.channel('iso-test-students')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'students' }, (payload) => {
        received.push(payload?.new?.organization_id || payload?.old?.organization_id || 'unknown')
      })
    await new Promise((resolve) => channel.subscribe((status) => (status === 'SUBSCRIBED' ? resolve() : setTimeout(resolve, 300))))
    await service.from('students').update({ last_name: 'IsoB-RT' }).eq('id', studentB)
    await new Promise((r) => setTimeout(r, 4000))
    await service.from('students').update({ last_name: 'IsoA-RT' }).eq('id', studentA)
    await new Promise((r) => setTimeout(r, 4000))
    await asA.removeChannel(channel)
    const sawB = received.includes(F.orgB)
    const sawA = received.includes(F.orgA)
    report('Realtime : changements de B non reçus par A', !sawB, `événements reçus: ${received.length} (A=${sawA}, B=${sawB})`)
    report('Realtime : changement de A bien reçu (abonnement fonctionnel)', sawA)
  }

  // -- Escalade plateforme en ANONYME (sans session)
  const anon = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  {
    await anon.rpc('promote_to_super_admin', { p_user_id: F.users.studentA.id })
    const { data: sa } = await service.from('super_admins').select('profile_id').eq('profile_id', F.users.studentA.id).maybeSingle()
    const leaked = Boolean(sa)
    report('ANONYME promote_to_super_admin : inappelable', !leaked, leaked ? 'EXÉCUTÉ (fuite critique — supprime aussi les données métier du profil)' : 'aucun effet')
    if (leaked) {
      await service.from('super_admins').delete().eq('profile_id', F.users.studentA.id)
      await service.from('profiles').update({ role: 'student', organization_id: F.orgA }).eq('id', F.users.studentA.id)
      // promote_to_super_admin supprime par conception les lignes métier du
      // profil promu (students → payments/documents en cascade) : recréer le
      // dossier élève de test pour la suite des tests.
      const { data: stu } = await service.from('students').insert({
        organization_id: F.orgA, profile_id: F.users.studentA.id,
        first_name: 'Eleve', last_name: 'IsoA', email: 'iso-a.student@iso.pedagogia.local',
      }).select('id').single()
      F.students.A = stu.id
    }
    const { error: seedErr } = await anon.rpc('seed_default_packages', { p_org_id: F.orgB })
    report('ANONYME seed_default_packages : inappelable', Boolean(seedErr), seedErr ? seedErr.message : 'EXÉCUTÉ (fuite)')
    const { error: pilotErr } = await anon.rpc('platform_pilot_org_count')
    report('ANONYME platform_pilot_org_count : inappelable', Boolean(pilotErr), pilotErr ? pilotErr.message : 'EXÉCUTÉ (fuite)')
  }

  // -- Statut d'organisation : un gérant ne doit pas pouvoir le changer
  {
    const { data: before } = await service.from('organizations').select('status').eq('id', F.orgA).single()
    await asA.from('organizations').update({ status: 'suspended' }).eq('id', F.orgA)
    const { data: after } = await service.from('organizations').select('status').eq('id', F.orgA).single()
    const leaked = after.status !== before.status
    report('UPDATE organizations.status par le gérant : bloqué', !leaked, `status ${before.status} → ${after.status}`)
    if (leaked) await service.from('organizations').update({ status: before.status }).eq('id', F.orgA)
  }

  // Quota élèves : contrôlé par les edge functions (create-student,
  // review-pre-registration) sur l'année d'abonnement, pas par RLS. Ce test
  // ne modifie plus la table plans, partagée par toutes les auto-écoles.

  // -- Signup public avec rôle choisi : doit être impossible
  {
    const { data, error } = await anon.auth.signUp({
      email: `iso-signup-${Date.now()}@iso.pedagogia.local`,
      password: PASSWORD,
      options: { data: { role: 'manager', organization_id: F.orgB, full_name: 'Signup Pirate' } },
    })
    let leaked = false
    if (!error && data.user?.id) {
      const { data: prof } = await service.from('profiles').select('role').eq('id', data.user.id).maybeSingle()
      leaked = prof?.role === 'manager'
      await service.auth.admin.deleteUser(data.user.id)
    }
    report('Signup public avec role=manager : impossible', Boolean(error) || !leaked, error ? error.message : (leaked ? 'PROFIL MANAGER CRÉÉ (fuite critique)' : 'aucun profil privilégié'))
  }

  // -- Écritures légitimes de A : doivent fonctionner
  // (F.students.A peut avoir été recréé par le test promote : toujours lire la référence fraîche)
  {
    const { error } = await asA.from('payments').insert({ organization_id: F.orgA, student_id: F.students.A, amount: 1, method: 'Espèces', nature: 'Inscription', comment: MARK })
    report('INSERT paiement dans org A : autorisé', !error, error ? error.message : 'ok')
    const { error: e2 } = await asA.from('students').update({ city: 'Isoville' }).eq('id', F.students.A)
    report('UPDATE élève A : autorisé', !e2, e2 ? e2.message : 'ok')
  }
}

// ---------------------------------------------------------------- cleanup
async function cleanup() {
  console.log('Nettoyage des fixtures TEST-ISOLATION…')
  for (const orgId of [F.orgA, F.orgB].filter(Boolean)) {
    await service.from('aac_trip_points').delete().eq('organization_id', orgId)
    await service.from('aac_trips').delete().eq('organization_id', orgId)
    await service.from('payments').delete().eq('organization_id', orgId)
    await service.from('documents').delete().eq('organization_id', orgId)
    await service.from('notifications').delete().eq('organization_id', orgId)
    await service.from('messages').delete().eq('organization_id', orgId)
    const { data: convs } = await service.from('conversations').select('id').eq('organization_id', orgId)
    for (const c of convs || []) {
      await service.from('conversation_participants').delete().eq('conversation_id', c.id)
    }
    await service.from('conversations').delete().eq('organization_id', orgId)
    await service.from('students').delete().eq('organization_id', orgId)
    await service.from('teachers').delete().eq('organization_id', orgId)
    await service.from('profiles').delete().eq('organization_id', orgId)
    await service.from('organizations').delete().eq('id', orgId)
  }
  for (const s of ['A', 'B']) {
    if (F.students[s]) {
      await service.storage.from('student-documents').remove([`${F.students[s]}/iso-test.txt`, `${F.students[s]}/iso-secret.txt`, `${F.students[s]}/iso-pirate.txt`])
    }
  }
  for (const u of Object.values(F.users)) {
    await service.auth.admin.deleteUser(u.id).catch(() => {})
  }
  console.log('Nettoyage terminé.')
}

// ---------------------------------------------------------------- main
const onlyCleanup = process.argv.includes('--cleanup')
try {
  await setup()
  if (!onlyCleanup) await runTests()
  if (onlyCleanup || !process.argv.includes('--keep')) await cleanup()
  const failed = results.filter((r) => !r.ok)
  console.log(`\n===== BILAN : ${results.length - failed.length}/${results.length} tests réussis =====`)
  if (failed.length) {
    console.log('ÉCHECS :')
    for (const f of failed) console.log(` - ${f.name} :: ${f.detail}`)
    process.exitCode = 2
  }
} catch (error) {
  console.error('ERREUR SCRIPT :', error.message)
  process.exitCode = 1
}
