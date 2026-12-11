-- =============================================================================
-- Durcissement multi-tenant — audit octobre 2026 (tests d'isolation A/B réels,
-- scripts/test-tenant-isolation.mjs). Reprise sur main de la migration
-- 20261011180000 restée non commitée sur la branche iphone-xcode.
--
-- Points corrigés :
--   1. promote_to_super_admin exécutable en ANONYME (escalade totale).
--   2. seed_default_packages / platform_pilot_org_count exécutables en anonyme.
--   3. organizations.status modifiable par le gérant (essai perpétuel possible).
--   4. conversations_insert absente/divergente en prod (création cassée).
--   5. aac_trip_points sans unicité (trip_id, sequence_no) → doublons GPS.
--
-- Volontairement NON repris de la version d'octobre :
--   - le quota max_students en RLS : main compte désormais les élèves par année
--     d'abonnement dans les edge functions (ceca251), et la policy
--     students_write_admin utilise app.can_act_as_secretary() (20261028130000).
--   - le journal admin_access_log : remplacé par audit_logs et la page Activité.
--
-- À appliquer AVANT de déployer le front qui fait l'upsert
-- onConflict 'trip_id,sequence_no' (src/services/aac.js).
-- =============================================================================

-- ─── 1. promote_to_super_admin : réservé au service_role / super admin ───────
-- Corps identique à 20260704120000_super_admin_account_architecture.sql, avec
-- une garde en tête. Le revoke couvre l'anonyme (PostgreSQL donne EXECUTE à
-- PUBLIC par défaut).
create or replace function public.promote_to_super_admin(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
begin
  -- service_role (auth.uid() NULL : scripts, edge functions) : autorisé.
  -- super admin actif : autorisé. Tout le reste : refusé.
  if auth.uid() is not null and not app.is_super_admin() then
    raise exception 'Accès réservé au Super Admin.';
  end if;

  if not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'Utilisateur Auth introuvable : %', p_user_id;
  end if;

  delete from public.teachers where profile_id = p_user_id;
  delete from public.secretaries where profile_id = p_user_id;
  delete from public.students where profile_id = p_user_id;

  insert into public.profiles (id, organization_id, role, full_name, email, is_active)
  select
    u.id,
    null,
    'super_admin'::public.app_role,
    coalesce(u.raw_user_meta_data->>'full_name', split_part(u.email, '@', 1), 'Super Admin'),
    u.email,
    true
  from auth.users u
  where u.id = p_user_id
  on conflict (id) do update set
    organization_id = null,
    role = 'super_admin'::public.app_role,
    email = excluded.email,
    is_active = true;

  insert into public.super_admins (profile_id, is_active)
  values (p_user_id, true)
  on conflict (profile_id) do update set is_active = true;

  update auth.users
  set
    raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'super_admin'),
    raw_user_meta_data = (
      coalesce(raw_user_meta_data, '{}'::jsonb)
      - 'organization_id'
      - 'must_change_password'
    ) || jsonb_build_object('role', 'super_admin')
  where id = p_user_id;
end;
$$;

comment on function public.promote_to_super_admin(uuid) is
  'Promouvoir un utilisateur en Super Admin : organization_id NULL, sans lien auto-école. Réservé service_role / super admin.';

revoke all on function public.promote_to_super_admin(uuid) from public;
grant execute on function public.promote_to_super_admin(uuid) to service_role;

-- ─── 2. Fonctions exposées par le grant PUBLIC implicite ─────────────────────
-- get_beta_pilot_status (security definer) continue d'appeler
-- platform_pilot_org_count avec les droits de son propriétaire.
revoke all on function public.seed_default_packages(uuid) from public;
revoke all on function public.platform_pilot_org_count() from public;
grant execute on function public.seed_default_packages(uuid) to service_role;
grant execute on function public.platform_pilot_org_count() to service_role;

-- ─── 3. organizations.status : réservé super admin / service_role ────────────
-- Preuve : un gérant a passé son organisation trial → suspended sans erreur.
-- En inversant le statut pendant l'essai, app.can_write_org() reste vrai :
-- le verrou lecture seule de fin d'essai était neutralisable.
create or replace function app.organizations_guard_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null
     and not app.is_super_admin()
     and new.status is distinct from old.status then
    raise exception 'Changement de statut de l''organisation réservé à la plateforme.';
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_guard_status on public.organizations;
create trigger organizations_guard_status
  before update on public.organizations
  for each row execute function app.organizations_guard_status();

-- ─── 4. conversations_insert : restauration de la policy conçue ──────────────
-- Preuve : en production, un gérant ne pouvait plus créer de conversation
-- (42501) alors que la policy de 20260530120003 l'autorise : drift non
-- versionné. Règle documentée : même organisation + créateur = appelant.
drop policy if exists conversations_insert on public.conversations;
create policy conversations_insert on public.conversations
  for insert
  with check (organization_id = app.current_org_id() and created_by = auth.uid());

-- ─── 5. aac_trip_points : unicité (trip_id, sequence_no) ─────────────────────
-- Un timeout client après un INSERT commité provoquait des doublons au renvoi
-- du batch. Déduplication (conserve la première ligne) puis index unique :
-- l'upsert client (ignoreDuplicates) devient idempotent.
delete from public.aac_trip_points a
using public.aac_trip_points b
where a.trip_id = b.trip_id
  and a.sequence_no = b.sequence_no
  and a.id > b.id;

drop index if exists public.idx_aac_trip_points_trip;
create unique index if not exists idx_aac_trip_points_trip_seq_unique
  on public.aac_trip_points (trip_id, sequence_no);
