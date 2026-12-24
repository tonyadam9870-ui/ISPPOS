create schema print_bridge;
revoke all on schema print_bridge from public,anon,authenticated;
grant usage on schema print_bridge to anon,authenticated;
create table print_bridge.trust(fingerprint text primary key);
create table print_bridge.invites(
 digest text primary key, project_id uuid not null references public.project(id),
 issuer uuid not null, expires timestamptz not null, used_at timestamptz);
create table print_bridge.links(
 id uuid primary key default gen_random_uuid(), project_id uuid not null references public.project(id),
 owner_id uuid not null, router text not null, network text not null,
 issuer uuid not null, created_at timestamptz not null default now(), revoked timestamptz);
create unique index one_live_project on print_bridge.links(owner_id,router) where revoked is null;
create table print_bridge.inbox(
 id uuid primary key default gen_random_uuid(), link_id uuid not null references print_bridge.links(id),
 owner_id uuid not null, router text not null, source_id uuid not null,
 label text not null, tier text, cards int not null check(cards between 1 and 5000),
 issued timestamptz, printed timestamptz not null, received timestamptz not null default now(),
 state text not null default 'pending' check(state in ('pending','approved','ignored')),
 decided_by uuid,decided_at timestamptz, inventory_id uuid unique, sheets int,
 unique(owner_id,router,source_id));
create index print_inbox_by_link on print_bridge.inbox(link_id,state,received);
create index print_project_links on print_bridge.links(project_id);
alter table print_bridge.trust enable row level security;
alter table print_bridge.invites enable row level security;
alter table print_bridge.links enable row level security;
alter table print_bridge.inbox enable row level security;
revoke all on all tables in schema print_bridge from public,anon,authenticated;

create function print_bridge.receive(p_key text, p_owner uuid, p_router text, p_action text,p_body jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare l print_bridge.links; inv print_bridge.invites; i print_bridge.inbox; title text; b jsonb:=p_body->'batch';
begin
 if not exists(select 1 from print_bridge.trust where fingerprint=encode(sha256(convert_to(p_key,'UTF8')),'hex'))
 or p_owner is null or p_router is null or p_router !~ '^[0-9a-f]{64}$' then raise exception 'denied'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_owner::text||p_router,0));
 select * into l from print_bridge.links where owner_id=p_owner and router=p_router and revoked is null for update;
 if p_action='pair' then
  if l.id is not null then return '{"error":"already_linked"}'; end if;
  update print_bridge.invites set used_at=now() where digest=encode(sha256(convert_to(p_body->>'code','UTF8')),'hex')
    and used_at is null and expires>clock_timestamp() returning * into inv;
  if inv.digest is null or not exists(select from public.user_project_access a join public.users u on u.id=a.user_id
    where a.user_id=inv.issuer and a.project_id=inv.project_id and a.active and a.role in ('admin','manager') and coalesce(u.is_active,true))
    then return '{"error":"invalid_code"}'; end if;
  insert into print_bridge.links(project_id,owner_id,router,network,issuer)
    values(inv.project_id,p_owner,p_router,left(coalesce(p_body->>'network','PrintCards'),80),inv.issuer) returning * into l;
 end if;
 if l.id is null then return '{"linked":false}'; end if;
 select name into title from public.project where id=l.project_id and active;
 if title is null then return '{"error":"inactive"}'; end if;
 if p_action='submit' then
  if (p_body->>'link') is distinct from l.id::text then return '{"error":"link_changed"}'; end if;
  if b is null or b->>'id' is null then return '{"error":"not_synced"}'; end if;
  insert into print_bridge.inbox(link_id,owner_id,router,source_id,label,tier,cards,issued,printed)
   values(l.id,p_owner,p_router,(b->>'id')::uuid,left(coalesce(b->>'name','PrintCards'),120),left(b->>'tier',80),
   (b->>'cards')::integer,(b->>'issued')::timestamptz,(p_body->>'printed')::timestamptz)
   on conflict(owner_id,router,source_id) do nothing;
  select * into i from print_bridge.inbox where owner_id=p_owner and router=p_router and source_id=(b->>'id')::uuid;
  if not exists(select from print_bridge.links where id=i.link_id and project_id=l.project_id) then return '{"error":"other_project"}'; end if;
  return jsonb_build_object('state',i.state,'id',i.id,'linked',true);
 end if;
 return jsonb_build_object('linked',true,'link',l.id,'project',title);
end $$;

