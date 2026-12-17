/**
 * 主人 QQ 私聊 OneBot HTTP 拍照直发模块 (src/delivery/onebot-photo.mjs)
 *
 * 安全边界：
 * - 严格校验仅允许本机回环 OneBot HTTP 地址（防 SSRF）
 * - 强制要求 targetQqId 为合法纯数字 QQ 号且非微信会话
 * - 命令路径默认 1800ms 超时，防止触碰宿主 3000ms 沙箱熔断线
 */

export function isAllowedLocalOneBotUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function extractQqPrivateUserId(sessionKey, fallbackUserId = '') {
  const rawKey = String(sessionKey || '').trim();
  if (/^wechat:/i.test(rawKey)) return '';
  const m = /^(?:qq:)?private:(\d+)$/i.exec(rawKey);
  if (m) return m[1];
  const uid = String(fallbackUserId || '').trim();
  return /^\d+$/.test(uid) ? uid : '';
}

export async function testOneBotHttp({ onebotHttpUrl, accessToken = '', fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  const baseUrl = String(onebotHttpUrl || '').trim().replace(/\/+$/, '');
  if (!isAllowedLocalOneBotUrl(baseUrl)) {
    throw new Error('仅允许连接本机回环地址（127.0.0.1 / localhost）的 OneBot HTTP 接口');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('OneBot HTTP 连接超时')), timeoutMs);
  timer.unref?.();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const resp = await fetchImpl(`${baseUrl}/get_login_info`, { method: 'POST', headers, body: '{}', signal: ac.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    if (json?.status === 'failed' || (json?.retcode !== undefined && json.retcode !== 0)) {
      throw new Error(json?.wording || json?.message || `retcode=${json?.retcode}`);
    }
    const d = json?.data || {};
    return {
      ok: true,
      userId: String(d.user_id || ''),
      nickname: String(d.nickname || 'Bot'),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendFarmPhotoToOwnerQq({
  onebotHttpUrl,
  accessToken = '',
  userId,
  pngBuffer,
  caption = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 1800,
} = {}) {
  const baseUrl = String(onebotHttpUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl || !isAllowedLocalOneBotUrl(baseUrl)) {
    return { sent: false, reason: 'invalid_or_empty_url' };
  }
  const cleanUid = String(userId || '').trim();
  if (!/^\d+$/.test(cleanUid)) {
    return { sent: false, reason: 'invalid_qq_user_id' };
  }
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
    return { sent: false, reason: 'empty_png_buffer' };
  }

  const segments = [
    {
      type: 'image',
      data: { file: `base64://${pngBuffer.toString('base64')}` },
    },
  ];
  const cleanCaption = String(caption || '').trim();
  if (cleanCaption) {
    segments.push({ type: 'text', data: { text: cleanCaption } });
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('send_private_msg timeout')), timeoutMs);
  timer.unref?.();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const resp = await fetchImpl(`${baseUrl}/send_private_msg`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        user_id: Number(cleanUid),
        message: segments,
      }),
      signal: ac.signal,
    });
    if (!resp.ok) {
      return { sent: false, reason: `http_${resp.status}` };
    }
    const json = await resp.json().catch(() => ({}));
    if (json?.status === 'failed' || (json?.retcode !== undefined && json.retcode !== 0)) {
      return { sent: false, reason: json?.wording || `retcode_${json?.retcode}` };
    }
    return { sent: true, messageId: json?.data?.message_id || null };
  } catch (err) {
    return { sent: false, reason: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendFarmTextToOwnerQq({
  onebotHttpUrl,
  accessToken = '',
  userId,
  text = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 1800,
} = {}) {
  const baseUrl = String(onebotHttpUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl || !isAllowedLocalOneBotUrl(baseUrl)) {
    return { sent: false, reason: 'invalid_or_empty_url' };
  }
  const cleanUid = String(userId || '').trim();
  if (!/^\d+$/.test(cleanUid)) {
    return { sent: false, reason: 'invalid_qq_user_id' };
  }
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return { sent: false, reason: 'empty_text' };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('send_private_msg timeout')), timeoutMs);
  timer.unref?.();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const resp = await fetchImpl(`${baseUrl}/send_private_msg`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        user_id: Number(cleanUid),
        message: [{ type: 'text', data: { text: cleanText } }],
      }),
      signal: ac.signal,
    });
    if (!resp.ok) {
      return { sent: false, reason: `http_${resp.status}` };
    }
    const json = await resp.json().catch(() => ({}));
    if (json?.status === 'failed' || (json?.retcode !== undefined && json.retcode !== 0)) {
      return { sent: false, reason: json?.wording || `retcode_${json?.retcode}` };
    }
    return { sent: true, messageId: json?.data?.message_id || null };
  } catch (err) {
    return { sent: false, reason: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}
