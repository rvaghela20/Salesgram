import { Env } from './types';

export function escapeHTML(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export async function sendTelegramMessage(chatId: string, text: string, token: string, replyMarkup?: any): Promise<any> {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup: replyMarkup
    })
  });
  const data = await response.json() as any;
  if (!response.ok || !data.ok) {
    throw new Error(`Telegram sendMessage failed: ${data.description || response.statusText}`);
  }
  return data;
}

export async function editTelegramMessage(chatId: string, messageId: number, text: string, token: string, replyMarkup?: any): Promise<any> {
  const url = `https://api.telegram.org/bot${token}/editMessageText`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      reply_markup: replyMarkup
    })
  });
  const data = await response.json() as any;
  if (!response.ok || !data.ok) {
    throw new Error(`Telegram editMessageText failed: ${data.description || response.statusText}`);
  }
  return data;
}

export async function sendTelegramChatAction(chatId: string, action: string, token: string): Promise<void> {
  const url = `https://api.telegram.org/bot${token}/sendChatAction`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      action
    })
  });
}

export async function setTelegramCommands(token: string): Promise<void> {
  const url = `https://api.telegram.org/bot${token}/setMyCommands`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      commands: [
        { command: 'start', description: 'Show welcome guide and start bot' },
        { command: 'status', description: 'Check details currently in lead draft' },
        { command: 'search', description: 'Search Salesforce leads' },
        { command: 'recent', description: 'Show 5 most recently created leads' },
        { command: 'stats', description: 'Show Salesforce leads dashboard stats' },
        { command: 'cancel', description: 'Cancel current draft or action' }
      ]
    })
  });
}

export async function answerTelegramCallbackQuery(callbackQueryId: string, token: string, text?: string): Promise<void> {
  const url = `https://api.telegram.org/bot${token}/answerCallbackQuery`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text
    })
  });
}

export async function sendTelegramContact(chatId: string, firstName: string, lastName: string, phoneNumber: string, token: string): Promise<void> {
  const url = `https://api.telegram.org/bot${token}/sendContact`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      phone_number: phoneNumber,
      first_name: firstName,
      last_name: lastName
    })
  });
}

export async function saveSession(chatId: string, session: any, env: Env): Promise<void> {
  await env.CRM_SESSIONS.put(chatId, JSON.stringify(session), { expirationTtl: 1800 });
}
