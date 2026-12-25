// Botni ulash: webhook, buyruqlar menyusi va guruh ruxsatlarini tekshirish.
// Ishga tushirish: node --env-file=.env.local scripts/setup-telegram.mjs
const need = (k) => {
  const v = (process.env[k] || '').trim();
  if (!v) { console.error(`${k} sozlanmagan`); process.exit(1); }
  return v;
};
const token = need('TELEGRAM_BOT_TOKEN');
const chatId = need('TELEGRAM_CHAT_ID');
const secret = need('TELEGRAM_WEBHOOK_SECRET');
const appUrl = need('APP_URL').replace(/\/+$/, '');

async function tg(method, params = {}) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params)
  });
  const d = await r.json();
  if (!d.ok) throw new Error(`${method}: ${d.description}`);
  return d.result;
}

const me = await tg('getMe');
const chat = await tg('getChat', { chat_id: chatId });
const member = await tg('getChatMember', { chat_id: chatId, user_id: me.id });
if (!chat.is_forum) throw new Error('Guruhda Topics yoqilmagan');
if (!member.can_manage_topics || !member.can_delete_messages) {
  throw new Error('Bot admin bo\u02bblishi va "Manage topics" hamda "Delete messages" ruxsatlari kerak');
}
await tg('setMyCommands', {
  scope: { type: 'chat', chat_id: chatId },
  commands: [
    { command: 'new', description: 'Yangi email ochish: /new nom' },
    { command: 'list', description: 'Barcha emaillar' },
    { command: 'banned', description: 'Bloklangan emaillar' },
    { command: 'delete', description: 'Shu topicdagi emailni o\u02bbchirish' },
    { command: 'help', description: 'Yordam' }
  ]
});
await tg('setWebhook', {
  url: `${appUrl}/api/telegram`, secret_token: secret, allowed_updates: ['message', 'callback_query']
});
console.log(`Tayyor: @${me.username} -> "${chat.title}"`);