create function print_bridge.manage(p_username text,p_password text,p_project uuid,p_action text,p_body jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid; r text; code text; i print_bridge.inbox; stock public.batches; cat public.card_categories;
 num text; amount int; active_links jsonb; items jsonb;
begin
 select a.user_id,a.role into actor,r from private.authenticate_user_projects_internal(p_username,p_password) a
 where a.project_id=p_project and a.project_active and a.role in ('admin','manager');
 if actor is null or (r<>'admin' and not coalesce((select ap.can_add and ap.can_view from public.app_permissions ap
 where ap.project_id=p_project and ap.screen_name='Inventory' and
 ((ap.entity_type='USER' and ap.entity_id=actor::text) or (ap.entity_type='ROLE' and ap.entity_id=r))
 order by (ap.entity_type='USER') desc,ap.updated_at desc limit 1),false)) then raise exception 'print_access_denied'; end if;
 if p_action='invite' then
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_project::text,1));
  delete from print_bridge.invites where expires<now() or (issuer=actor and project_id=p_project and used_at is null);
  code:=upper(encode(extensions.gen_random_bytes(10),'hex'));
  insert into print_bridge.invites values(encode(sha256(convert_to(code,'UTF8')),'hex'),p_project,actor,now()+interval '10 minutes',null);
  return jsonb_build_object('code',code,'expires',now()+interval '10 minutes');
 elsif p_action='revoke' then
  update print_bridge.links set revoked=now() where id=(p_body->>'id')::uuid and project_id=p_project and revoked is null;
  return '{"ok":true}';
 elsif p_action in ('approve','ignore','restore') then
  select x.* into i from print_bridge.inbox x join print_bridge.links l on l.id=x.link_id
    where x.id=(p_body->>'id')::uuid and l.project_id=p_project for update of x;
  if i.id is null then raise exception 'invalid_item'; end if;
  if p_action='restore' then
   if i.state='ignored' and i.inventory_id is null then
    update print_bridge.inbox set state='pending',decided_at=null,decided_by=null where id=i.id;
    return '{"state":"pending"}';
   end if;
   return jsonb_build_object('state',i.state);
  end if;
  if i.state='approved' then
   select * into stock from public.batches where id=i.inventory_id and project_id=p_project;
   return jsonb_build_object('state','approved','batch',to_jsonb(stock));
  end if;
  if i.state<>'pending' then return jsonb_build_object('state',i.state); end if;
  if p_action='ignore' then
   update print_bridge.inbox set state='ignored',decided_at=now(),decided_by=actor where id=i.id;
   return '{"state":"ignored"}';
  end if;
  select * into cat from public.card_categories where id=(p_body->>'category')::uuid and project_id=p_project
   and coalesce(active,true) and coalesce(is_active,true) for share;
  if cat.id is null then raise exception 'invalid_category'; end if;
  amount:=(p_body->>'sheets')::integer;
  if amount is null or amount<1 or amount>i.cards then raise exception 'invalid_quantity'; end if;
  num:='PC-'||upper(replace(i.id::text,'-',''));
  insert into public.batches(id,project_id,batch_number,serial_number,category_id,total_cards,available_cards,received_date,status,active)
    values(gen_random_uuid(),p_project,num,num,cat.id,amount,amount,(i.printed at time zone 'Asia/Aden')::date,'active',true) returning * into stock;
  update print_bridge.inbox set state='approved',decided_at=now(),decided_by=actor,inventory_id=stock.id,sheets=amount where id=i.id;
  return jsonb_build_object('state','approved','batch',to_jsonb(stock));
 elsif p_action='list' then
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',network,'created',created_at) order by created_at desc),'[]') into active_links
   from print_bridge.links where project_id=p_project and revoked is null;
  select coalesce(jsonb_agg(to_jsonb(t) order by t.received desc),'[]') into items from
   (select x.id,x.label,x.cards,x.tier,x.issued,x.printed,x.received,x.state,x.sheets,l.network,b.batch_number
    from print_bridge.inbox x join print_bridge.links l on l.id=x.link_id left join public.batches b on b.id=x.inventory_id
    where l.project_id=p_project and x.state=case when p_body->>'state' in ('approved','ignored') then p_body->>'state' else 'pending' end
    order by x.received desc,x.id limit 50 offset greatest(0,coalesce((p_body->>'offset')::int,0))) t;
  return jsonb_build_object('links',active_links,'items',items);
 end if;
 raise exception 'invalid_action';
end $$;
create function public.print_sales_admin(p_username text,p_password text,p_project uuid,p_action text,p_body jsonb)
 returns jsonb language sql security invoker set search_path='' as $$select print_bridge.manage($1,$2,$3,$4,$5)$$;
create function public.print_sales_receive(p_key text,p_owner uuid,p_router text,p_action text,p_body jsonb)
 returns jsonb language sql security invoker set search_path='' as $$select print_bridge.receive($1,$2,$3,$4,$5)$$;
revoke all on all functions in schema print_bridge from public;
grant execute on all functions in schema print_bridge to anon,authenticated;
revoke all on function public.print_sales_admin(text,text,uuid,text,jsonb),public.print_sales_receive(text,uuid,text,text,jsonb) from public;
grant execute on function public.print_sales_admin(text,text,uuid,text,jsonb),public.print_sales_receive(text,uuid,text,text,jsonb) to anon,authenticated;
-- Provision the SHA-256 fingerprint of the Tony credential in print_bridge.trust separately.
