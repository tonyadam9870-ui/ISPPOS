CREATE OR REPLACE FUNCTION print_bridge.manage(p_username text, p_password text, p_project uuid, p_action text, p_body jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$
;