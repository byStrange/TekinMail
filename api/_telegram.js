// ========================================================
// TEKINMAIL // TELEGRAM BOT
// --------------------------------------------------------
// Bitta umumiy guruh (Topics yoqilgan). Har email = bitta topic, xatlar o'sha topicga tushadi.
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TELEGRAM_WEBHOOK_SECRET,
//      TELEGRAM_OWNER (Telegramda yaratilgan emaillar egasi, default 'admin'), APP_URL
// Token yoki chat sozlanmagan bo'lsa barcha funksiyalar jim o'tkazib yuboradi.
// ========================================================
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSupabase } from './_supabase.js';
import { getAllowedDomains, getPrimaryDomain, isValidUuid } from './_utils.js';
import { createAddress, deleteAddress } from './_emails.js';

const MAX_TEXT = 3000;
const MAX_WAIT_S = 45;       // 429 da kutish chegarasi
const STALE_CLAIM_MS = 6 * 60_000; // function o'lib qolgan bo'lsa qayta olish
const PAGE_SIZE = 30;

const env = (k) => (process.env[k] || '').trim();
export const telegramEnabled = () => Boolean(env('TELEGRAM_BOT_TOKEN') && env('TELEGRAM_CHAT_ID'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- Bot API ---------------------------------------------------------------
async function tg(method, params, retried = false) {
  const res = await fetch(`https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15_000)
  });
  const data = await res.json();
  if (data.ok) return data.result;
  const wait = data.parameters?.retry_after;
  if (wait && wait <= MAX_WAIT_S && !retried) {
    await sleep((wait + 1) * 1000);
    return tg(method, params, true);
  }
  const err = new Error(`${method}: ${data.description}`);
  err.code = data.error_code;
  throw err;
}

const isTopicGone = (e) => /thread not found|TOPIC_ID_INVALID|TOPIC_DELETED/i.test(e.message);

// --- Topiclar --------------------------------------------------------------
async function ensureTopic(supabase, email, { recreate = false } = {}) {
  const { data: row, error } = await supabase
    .from('emails').select('telegram_topic_id').eq('id', email.id).single();
  if (error) throw new Error(error.message);
  const old = row.telegram_topic_id;
  if (old && !(recreate && old === email.goneTopicId)) return old;

  const topic = await tg('createForumTopic', {
    chat_id: env('TELEGRAM_CHAT_ID'),
    name: email.address.slice(0, 128)
  });
  // Bir vaqtda ikki xat kelsa faqat birinchi topic qoladi
  let q = supabase.from('emails').update({ telegram_topic_id: topic.message_thread_id }).eq('id', email.id);
  q = old ? q.eq('telegram_topic_id', old) : q.is('telegram_topic_id', null);
  const { data: won, error: upErr } = await q.select('id');
  if (!upErr && won?.length) return topic.message_thread_id;

  await deleteTopics([topic.message_thread_id]);
  if (upErr) throw new Error(upErr.message);
  const { data: now } = await supabase
    .from('emails').select('telegram_topic_id').eq('id', email.id).single();
  if (!now?.telegram_topic_id) throw new Error('topic saqlanmadi');
  return now.telegram_topic_id;
}

export async function ensureTopicQuietly(supabase, email) {
  if (!telegramEnabled()) return;
  try {
    await ensureTopic(supabase, email);
  } catch (e) {
    console.warn('[telegram] topic:', e.message); // birinchi xat kelganda qayta yaratiladi
  }
}

export async function getTopicIds(supabase, userId, addresses) {
  if (!telegramEnabled()) return [];
  let q = supabase.from('emails').select('telegram_topic_id')
    .eq('user_id', userId).not('telegram_topic_id', 'is', null);
  if (addresses) q = q.in('address', addresses);
  const { data } = await q;
  return (data || []).map((r) => r.telegram_topic_id);
}

export async function deleteTopics(ids) {
  if (!telegramEnabled()) return;
  for (const id of ids) {
    try {
      await tg('deleteForumTopic', { chat_id: env('TELEGRAM_CHAT_ID'), message_thread_id: id });
    } catch (e) {
      console.warn('[telegram] deleteTopic:', e.message);
    }
  }
}

// Ban holatiga qarab topic nomidagi 🚫 belgisini qo'yadi yoki oladi
export async function markBan(supabase, emailId) {
  if (!telegramEnabled()) return;
  const { data: email } = await supabase
    .from('emails').select('address, telegram_topic_id').eq('id', emailId).single();
  if (!email?.telegram_topic_id) return;
  const { data: bans } = await supabase
    .from('email_bans').select('id').eq('address', email.address).eq('status', 'banned').limit(1);
  try {
    await tg('editForumTopic', {
      chat_id: env('TELEGRAM_CHAT_ID'),
      message_thread_id: email.telegram_topic_id,
      name: `${bans?.length ? '🚫 ' : ''}${email.address}`.slice(0, 128)
    });
  } catch (e) {
    if (!/not modified/i.test(e.message)) console.warn('[telegram] editTopic:', e.message);
  }
}

// --- Xat matni -------------------------------------------------------------
export function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|h[1-6]|li|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&zwnj;|&#8199;|&#847;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function tidy(text) {
  return String(text || '')
    .replace(/[\u200b-\u200f\u034f\ufeff\u00ad]/g, '')
    .split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

// Tasdiqlash kodi. Kalit so'z bo'lmasa null: buyurtma raqami kabi sonlarni kod deb ko'rsatmaymiz.
export function extractCode(subject, text) {
  const s = `${subject || ''}\n${text || ''}`.replace(/https?:\/\/\S+/g, ' ');
  const kw = '(?:code|passcode|otp|pin|kod|kodi|kodingiz|код)';
  const val = '(\\d{3}[- ]\\d{3}|\\d{4,8}|(?=[A-Z0-9]*\\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})';
  const edgeL = '(?<![\\p{L}\\p{N}])';
  const edgeR = '(?![\\p{L}\\p{N}])';
  const k = kw.replace(/[a-zа-я]/g, (c) => `[${c}${c.toUpperCase()}]`);
  const after = new RegExp(`${edgeL}${k}${edgeR}[^\\d]{0,80}?${edgeL}${val}${edgeR}`, 'u').exec(s);
  const before = new RegExp(`${edgeL}${val}${edgeR}[^\\d\\n]{0,30}?${edgeL}${k}${edgeR}`, 'u').exec(s);
  const hit = [before, after].filter(Boolean).sort((a, b) => a.index - b.index)[0];
  return hit ? hit[1] : null;
}

const viewKey = () => env('TELEGRAM_WEBHOOK_SECRET');
const sign = (id) => createHmac('sha256', viewKey()).update(`view-mail:${id}`).digest('base64url');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
};

function viewUrl(id) {
  const host = env('VERCEL_PROJECT_PRODUCTION_URL');
  const base = env('APP_URL').replace(/\/+$/, '') || (host && `https://${host}`);
  return base && viewKey() ? `${base}/api/view-mail?id=${id}&sig=${sign(id)}` : null;
}

export function formatMail(msg) {
  const noText = !msg.body || msg.body === 'Xat matni mavjud emas';
  const flat = msg.html && !String(msg.body).includes('\n');
  let text = tidy(noText || flat ? htmlToText(msg.html) || msg.body : msg.body);
  const code = extractCode(msg.subject, text);
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT).trimEnd() + '…';
  return [
    `<b>${escapeHtml(String(msg.subject || 'Mavzusiz').slice(0, 300))}</b>`,
    `${escapeHtml(String(msg.from_name || '').slice(0, 100))} &lt;${escapeHtml(String(msg.from_address || '').slice(0, 254))}&gt;`,
    code ? `\n🔑 <code>${escapeHtml(code)}</code>` : '',
    text ? `\n${escapeHtml(text)}` : ''
  ].filter(Boolean).join('\n');
}

// --- Yetkazish navbati -----------------------------------------------------
export async function queueMessage(supabase, messageId) {
  if (!telegramEnabled()) return;
  const { error } = await supabase
    .from('messages').update({ telegram_status: 'pending' }).eq('id', messageId);
  if (error) throw new Error(error.message);
}

async function sendMail(supabase, msg) {
  const { data: email } = await supabase
    .from('emails').select('id, address').eq('address', msg.email_address).maybeSingle();
  if (!email) return;
  const { data: bans } = await supabase
    .from('email_bans').select('service_label').eq('message_id', msg.id).eq('status', 'banned');
  const url = viewUrl(msg.id);
  const ban = bans?.length ? `🚫 <b>${escapeHtml(bans[0].service_label)}: akkaunt bloklangan</b>\n\n` : '';
  const send = (topicId) => tg('sendMessage', {
    chat_id: env('TELEGRAM_CHAT_ID'),
    message_thread_id: topicId,
    text: ban + formatMail(msg),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(url && { reply_markup: { inline_keyboard: [[{ text: 'Asl ko\u02bbrinish', url }]] } })
  });

  const topicId = await ensureTopic(supabase, email);
  try {
    await send(topicId);
  } catch (e) {
    if (!isTopicGone(e)) throw e;
    // Topic qo'lda o'chirilgan: yangisini ochamiz
    await send(await ensureTopic(supabase, { ...email, goneTopicId: topicId }, { recreate: true }));
  }
}

export async function deliverPending(supabase, limit = 5) {
  if (!telegramEnabled()) return;
  const stale = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
  await supabase.from('messages').update({ telegram_status: 'pending' })
    .eq('telegram_status', 'sending').lt('telegram_claimed_at', stale);

  const { data: queue, error } = await supabase
    .from('messages')
    .select('id, email_address, from_name, from_address, subject, body, html')
    .eq('telegram_status', 'pending').order('created_at', { ascending: true }).limit(limit);
  if (error) throw new Error(error.message);

  for (const msg of queue || []) {
    const { data: claimed } = await supabase.from('messages')
      .update({ telegram_status: 'sending', telegram_claimed_at: new Date().toISOString() })
      .eq('id', msg.id).eq('telegram_status', 'pending').select('id');
    if (!claimed?.length) continue; // boshqa so'rov yuboryapti

    let status = 'sent';
    try {
      await sendMail(supabase, msg);
    } catch (e) {
      console.warn('[telegram] send:', e.message);
      // Faqat shu xatga xos xato (400) qayta urinilmaydi; tarmoq, limit, ruxsat xatolari navbatda qoladi
      const permanent = e.code === 400 && !/chat not found|not enough rights|not a forum/i.test(e.message);
      status = permanent ? 'failed' : 'pending';
    }
    await supabase.from('messages').update({ telegram_status: status }).eq('id', msg.id);
    if (status === 'pending') break;
  }
}

// --- "Asl ko'rinish" sahifasi ----------------------------------------------
export async function renderMail(req, res) {
  const { id, sig } = req.query || {};
  if (!viewKey() || !isValidUuid(id) || !safeEqual(sig, sign(id))) return res.status(404).send('Topilmadi');
  const { data: msg } = await getSupabase()
    .from('messages').select('subject, body, html').eq('id', id).maybeSingle();
  if (!msg) return res.status(404).send('Xat topilmadi yoki o\u02bbchirilgan');
  // Begona HTML: skriptlar, formalar va sayt cookie'lariga kirish yopiq
  res.setHeader('Content-Security-Policy',
    "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:");
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const content = msg.html || `<pre style="white-space:pre-wrap;font:16px/1.5 sans-serif">${escapeHtml(msg.body)}</pre>`;
  return res.status(200).send(
    `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(msg.subject)}</title>${content}`
  );
}

// --- Buyruqlar -------------------------------------------------------------
const HELP = [
  '<b>TekinMail</b>',
  'Har bir topic bitta email. Kelgan xatlar o\u02bbz topiciga tushadi.',
  '',
  '/new nom — yangi email ochish',
  '/new — avtomatik nom bilan ochish',
  '/list — barcha emaillar',
  '/banned — bloklangan emaillar',
  '/delete — shu topicdagi emailni o\u02bbchirish (faqat guruh adminlari)',
  '',
  'Qo\u02bblda topic ochsangiz ham bo\u02bbladi: topic nomi email nomiga aylanadi.'
].join('\n');

const reply = (topicId, text, extra = {}) => tg('sendMessage', {
  chat_id: env('TELEGRAM_CHAT_ID'),
  ...(topicId && { message_thread_id: topicId }),
  text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra
});

async function isGroupAdmin(user, senderChat) {
  if (String(senderChat?.id) === env('TELEGRAM_CHAT_ID')) return true; // anonim admin
  if (!user) return false;
  const m = await tg('getChatMember', { chat_id: env('TELEGRAM_CHAT_ID'), user_id: user.id });
  return m.status === 'creator' || m.status === 'administrator';
}

// "nom" yoki "nom@domen" -> { prefix, domain }; yaroqsiz bo'lsa null
export function parseAddressName(input) {
  const m = /^([a-z0-9][a-z0-9_.-]{0,63})(?:@([a-z0-9.-]+))?$/.exec(String(input || '').trim().toLowerCase());
  if (!m || (m[2] && !getAllowedDomains().includes(m[2]))) return null;
  return { prefix: m[1], domain: m[2] || '' };
}

async function createFromTelegram(supabase, name) {
  const username = env('TELEGRAM_OWNER') || 'admin';
  const { data: owner } = await supabase
    .from('users').select('id, username').eq('username', username).maybeSingle();
  if (!owner) return { ok: false, error: `TekinMail foydalanuvchisi topilmadi: ${username}` };
  return createAddress(supabase, { userId: owner.id, username: owner.username, ...name });
}

async function cmdNew(supabase, topicId, arg) {
  const name = arg ? parseAddressName(arg) : {};
  if (!name) {
    return reply(topicId, 'Nom yaroqsiz. Faqat lotin harflari, raqam, nuqta, chiziqcha. Masalan: <code>/new netflix</code>');
  }
  const created = await createFromTelegram(supabase, name);
  if (!created.ok) return reply(topicId, escapeHtml(created.error));
  const newTopic = await ensureTopic(supabase, created.email);
  await reply(newTopic, `<code>${escapeHtml(created.email.address)}</code>\n\nTayyor. Xatlar shu yerga keladi.`);
  return reply(topicId, `<code>${escapeHtml(created.email.address)}</code> ochildi`, {
    reply_markup: { inline_keyboard: [[{ text: 'Topicni ochish', url: topicLink(newTopic) }]] }
  });
}

const topicLink = (id) => `https://t.me/c/${env('TELEGRAM_CHAT_ID').replace(/^-100/, '')}/${id}`;

async function onTopicCreated(supabase, topicId, topicName) {
  const name = parseAddressName(topicName);
  if (!name) return; // oddiy suhbat topici
  const address = `${name.prefix}@${name.domain || getPrimaryDomain()}`;
  let { data: email } = await supabase
    .from('emails').select('id, address, telegram_topic_id').eq('address', address).maybeSingle();
  if (email?.telegram_topic_id) {
    return reply(topicId, `Bu emailning topici bor: ${topicLink(email.telegram_topic_id)}`);
  }
  if (!email) {
    const created = await createFromTelegram(supabase, name);
    if (!created.ok) return reply(topicId, escapeHtml(created.error));
    email = created.email;
  }
  const { error } = await supabase
    .from('emails').update({ telegram_topic_id: topicId }).eq('id', email.id).is('telegram_topic_id', null);
  if (error) throw new Error(error.message);
  return reply(topicId, `<code>${escapeHtml(email.address)}</code>\n\nTayyor. Xatlar shu yerga keladi.`);
}

async function listPage(supabase, kind, page) {
  const from = page * PAGE_SIZE;
  const banned = kind === 'banned';
  const { data, count, error } = await supabase
    .from(banned ? 'email_bans' : 'emails')
    .select(banned ? 'address, service_label' : 'address, telegram_topic_id', { count: 'exact' })
    .match(banned ? { status: 'banned' } : {})
    .order(banned ? 'detected_at' : 'created_at', { ascending: false })
    .range(from, from + PAGE_SIZE - 1);
  if (error) throw new Error(error.message);
  const lines = (data || []).map((r) => {
    const a = `<code>${escapeHtml(r.address)}</code>`;
    if (banned) return `🚫 ${a} · ${escapeHtml(r.service_label)}`;
    return r.telegram_topic_id ? `${a} · <a href="${topicLink(r.telegram_topic_id)}">ochish</a>` : a;
  });
  const nav = [];
  if (page > 0) nav.push({ text: '← Oldingi', callback_data: `list:${kind}:${page - 1}` });
  if (from + PAGE_SIZE < (count || 0)) nav.push({ text: 'Keyingi →', callback_data: `list:${kind}:${page + 1}` });
  return {
    text: lines.length
      ? `<b>${banned ? 'Bloklangan emaillar' : 'Emaillar'}: ${count}</b>\n\n${lines.join('\n')}`
      : (banned ? 'Bloklangan email yo\u02bbq.' : 'Hali email yo\u02bbq. Ochish: /new nom'),
    reply_markup: { inline_keyboard: nav.length ? [nav] : [] }
  };
}

async function cmdDelete(supabase, topicId, msg) {
  const { data: email } = topicId
    ? await supabase.from('emails').select('id, address').eq('telegram_topic_id', topicId).maybeSingle()
    : { data: null };
  if (!email) return reply(topicId, '/delete buyrug\u02bbini email topici ichida yuboring.');
  if (!(await isGroupAdmin(msg.from, msg.sender_chat))) {
    return reply(topicId, 'Emailni faqat guruh adminlari o\u02bbchira oladi.');
  }
  return reply(topicId, `<code>${escapeHtml(email.address)}</code>, uning barcha xatlari va shu topic o\u02bbchiriladi. Qaytarib bo\u02bblmaydi.`, {
    reply_markup: { inline_keyboard: [[
      { text: 'O\u02bbchirish', callback_data: `del:${email.id}` },
      { text: 'Bekor qilish', callback_data: 'cancel' }
    ]] }
  });
}

async function onCallback(supabase, cb) {
  const answer = (text) => tg('answerCallbackQuery', { callback_query_id: cb.id, ...(text && { text, show_alert: true }) });
  const target = { chat_id: env('TELEGRAM_CHAT_ID'), message_id: cb.message.message_id };
  const [action, a, b] = String(cb.data || '').split(':');

  if (action === 'list') {
    const view = await listPage(supabase, a === 'banned' ? 'banned' : 'all', Math.max(0, parseInt(b, 10) || 0));
    await tg('editMessageText', { ...target, ...view, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    return answer();
  }
  if (action !== 'del' && action !== 'cancel') return answer();
  if (!(await isGroupAdmin(cb.from))) return answer('Faqat guruh adminlari uchun.');
  if (action === 'cancel') {
    await tg('editMessageText', { ...target, text: 'Bekor qilindi.' });
    return answer();
  }
  const { data: email } = await supabase
    .from('emails').select('user_id, address, telegram_topic_id').eq('id', a).maybeSingle();
  if (!email) return answer('Email allaqachon o\u02bbchirilgan.');
  const result = await deleteAddress(supabase, { userId: email.user_id, address: email.address });
  if (!result.ok) return answer(result.error);
  await answer();
  if (email.telegram_topic_id) await deleteTopics([email.telegram_topic_id]);
}

async function onMessage(supabase, msg) {
  if (msg.from?.is_bot && !msg.sender_chat) return;
  const topicId = msg.is_topic_message ? msg.message_thread_id : undefined;
  if (msg.forum_topic_created) return onTopicCreated(supabase, msg.message_thread_id, msg.forum_topic_created.name);

  const m = /^\/([a-z]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec((msg.text || '').trim());
  if (!m) return;
  if (m[2]) {
    const me = await tg('getMe', {});
    if (m[2].toLowerCase() !== me.username.toLowerCase()) return; // boshqa botga
  }
  switch (m[1].toLowerCase()) {
    case 'new': return cmdNew(supabase, topicId, (m[3] || '').trim());
    case 'delete': return cmdDelete(supabase, topicId, msg);
    case 'list':
    case 'banned': {
      const { text, reply_markup } = await listPage(supabase, m[1].toLowerCase() === 'banned' ? 'banned' : 'all', 0);
      return reply(topicId, text, { reply_markup });
    }
    case 'start':
    case 'help': return reply(topicId, HELP);
  }
}

export async function handleTelegramWebhook(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const secret = env('TELEGRAM_WEBHOOK_SECRET');
  if (!secret || !safeEqual(req.headers['x-telegram-bot-api-secret-token'], secret)) return res.status(401).end();
  if (!telegramEnabled()) return res.status(200).end();

  const update = req.body || {};
  const chat = update.message?.chat || update.callback_query?.message?.chat;
  // Faqat bizning guruh: boshqa chatlarda bot umuman javob bermaydi
  if (String(chat?.id) !== env('TELEGRAM_CHAT_ID')) return res.status(200).end();

  // Har doim 200: aks holda Telegram xuddi shu buyruqni qayta yuboradi
  try {
    const supabase = getSupabase();
    if (update.message) await onMessage(supabase, update.message);
    else await onCallback(supabase, update.callback_query);
    await deliverPending(supabase);
  } catch (e) {
    console.error('[telegram]', e.message);
  }
  return res.status(200).end();
}
