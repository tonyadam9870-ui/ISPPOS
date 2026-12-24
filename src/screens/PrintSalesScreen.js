import React, { useState, useEffect, useRef } from 'react';
import { View, Text, ScrollView, TouchableOpacity, Alert, TextInput, ActivityIndicator, AppState } from 'react-native';
import { useAuth } from '../services/AuthContext';
import { useTheme } from '../theme';
import { Picker } from '../components/UI';
import { useIsFocused } from '@react-navigation/native';
import { getCachedSessionAccessForUser } from '../services/projectAccessService';
import { execSQL, notifyDataChanged } from '../services/dbCore';
import { printSalesRequest, hasSystemAdminActorCredentials } from '../services/systemAdminService';


const when = value => new Date(value).toLocaleString('ar-EG');
const ask = (title, detail, fn) => Alert.alert(title, detail, [{ text: 'إلغاء' }, { text: 'تأكيد', onPress: fn }]);

async function cacheStock(b) {
  // Never overwrite a newer distribution that may already have synced on this phone.
  await execSQL(`INSERT OR IGNORE INTO batches
    (id,project_id,batch_number,serial_number,category_id,total_cards,available_cards,received_date,status,active,synced,phase_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,1,NULL)`,
    [b.id,b.project_id,b.batch_number,b.serial_number,b.category_id,b.total_cards,b.available_cards,b.received_date,b.status,b.active?1:0]);
  notifyDataChanged('batches', { ...b, synced: 1, phase_id: null });
}

export default function PrintSalesScreen(props) {
  const { user, projectId, project, canAccess } = useAuth();
  if (!projectId || !['admin','manager'].includes(user?.role) || !canAccess('Inventory','can_add')) return null;
  return <ProjectInbox {...props} key={user.id+':'+projectId} projectId={projectId} user={user}
    name={project?.project_name || project?.name || user.project_name || projectId}/>;
}

