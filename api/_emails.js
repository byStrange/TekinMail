// Email manzil yaratish/o'chirish: web API va Telegram bot uchun umumiy mantiq.
import { MAX_PREFIX_LEN, getAllowedDomains, getPrimaryDomain, isAllowedDomain } from './_utils.js';

const fail = (status, error) => ({ ok: false, status, error });

export async function createAddress(supabase, { userId, username, prefix = '', domain = '' }) {
  if (!getAllowedDomains().length) {
    return fail(500, 'MAIL_DOMAIN / MAIL_DOMAINS sozlanmagan. Vercel Environment Variables da qo\u02bbshing.');
  }
  const wanted = String(domain).trim().toLowerCase();
  if (wanted && !isAllowedDomain(wanted)) return fail(400, 'Bu domen ruxsat etilmagan');
  const finalDomain = wanted || getPrimaryDomain();

  const custom = String(prefix).trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, MAX_PREFIX_LEN);
  let n = 0;
  if (!custom) {
    const { count } = await supabase
      .from('emails').select('id', { count: 'exact', head: true }).eq('user_id', userId);
    n = (count || 0) + 1;
  }

  // Avtomatik nom band bo'lsa keyingi raqam sinaladi; qo'lda kiritilgan nom faqat bir marta.
  for (let attempt = 0; attempt < (custom ? 1 : 20); attempt++, n++) {
    const local = custom || (n === 1 ? username : `${username}_${n}`);
    const address = `${local}@${finalDomain}`;
    const { data: taken } = await supabase
      .from('emails').select('id').eq('address', address).maybeSingle();
    if (taken) continue;
    const { data, error } = await supabase
      .from('emails')
      .insert([{
        user_id: userId,
        address,
        token: 'tk_' + Math.random().toString(36).substring(2, 14)
      }])
      .select('id, address, created_at')
      .single();
    if (!error) return { ok: true, email: data };
    if (error.code !== '23505') return fail(500, 'Emailni saqlashda xatolik: ' + error.message);
  }
  return fail(409, 'Bu email allaqachon band');
}

export async function deleteAddress(supabase, { userId, address }) {
  const { error: mErr } = await supabase
    .from('messages').delete().eq('user_id', userId).eq('email_address', address);
  if (mErr) return fail(500, mErr.message);
  const { data, error } = await supabase
    .from('emails').delete().eq('user_id', userId).eq('address', address).select('id');
  if (error) return fail(500, error.message);
  if (!data || !data.length) return fail(404, 'Email topilmadi');
  return { ok: true };
}
