import React, { useState, useEffect, useRef } from 'react';
import { View, Text, ScrollView, TouchableOpacity, Alert, TextInput, ActivityIndicator } from 'react-native';
import { useAuth } from '../services/AuthContext';
import { useTheme } from '../theme';
import { Picker } from '../components/UI';
import { getLocalCategories } from '../services/inventoryService';
import { execSQL, notifyDataChanged } from '../services/dbCore';
import { printSalesRequest, hasSystemAdminActorCredentials } from '../services/systemAdminService';

const tabs = { pending: 'المعلّقة', approved: 'المعتمدة', ignored: 'المستبعدة' };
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

export default function PrintSalesScreen() {
  const { user, projectId, project, canAccess } = useAuth();
  if (!projectId || !['admin','manager'].includes(user?.role) || !canAccess('Inventory','can_add'))
    return <Text>اختر مشروعًا تملك صلاحية إضافة الدفعات فيه.</Text>;
  return <ProjectInbox key={user.id + ':' + projectId} projectId={projectId} username={user.username}
    name={project?.project_name || project?.name || user.project_name || projectId} />;
}

function ProjectInbox({ projectId, name, username }) {
  const { colors: c } = useTheme();
  const [data,setData] = useState({ links: [], items: [] });
  const [cats,setCats] = useState([]);
  const [tab,setTab] = useState('pending'), [offset,setOffset] = useState(0);
  const [invite,setInvite] = useState(null), [busy,setBusy] = useState(false);
  const [error,setError] = useState(''), [edit,setEdit] = useState(null);
  const [password,setPassword] = useState(''), [locked,setLocked] = useState(!hasSystemAdminActorCredentials());
  const guard = useRef(false), alive = useRef(true), auth = useRef(null);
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

  async function run(action='list', body={}, filter=tab, start=offset) {
    if (guard.current || !alive.current) return;
    guard.current=true; setBusy(true); setError('');
    const call = (op, args) => printSalesRequest(projectId, op, args, auth.current);
    try {
      if (action !== 'list') {
        const res = await call(action, body);
        if (!alive.current) return;
        if (action === 'invite') setInvite(res);
        if (action === 'revoke') setInvite(null);
        if (res.state) {
          setEdit(null);
          if (res.state === 'approved' && res.batch) {
            try { await cacheStock(res.batch); Alert.alert('الدفعة في المخزون', res.batch.batch_number + '\n' + res.batch.total_cards + ' ورقة'); }
            catch { Alert.alert('تم الاعتماد على الخادم', 'حدّث المخزون لاستلام الدفعة على الهاتف.'); }
          } else if (action === 'approve') Alert.alert('الطلب مستبعد');
        }
      }
      const result = await call('list', {state:filter,offset:start});
      if (!alive.current) return;
      setData(result); setTab(filter); setOffset(start); setLocked(false); setPassword(''); setEdit(null);
      const rows = await getLocalCategories(projectId);
      if (alive.current) setCats(rows.filter(x=>x.active && x.project_id===projectId));
    } catch(e) {
      if (!alive.current) return;
      const m=String(e.message);
      if (m.includes('print_access_denied')) {
        auth.current=null; setLocked(true); setInvite(null); setData({ links:[],items:[] });
        setError('تحقق من كلمة المرور وصلاحية إضافة الدفعات في المشروع.');
      } else setError(m.includes('invalid_category') ? 'الفئة غير متاحة في المشروع. حدّث الفئات.' :
        'تعذّر تأكيد النتيجة. اتصل بالإنترنت ثم حدّث القائمة قبل إعادة المحاولة.');
    } finally {
      guard.current=false;
      if (alive.current) setBusy(false);
    }
  }
  useEffect(()=>{
    alive.current=true;
    if(!locked) run();
    return ()=>{ alive.current=false; auth.current=null; };
  },[]);
  useEffect(()=>{
    if (!invite) return;
    const t=setTimeout(()=>setInvite(null),600000);
    return ()=>clearTimeout(t);
  },[invite]);

  function approve(item) {
    const category=cats.find(x=>x.id===edit.category);
    const sheets=Number(edit.sheets);
    if (!category || !Number.isInteger(sheets) || sheets<1 || sheets>item.cards)
      return Alert.alert('اختر الفئة وراجع عدد الأوراق');
    const expected=Number(category.cards_per_sheet)*sheets;
    const warning = expected!==item.cards ? '\nتنبيه: عدد الكروت محسوبًا بسعة الفئة هو '+expected+'، والمطبوع '+item.cards+'. راجع الكمية والقيمة قبل الاعتماد.' : '';
    ask('اعتماد في مخزون '+name, item.label+'\n'+category.name+' • '+sheets+' ورقة'+warning+'\nلن تُوزَّع الأوراق تلقائيًا.',
      ()=>run('approve',{ id:item.id,category:category.id,sheets }));
  }
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding:14, gap:12, paddingBottom:50 }}>
    <View style={card}>
      <Text style={note}>مشروع المبيعات الحالي</Text><Text style={title}>{name}</Text>
      <Text style={note}>لتغيير المشروع استخدم تبديل المشروع في التطبيق. الربط يشمل المشروع بكل مراحله.</Text>
      {locked ? <>
        <TextInput style={input} secureTextEntry placeholder="كلمة مرور حساب المبيعات" placeholderTextColor={c.t3} value={password} onChangeText={setPassword}/>
        {btn('تحقق',()=>{ if(!password)return; auth.current={p_actor_username:username,p_actor_password:password}; run(); },true)}
      </> : <>
        {btn('إنشاء رمز ربط لعشر دقائق',()=>run('invite'),true)}
        {invite && <><Text selectable style={{ ...title, textAlign:'center', letterSpacing:1, writingDirection:'ltr' }}>{invite.code.match(/.{4}/g).join('-')}</Text>
          <Text style={note}>أدخل الرمز في «ربط المبيعات» على جهاز الطباعة. صالح مرة واحدة حتى {when(invite.expires)}. إنشاء رمز جديد يلغي السابق.</Text></>}
        {data.links.map(l=><View key={l.id} style={{gap:6}}><Text style={title}>{l.name} • مرتبط</Text>
          <Text style={note}>{when(l.created)}</Text>
          {btn('إلغاء الربط',()=>ask('فصل '+l.name+'؟','تتوقف الطلبات الجديدة وتبقى الدفعات السابقة.',()=>run('revoke',{id:l.id})))}</View>)}
        {btn('تحديث الارتباطات والدفعات',()=>run())}
      </>}
      {busy && <ActivityIndicator color={c.primary}/>}
      {!!error && <Text style={note}>{error}</Text>}
    </View>
    {!locked && <>
      <View style={row}>{Object.keys(tabs).map(k=>btn(tabs[k],()=>run('list',{},k,0),tab===k,k))}</View>
      {tab==='pending' && <Text style={note}>الدفعات المعلّقة خارج رصيد المخزون والمحافظ حتى تعتمدها.</Text>}
      {!busy && !error && !data.items.length && <Text style={note}>لا توجد دفعات في هذه القائمة.</Text>}
      {data.items.map(item=><View key={item.id} style={card}>
        <Text style={title}>{item.label}</Text>
        <Text style={note}>{item.network} • {item.tier} • {when(item.printed)}</Text>
        <Text style={title}>{item.cards} كرت • {item.sheets || Math.ceil(item.cards/60)} ورقة</Text>
        {!!item.batch_number && <Text selectable style={note}>{item.batch_number}</Text>}
        {tab==='pending' && (edit?.id===item.id ? <>
          <Picker label="فئة المخزون لهذه الدفعة فقط" searchable options={cats.map(x=>({value:x.id,label:x.name}))}
            value={edit.category} onChange={category=>setEdit({...edit,category})}/>
          <Text style={note}>عدد الأوراق الفعلي • الطباعة 60 كرتًا في الورقة{item.cards%60?' • الورقة الأخيرة غير مكتملة':''}</Text>
          <TextInput style={input} keyboardType="number-pad" value={edit.sheets} onChangeText={sheets=>setEdit({...edit,sheets})}/>
          {btn('اعتماد وإضافة للمخزون',()=>approve(item),true)}
          {btn('رجوع',()=>setEdit(null))}
        </> : <>
          {btn('مراجعة واعتماد',()=>setEdit({id:item.id,category:'',sheets:String(Math.ceil(item.cards/60))}),true)}
          {btn('استبعاد',()=>ask('استبعاد هذه الدفعة؟','ستبقى في السجل خارج المخزون.',()=>run('ignore',{id:item.id})))}
        </>)}
      </View>)}
      {offset>0 && btn('السابق',()=>run('list',{},tab,offset-50))}
      {data.items.length===50 && btn('التالي',()=>run('list',{},tab,offset+50))}
    </>}
  </ScrollView>;
}