function ProjectInbox({projectId,user,name,inventory=false,cats=[],search='',onVisible}) {
  const {colors:c} = useTheme();
  const focused=useIsFocused();
  const [data,setData]=useState({links:[],items:[]});
  const [offset,setOffset]=useState(0);
  const [invite,setInvite]=useState(null), [busy,setBusy]=useState(false);
  const [error,setError]=useState(''), [edit,setEdit]=useState(null);
  const [password,setPassword]=useState(''), [locked,setLocked]=useState(false);
  const [connected,setConnected]=useState(false);
  const auth=useRef(null), alive=useRef(true), reading=useRef(false), writing=useRef(false);
  const epoch=useRef(0), cursor=useRef(0), failures=useRef(0), last=useRef('');
  const state=inventory?'pending':'ignored';
  const visible=data.items.filter(x=>[x.label,x.network,x.tier,x.cards].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  useEffect(()=>{ onVisible?.(visible.length>0); },[visible.length,onVisible]);
  const card = { padding: 15, borderRadius: 16, gap: 10, backgroundColor: c.card, borderWidth: 1, borderColor: c.border };
  const title = { textAlign: 'right', color: c.primary, fontSize: 16, fontWeight: '800' };
  const note = { textAlign: 'right', color: c.t3, lineHeight: 21, fontSize: 13 };
  const input = { ...note, color: c.primary, borderRadius: 10, padding: 12, borderWidth: 1, borderColor: c.border };
  const row = { flexDirection: 'row-reverse', gap: 6 };
  const btn = (label, fn, filled=false, key=label) =>
    <TouchableOpacity accessibilityRole="button" key={key} disabled={busy} onPress={fn}
      style={{ paddingVertical: 11, paddingHorizontal: 9, borderRadius: 11, backgroundColor: filled ? c.primary : c.card,
        borderWidth: 1, borderColor: filled ? c.primary : c.border, opacity: busy ? .55 : 1 }}>
      <Text style={{ textAlign: 'center', color: filled ? '#fff' : c.primary, fontWeight: '700', fontSize: 13 }}>{label}</Text>
    </TouchableOpacity>;


  async function call(action,body) {
    if(!auth.current && !hasSystemAdminActorCredentials()){
      const access=await getCachedSessionAccessForUser(user.id);
      if(access?.profile?.id!==user.id || !access.profile.password_hash ||
        !access.projects.some(p=>p.project_id===projectId)) throw Error('print_access_denied');
      auth.current={p_actor_username:access.profile.username,p_actor_password:access.profile.password_hash};
    }
    if(!alive.current)throw Error('closed');
    return printSalesRequest(projectId,action,body,auth.current);
  }

  function failed(e){
    if(!alive.current)return;
    failures.current++;
    if(String(e.message).includes('print_access_denied')){
      auth.current=null; last.current=''; setLocked(true); setInvite(null);setData({links:[],items:[]});
      setError('تحقق من كلمة مرور حساب المبيعات وصلاحية المخزون.');
    }else setError(String(e.message).includes('invalid_category')?'الفئة غير متاحة لهذا المشروع.':'تعذّر الاتصال بالمبيعات. ستتم إعادة المحاولة تلقائيًا.');
  }

  async function refresh(start=cursor.current){
    if(reading.current||writing.current||!alive.current)return;
    reading.current=true;
    const id=epoch.current;
    try{
      let r=await call('list',{state,offset:start});
      if(!alive.current||epoch.current!==id)return;
      if(!r.items.length && start>0){
        start=0; r=await call('list',{state,offset:0});
        if(!alive.current||epoch.current!==id)return;
      }
      failures.current=0;cursor.current=start;setOffset(start);
      const snapshot=JSON.stringify(r);
      if(snapshot!==last.current){
        last.current=snapshot;setData(r);
        setEdit(old=>old&&r.items.some(x=>x.id===old.id)?old:null);
      }
      setLocked(false);setPassword('');setConnected(true);setError('');
    }catch(e){if(epoch.current===id)failed(e);}
    finally{if(epoch.current===id)reading.current=false;}
  }

  async function run(action,body={}){
    if(writing.current||!alive.current)return;
    epoch.current++;reading.current=false;writing.current=true;setBusy(true);setError('');
    try{
      const res=await call(action,body);
      if(!alive.current)return;
      if(action==='invite')setInvite(res);
      if(action==='revoke')setInvite(null);
      if(res.state){
        setEdit(null);
        setData(old=>({...old,items:old.items.filter(x=>x.id!==body.id)}));last.current='';
        if(res.state==='approved'&&res.batch){
          try{await cacheStock(res.batch);}
          catch{Alert.alert('تم الاعتماد على الخادم','ستصل الدفعة في مزامنة المخزون التالية.');}
        }else if(action==='approve') Alert.alert('تغيّرت حالة الدفعة','تم تحديث القائمة.');
      }
    }catch(e){failed(e);return;}
    finally{writing.current=false;if(alive.current)setBusy(false);}
    if(alive.current)refresh();
  }

  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;epoch.current++;auth.current=null;};},[]);
  useEffect(()=>{
    if(!focused||locked)return;
    let timer,stopped=false,version=0;
    const tick=async()=>{
      if(stopped||AppState.currentState==='background'||AppState.currentState==='inactive')return;
      const seq=++version;
      await refresh();
      if(!stopped&&seq===version)timer=setTimeout(tick,Math.min(60000,(inventory?6000:10000)*2**Math.min(failures.current,4)));
    };
    const sub=AppState.addEventListener('change',s=>{clearTimeout(timer);version++;if(s==='active')tick();});
    tick();
    return ()=>{stopped=true;clearTimeout(timer);sub.remove();};
  },[focused,locked,inventory]);
  useEffect(()=>{
    if(!invite)return;
    const t=setTimeout(()=>setInvite(null),600000);
    return ()=>clearTimeout(t);
  },[invite]);

  function approve(item) {
    const category=cats.find(x=>x.id===edit.category);
    const sheets=Number(edit.sheets);
    if (!category || !Number.isInteger(sheets) || sheets<1 || sheets>item.cards)
      return Alert.alert('اختر الفئة وراجع عدد الأوراق');
    const expected=Number(category.cards_per_sheet)*sheets;
    const warning = expected!==item.cards ? '\nتنبيه: عدد الكروت محسوبًا بسعة الفئة هو '+expected+'، والمُصدر '+item.cards+'. راجع الكمية والقيمة قبل الاعتماد.' : '';
    ask('اعتماد في مخزون '+name, item.label+'\n'+category.name+' • '+sheets+' ورقة'+warning+'\nلن تُوزَّع الأوراق تلقائيًا.',
      ()=>run('approve',{ id:item.id,category:category.id,sheets }));
  }

  const login=locked&&<View style={card}>
    <Text style={title}>دفعات الطباعة</Text>
    <TextInput style={input} secureTextEntry placeholder="كلمة مرور حساب المبيعات" placeholderTextColor={c.t3} value={password} onChangeText={setPassword}/>
    {btn('تحقق',()=>{if(!password)return;auth.current={p_actor_username:user.username,p_actor_password:password};refresh();},true)}
  </View>;
  const list=<>
    {!!error && <Text style={{...note,padding:8}}>{error}</Text>}
    {login}
    {visible.map(item=><View key={item.id} style={{...card,marginBottom:10}}>
      <View style={{...row,alignItems:'center'}}>
        <Text style={{...title,flex:1}}>{item.label}</Text>
        <Text style={{color:inventory?'#854D0E':'#475569',backgroundColor:inventory?'#FEF3C7':'#E2E8F0',fontWeight:'800',borderRadius:9,paddingHorizontal:10,paddingVertical:5}}>{inventory?'معلّقة':'مستبعدة'}</Text>
      </View>
      <Text style={note}>{item.network} • {item.tier} • {when(item.issued||item.printed)}</Text>
      <Text style={{...title,fontSize:14}}>{item.cards} كرت • {Math.ceil(item.cards/60)} ورقة</Text>
      {!inventory ? btn('إعادة إلى المعلّقة',()=>run('restore',{id:item.id}),true) :
        edit?.id===item.id ? <>
          <Picker label="الفئة لهذه الدفعة فقط" searchable options={cats.filter(x=>x.project_id===projectId).map(x=>({value:x.id,label:x.name}))}
            value={edit.category} onChange={category=>setEdit({...edit,category})}/>
          <Text style={note}>عدد الأوراق الفعلي{item.cards%60?' • الورقة الأخيرة غير مكتملة':''}</Text>
          <TextInput style={input} keyboardType="number-pad" value={edit.sheets} onChangeText={sheets=>setEdit({...edit,sheets:sheets.replace(/[٠-٩]/g,n=>String(n.charCodeAt(0)-1632))})}/>
          {btn('تأكيد الإضافة للمخزون',()=>approve(item),true)}
          {btn('رجوع',()=>setEdit(null))}
        </> : <View style={row}>
          <View style={{flex:1}}>{btn('تأكيد',()=>setEdit({id:item.id,category:'',sheets:String(Math.ceil(item.cards/60))}),true)}</View>
          <View style={{flex:1}}>{btn('استبعاد',()=>ask('استبعاد الدفعة؟','يمكنك استرجاعها من الإدارة ← ربط الطباعة.',()=>run('ignore',{id:item.id})))}</View>
        </View>}
    </View>)}
    {offset>0 && btn('السابق',()=>refresh(offset-50))}
    {data.items.length===50 && btn('التالي',()=>refresh(offset+50))}
  </>;
  if(inventory)return list;
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{padding:14,gap:12,paddingBottom:48}}>
    <View style={card}>
      <Text style={note}>مشروع المبيعات</Text><Text style={title}>{name}</Text>
      {!locked && <>
        {btn('إنشاء رمز ربط لعشر دقائق',()=>run('invite'),true)}
        {invite && <><Text selectable style={{ ...title, textAlign:'center', letterSpacing:1, writingDirection:'ltr' }}>{invite.code.match(/.{4}/g).join('-')}</Text>
          <Text style={note}>أدخل الرمز في «ربط المبيعات» على جهاز الطباعة. صالح مرة واحدة حتى {when(invite.expires)}. إنشاء رمز جديد يلغي السابق.</Text></>}
        {data.links.map(l=><View key={l.id} style={{gap:6}}><Text style={title}>{l.name} • مرتبط</Text>
          <Text style={note}>{when(l.created)}</Text>
          {btn('إلغاء الربط',()=>ask('فصل '+l.name+'؟','تتوقف الطلبات الجديدة وتبقى الدفعات السابقة.',()=>run('revoke',{id:l.id})))}</View>)}
      </>}
      {busy&&<ActivityIndicator color={c.primary}/>}
    </View>
    <Text style={title}>الدفعات المستبعدة</Text>
    {!locked && connected && !data.items.length && <Text style={note}>لا توجد دفعات مستبعدة.</Text>}
    {list}
  </ScrollView>;
}
