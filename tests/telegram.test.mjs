import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '-1001', TELEGRAM_WEBHOOK_SECRET: 's3cret',
  APP_URL: 'https://app.test', MAIL_DOMAIN: 'gmailmi.com'
});
const tgm = await import('../api/_telegram.js');
const { parseRawMime } = await import('../api/incoming-email.js');
const { createAddress } = await import('../api/_emails.js');

// Xotiradagi mini-Supabase: faqat bot ishlatadigan filtrlar
function fakeDb(tables) {
  let seq = 100;
  return { tables, from(name) {
    const rows = tables[name] ||= [];
    const f = []; let op = 'select', patch, lim, one = false, head = false;
    const q = {
      select(_c, o) { head = o?.head; return q; },
      insert(p) { op = 'insert'; patch = p; return q; },
      update(p) { op = 'update'; patch = p; return q; },
      delete() { op = 'delete'; return q; },
      eq(k, v) { f.push((r) => r[k] === v); return q; },
      is(k, v) { f.push((r) => (r[k] ?? null) === v); return q; },
      lt(k, v) { f.push((r) => r[k] < v); return q; },
      match(o) { for (const k in o) q.eq(k, o[k]); return q; },
      order() { return q; }, limit(n) { lim = n; return q; }, range() { return q; },
      single() { one = true; return q; }, maybeSingle() { one = true; return q; },
      then(ok, bad) {
        let hit;
        if (op === 'insert') { hit = patch.map((p) => ({ id: `id${seq++}`, ...p })); rows.push(...hit); }
        else {
          hit = rows.filter((r) => f.every((x) => x(r))).slice(0, lim);
          if (op === 'update') hit.forEach((r) => Object.assign(r, patch));
          if (op === 'delete') tables[name] = rows.filter((r) => !hit.includes(r));
        }
        const data = hit.map((r) => ({ ...r }));
        return Promise.resolve({ data: one ? data[0] ?? null : head ? null : data, count: data.length, error: null }).then(ok, bad);
      }
    };
    return q;
  } };
}

function fakeTelegram(t, respond = () => null) {
  const calls = []; let topic = 10;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const method = url.split('/').pop(); const params = JSON.parse(init.body);
    calls.push({ method, params });
    const custom = respond(method, params, calls);
    const body = custom || { ok: true, result: method === 'createForumTopic' ? { message_thread_id: topic++ } : {} };
    return { json: async () => body };
  });
  return calls;
}
const mail = (o = {}) => ({ id: 'm1', email_address: 'a@gmailmi.com', subject: 'Hi', body: 'x\ny', html: '', from_name: 'N', from_address: 'n@x.com', telegram_status: 'pending', ...o });
const db = (email = {}, ...msgs) => fakeDb({ emails: [{ id: 'e1', user_id: 'u1', address: 'a@gmailmi.com', ...email }], messages: msgs, email_bans: [] });

test('xat topicga tushadi, topic bir marta ochiladi', async (t) => {
  const calls = fakeTelegram(t);
  const s = db({}, mail(), mail({ id: 'm2' }));
  await tgm.deliverPending(s);
  assert.deepEqual(calls.map((c) => c.method), ['createForumTopic', 'sendMessage', 'sendMessage']);
  assert.equal(calls[2].params.message_thread_id, 10);
  assert.ok(s.tables.messages.every((m) => m.telegram_status === 'sent'));
  await tgm.deliverPending(s);
  assert.equal(calls.length, 3);
});

test('qo\'lda o\'chirilgan topic qayta ochiladi', async (t) => {
  const calls = fakeTelegram(t, (m, p) => m === 'sendMessage' && p.message_thread_id === 5
    ? { ok: false, error_code: 400, description: 'Bad Request: message thread not found' } : null);
  const s = db({ telegram_topic_id: 5 }, mail());
  await tgm.deliverPending(s);
  assert.equal(calls.at(-1).params.message_thread_id, 10);
  assert.equal(s.tables.emails[0].telegram_topic_id, 10);
  assert.equal(s.tables.messages[0].telegram_status, 'sent');
});

