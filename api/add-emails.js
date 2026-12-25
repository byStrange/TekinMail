import { getSupabase } from './_supabase.js';
import { setCors, handleOptions } from './_cors.js';
import { verifySessionToken } from './_auth.js';
import { parseBody, getBearerToken, setSecurityHeaders, jsonError, jsonOk } from './_utils.js';
import { createAddress } from './_emails.js';
import { ensureTopicQuietly } from './_telegram.js';

export default async function handler(req, res) {
  setCors(req, res, 'POST, OPTIONS');
  setSecurityHeaders(res);

  if (req.method === 'OPTIONS') return handleOptions(req, res, 'POST, OPTIONS');
  if (req.method !== 'POST') return jsonError(res, 405, 'Method not allowed');

  try {
    const supabase = getSupabase();
    const body = parseBody(req);
    const token = getBearerToken(req, body);
    const session = await verifySessionToken(token);
    if (!session) return jsonError(res, 401, 'Avtorizatsiyadan o\u02bbtmagan');

    const created = await createAddress(supabase, {
      userId: session.userId,
      username: session.username,
      prefix: body?.prefix,
      domain: body?.domain
    });
    if (!created.ok) return jsonError(res, created.status, created.error);

    await ensureTopicQuietly(supabase, created.email);
    return jsonOk(res, { email: created.email });
  } catch (err) {
    console.error('[add-emails]', err.message);
    return jsonError(res, 500, err.message || 'Internal server error');
  }
}
