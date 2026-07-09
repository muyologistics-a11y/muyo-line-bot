import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

// 關閉 Vercel 預設的 body 解析，我們需要原始字串來驗證簽章
export const config = {
  api: { bodyParser: false },
};

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY
);

// 讀取原始 request body（不可經過 JSON.parse）
async function getRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// 驗證 LINE 簽章
function verifySignature(rawBody, signature) {
  const hash = crypto
    .createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(rawBody)
    .digest('base64');
  return hash === signature;
}

// 呼叫 LINE Reply API 回覆訊息
async function replyMessage(replyToken, text) {
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: 'text', text }],
    }),
  });

  if (!res.ok) {
    console.error('LINE reply failed:', res.status, await res.text());
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const rawBody = await getRawBody(req);
  const signature = req.headers['x-line-signature'];

  if (!signature || !verifySignature(rawBody, signature)) {
    console.error('Invalid signature');
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // 驗證通過後才解析
  const body = JSON.parse(rawBody);

  // 先回 200 給 LINE，避免逾時
  res.status(200).json({ ok: true });

  // 後續處理
  for (const event of body.events || []) {
    try {
      await handleEvent(event);
    } catch (err) {
      console.error('handleEvent error:', err);
    }
  }
}

async function handleEvent(event) {
  // 只處理文字訊息
  if (event.type !== 'message' || event.message.type !== 'text') {
    return;
  }

  const userId = event.source.userId;
  const text = event.message.text;
  const replyToken = event.replyToken;

  // 記錄使用者
  await supabase.from('line_users').upsert(
    {
      line_user_id: userId,
      last_message_at: new Date().toISOString(),
    },
    { onConflict: 'line_user_id' }
  );

  // 記錄收到的訊息
  await supabase.from('line_messages').insert({
    line_user_id: userId,
    message_id: event.message.id,
    direction: 'in',
    message_type: 'text',
    content: text,
    reply_token: replyToken,
  });

  // 罐頭回覆
  const replyText = '已收到您的訊息，客服人員將盡快回覆您。';
  await replyMessage(replyToken, replyText);

  // 記錄送出的訊息
  await supabase.from('line_messages').insert({
    line_user_id: userId,
    direction: 'out',
    message_type: 'text',
    content: replyText,
    handled_by: 'auto',
  });
}
