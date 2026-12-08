-- ───────────────────────── Several verse translations per language ─────────────────────────
-- Before: one translation per country (country_profiles.translation_source_id), chosen implicitly.
-- After : every source has a stable key (e.g. 'tanzil:sv.bernstrom'); a project may name its source
--         explicitly (document.translationSourceKey). Projects without a key keep the country default,
--         so existing projects are unchanged. Translation text rows are not modified by this migration.

alter table public.content_sources
  add column source_key        text,
  add column title             text,
  add column translator        text,
  add column edition           text,
  add column publisher         text,
  add column source_url        text,
  add column dataset_version   text,
  add column validation_status text not null default 'validated'
    check (validation_status in ('unvalidated', 'auto_validated', 'validated')),
  -- public: every signed-in user; restricted: only accounts listed in content_source_testers
  -- (rights not confirmed / local testing); disabled: nobody (kept for history).
  add column availability      text not null default 'public'
    check (availability in ('public', 'restricted', 'disabled'));

update public.content_sources set source_key = provider || ':' || coalesce(provider_resource_id, kind);
alter table public.content_sources
  alter column source_key set not null,
  add constraint content_sources_source_key_key unique (source_key),
  add constraint content_sources_source_key_format check (source_key ~ '^[a-z0-9_.:-]+$');

update public.content_sources
   set translator = 'Knut Bernström', title = 'Koranens budskap', source_url = 'https://tanzil.net/trans/sv.bernstrom'
 where provider = 'tanzil' and provider_resource_id = 'sv.bernstrom';
update public.content_sources
   set translator = 'Muhammad Hamidullah', source_url = 'https://tanzil.net/trans/fr.hamidullah'
 where provider = 'tanzil' and provider_resource_id = 'fr.hamidullah';
update public.content_sources
   set translator = 'Muhammad Taqi-ud-Din al-Hilali & Muhammad Muhsin Khan', source_url = 'https://tanzil.net/trans/en.hilali'
 where provider = 'tanzil' and provider_resource_id = 'en.hilali';

-- importers that do not pass a key (e.g. the Tanzil importer) get the same derived key
create function public.default_content_source_key() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.source_key is null then
    new.source_key := new.provider || ':' || coalesce(new.provider_resource_id, new.kind);
  end if;
  return new;
end $$;
create trigger content_sources_default_key
  before insert on public.content_sources
  for each row execute function public.default_content_source_key();

comment on column public.content_sources.source_key is 'Stable identifier stored in project documents (never reuse or rename).';
comment on column public.content_sources.availability is 'public | restricted (allow-listed testers only) | disabled.';

-- ───────────────────────── restricted-source allow-list ─────────────────────────
create table public.content_source_testers (
  source_id   integer not null references public.content_sources (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  granted_at  timestamptz not null default now(),
  note        text,
  primary key (source_id, user_id)
);
alter table public.content_source_testers enable row level security;
revoke all on public.content_source_testers from anon, authenticated;

-- true when the current user may read the TEXT of a source
create function public.can_read_content_source(p_source_id integer) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.content_sources s
     where s.id = p_source_id
       and (s.availability = 'public'
            or (s.availability = 'restricted'
                and exists (select 1 from public.content_source_testers t
                             where t.source_id = s.id and t.user_id = (select auth.uid()))))
  )
$$;
revoke execute on function public.can_read_content_source(integer) from public, anon;
grant execute on function public.can_read_content_source(integer) to authenticated;

drop policy "verse translations readable by signed-in users" on public.verse_translations;
create policy "verse translations readable when the source is available" on public.verse_translations
  for select to authenticated using (public.can_read_content_source(source_id));

-- verse_translations may only reference verse-translation sources
create function public.enforce_verse_translation_source() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from public.content_sources s where s.id = new.source_id and s.kind = 'verse_translation') then
    raise exception 'verse_translations.source_id % is not a verse-translation source', new.source_id;
  end if;
  return new;
end $$;
create trigger verse_translations_source_kind
  before insert or update on public.verse_translations
  for each row execute function public.enforce_verse_translation_source();

-- ───────────────────────── options shown to users ─────────────────────────
create view public.verse_translation_options with (security_invoker = true) as
  select s.id, s.source_key, s.language_code, s.name, s.translator, s.title, s.edition, s.publisher,
         s.attribution_text, s.license_status, s.validation_status, s.availability,
         public.can_read_content_source(s.id) as usable
    from public.content_sources s
   where s.kind = 'verse_translation' and s.availability <> 'disabled';
revoke all on public.verse_translation_options from anon;
revoke insert, update, delete on public.verse_translation_options from authenticated;
grant select on public.verse_translation_options to authenticated;