test('limit xatosida xat navbatda qoladi, buzuq xat navbatni to\'smaydi', async (t) => {
  let desc = { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 500 } };
  fakeTelegram(t, (m) => m === 'sendMessage' ? desc : null);
  const s = db({ telegram_topic_id: 5 }, mail(), mail({ id: 'm2' }));
  await tgm.deliverPending(s);
  assert.deepEqual(s.tables.messages.map((m) => m.telegram_status), ['pending', 'pending']);
  desc = { ok: false, error_code: 400, description: "Bad Request: can't parse entities" };
  await tgm.deliverPending(s);
  assert.deepEqual(s.tables.messages.map((m) => m.telegram_status), ['failed', 'failed']);
});

test('kod ajratish: kalit so\'zsiz sonlar kod emas', () => {
  assert.equal(tgm.extractCode('Your code', 'Your verification code is 482913. Expires in 10 minutes'), '482913');
  assert.equal(tgm.extractCode('123456 is your Instagram code', ''), '123456');
  assert.equal(tgm.extractCode('', 'Tasdiqlash kodi:\n\n774 120'), '774 120');
  assert.equal(tgm.extractCode('', 'Enter this code: AB12CD9'), 'AB12CD9');
  assert.equal(tgm.extractCode('Order 88123456 shipped', 'Copyright 2026'), null);
  assert.equal(tgm.extractCode('', 'code https://x.com/123456'), null);
});

test('xat matni HTML sifatida ekranlanadi va limitga sig\'adi', () => {
  const out = tgm.formatMail(mail({ subject: '<b>&', body: '<script>\n' + 'a'.repeat(9000) }));
  assert.ok(out.includes('&lt;b&gt;&amp;') && out.includes('&lt;script&gt;') && !out.includes('<script>'));
  assert.ok(out.length < 4096);
});

test('manzil nomi', () => {
  assert.deepEqual(tgm.parseAddressName('Netflix'), { prefix: 'netflix', domain: '' });
  assert.deepEqual(tgm.parseAddressName('a@gmailmi.com'), { prefix: 'a', domain: 'gmailmi.com' });
  assert.equal(tgm.parseAddressName('a@evil.com'), null);
  assert.equal(tgm.parseAddressName('umumiy suhbat'), null);
});

test('avtomatik nom band bo\'lsa keyingisi olinadi, qo\'lda nom 409', async () => {
  const s = db({ address: 'ali_2@gmailmi.com' });
  const r = await createAddress(s, { userId: 'u1', username: 'ali' });
  assert.equal(r.email.address, 'ali_3@gmailmi.com');
  assert.equal((await createAddress(s, { userId: 'u1', username: 'ali', prefix: 'ali_3' })).status, 409);
});

test('webhook: noto\'g\'ri secret 401, begona chat e\'tiborsiz', async (t) => {
  const calls = fakeTelegram(t);
  const run = async (secret, chat) => {
    const res = { status(c) { this.code = c; return this; }, end() { return this; } };
    await tgm.handleTelegramWebhook({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret }, body: { message: { chat: { id: chat }, text: '/list' } } }, res);
    return res.code;
  };
  assert.equal(await run('wrong', -1001), 401);
  assert.equal(await run('s3cret', -999), 200);
  assert.equal(calls.length, 0);
});

test('MIME: base64 qism va kodlangan mavzu ochiladi', async () => {
  const b64 = (s) => Buffer.from(s).toString('base64');
  const raw = ['From: "Kod" <no-reply@x.com>', `Subject: =?UTF-8?Q?Kod_=C3=A9?=`, 'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="B"', '', '--B', 'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64', '', b64('Kodingiz: 123456 oʻ'), '--B', 'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64', '', b64('<p>Salom</p>'), '--B--', ''].join('\r\n');
  const m = await parseRawMime(raw);
  assert.equal(m.text, 'Kodingiz: 123456 oʻ');
  assert.equal(m.html, '<p>Salom</p>');
  assert.equal(m.subject, 'Kod é');
  assert.equal(m.from.address, 'no-reply@x.com');
});
