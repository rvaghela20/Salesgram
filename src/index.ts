import { GoogleGenAI } from '@google/genai';
import { Index } from '@upstash/vector';

interface Env {
  CRM_SESSIONS: KVNamespace;
  GEMINI_API_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  UPSTASH_VECTOR_REST_URL: string;
  UPSTASH_VECTOR_REST_TOKEN: string;
  SF_CLIENT_ID: string;
  SF_CLIENT_SECRET: string;
  SF_LOGIN_URL: string;
  ALLOWED_TELEGRAM_USERS?: string;
  TELEGRAM_SECRET_TOKEN?: string;
  GEMINI_MODEL?: string;
  SIMILARITY_THRESHOLD?: string;
}

const GEMINI_MODEL = 'gemini-3.1-flash-lite';
const SF_API_VERSION = 'v60.0';

function escapeHTML(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeSOQL(str: string): string {
  if (!str) return '';
  return str
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

function parseGeminiJson(text: string): any {
  if (!text) return null;
  let cleaned = text.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```[a-zA-Z]*\n/, '').replace(/\n```$/, '');
  }
  return JSON.parse(cleaned.trim());
}

async function fetchSalesforceREST(
  env: Env,
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  const { access_token, instance_url } = await getSalesforceClient(env);
  const url = `${instance_url}${path}`;

  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${access_token}`);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response = await fetch(url, { ...options, headers });

  if (response.status === 401) {
    console.warn("Salesforce access token expired. Clearing cache and retrying...");
    await clearSalesforceTokenCache(env);
    const client = await getSalesforceClient(env, true);
    headers.set('Authorization', `Bearer ${client.access_token}`);
    const retryUrl = `${client.instance_url}${path}`;
    response = await fetch(retryUrl, { ...options, headers });
  }

  await checkSalesforceResponse(response, `Salesforce REST request failed on ${path}`, env);
  return response;
}


function extractErrorMessage(message: string): string {
  const jsonMatch = message.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].message) {
        return parsed[0].message;
      }
      if (parsed.error && parsed.error.message) {
        return parsed.error.message;
      }
      if (parsed.message) {
        return parsed.message;
      }
      if (parsed.error_description) {
        return parsed.error_description;
      }
    } catch (e) {
      // ignore
    }
  }
  return message;
}

function toFriendlyError(err: any): string {
  const rawMessage = err?.message || String(err || '');
  const cleanMsg = extractErrorMessage(rawMessage);

  // 1. Gemini / AI Errors
  if (rawMessage.includes('RESOURCE_EXHAUSTED') || rawMessage.includes('quota') || rawMessage.includes('rate limit') || rawMessage.includes('429')) {
    return `⚠️ <b>AI Quota Limit Exceeded:</b> The Google Gemini AI service is currently rate-limited or out of free quota. Please wait a minute or two and try again.`;
  }
  if (rawMessage.includes('API_KEY_INVALID') || rawMessage.includes('API key not valid')) {
    return `🔑 <b>AI Configuration Error:</b> The Gemini API key is invalid or has expired. Please verify your environment variables.`;
  }
  if (rawMessage.includes('embedding model') || rawMessage.includes('embedding-2') || rawMessage.includes('embedding-001')) {
    return `🧠 <b>AI Embedding Error:</b> Failed to generate the similarity embedding for this lead. Check Gemini service availability.`;
  }

  // 2. Salesforce Credentials / Connection
  if (rawMessage.includes('Salesforce login failed') || rawMessage.includes('invalid_grant') || rawMessage.includes('authentication failure')) {
    return `🔌 <b>Salesforce Login Failed:</b> Authentication with Salesforce CRM failed. Please verify the client ID, client secret, or login URL configured in the worker.`;
  }

  // 3. Salesforce Duplicate
  if (rawMessage.includes('DUPLICATES_DETECTED') || cleanMsg.includes('DUPLICATES_DETECTED') || cleanMsg.includes('Use one of these records')) {
    return `⚠️ <b>Salesforce Duplicate Detected:</b> A duplicate lead already exists in Salesforce matching this record.`;
  }

  // 4. Salesforce Validation Rule
  if (rawMessage.includes('FIELD_CUSTOM_VALIDATION_EXCEPTION')) {
    return `🚫 <b>Salesforce Validation Failed:</b> A custom validation rule blocked this action:\n<i>${escapeHTML(cleanMsg.replace(/FIELD_CUSTOM_VALIDATION_EXCEPTION:\s*/g, ''))}</i>`;
  }

  // 5. Salesforce Required Field
  if (rawMessage.includes('REQUIRED_FIELD_MISSING')) {
    return `📝 <b>Salesforce Missing Fields:</b> One or more required fields are missing in Salesforce:\n<i>${escapeHTML(cleanMsg.replace(/REQUIRED_FIELD_MISSING:\s*/g, ''))}</i>`;
  }

  // 6. Upstash DB
  if (rawMessage.includes('Upstash') || rawMessage.includes('UPSTASH_VECTOR')) {
    return `🗄️ <b>Database Error:</b> Failed to connect to or query the similarity search database. Please check your Upstash credentials.`;
  }

  // 7. General Fetch/Network
  if (rawMessage.toLowerCase().includes('fetch failed') || rawMessage.toLowerCase().includes('failed to fetch')) {
    return `🌐 <b>Network Connection Issue:</b> A network connection to external APIs (Salesforce, Gemini, or Upstash) timed out or failed. Please check connection status and retry.`;
  }

  // 8. General Salesforce CRM error
  if (rawMessage.includes('Salesforce') || rawMessage.includes('sobjects')) {
    return `❌ <b>Salesforce CRM Error:</b> ${escapeHTML(cleanMsg)}`;
  }

  // Fallback
  return `❌ <b>Error:</b> ${escapeHTML(cleanMsg)}`;
}

function isUserAuthorized(payload: any, env: Env): boolean {
  if (!env.ALLOWED_TELEGRAM_USERS) {
    return true; // Open access by default if not set
  }

  const allowedList = env.ALLOWED_TELEGRAM_USERS.split(',').map(s => s.trim().toLowerCase());
  
  const from = payload.message?.from || payload.callback_query?.from;
  if (!from) return false;

  const userId = from.id?.toString();
  const username = from.username?.toLowerCase();

  return (userId && allowedList.includes(userId)) || (username && allowedList.includes(username));
}

async function generateGeminiContentDirect(
  apiKey: string,
  model: string,
  contents: any,
  responseMimeType?: string
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body: any = {
    contents: typeof contents === 'string' ? [{ parts: [{ text: contents }] }] : contents
  };
  if (responseMimeType) {
    body.generationConfig = { responseMimeType };
  }
  let response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  
  if (response.status === 429) {
    console.warn("Gemini 429 rate limit hit. Retrying in 2 seconds...");
    await new Promise(resolve => setTimeout(resolve, 2000));
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }

  if (!response.ok) {
    if (response.status === 429) {
      throw new Error("Gemini API rate limit or daily quota exceeded. Please check your plan in Google AI Studio or try again later.");
    }
    const errText = await response.text();
    throw new Error(`Gemini API call failed: ${errText}`);
  }
  const data = await response.json() as any;
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini API returned empty response');
  }
  return text;
}

async function executeEmailDraft(
  chatId: string,
  leadId: string,
  customInstructions: string | null,
  env: Env,
  baseUrl: string
): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  const draftStatusMsg = await sendTelegramMessage(chatId, `🔍 <b>Gathering context from Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);
  
  try {
    const lead = await fetchSalesforceLeadDetails(leadId, env);
    const name = `${lead.FirstName || ''} ${lead.LastName}`.trim();
    
    const taskQuery = `SELECT Subject, Description FROM Task WHERE WhoId = '${leadId}' ORDER BY CreatedDate DESC LIMIT 3`;
    const taskResponse = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(taskQuery)}`);
    
    let notesContext = 'No recent interaction notes found.';
    const taskData = await taskResponse.json() as { records: { Subject: string; Description?: string }[] };
    if (taskData.records.length > 0) {
      notesContext = taskData.records.map((t, idx) => `${idx + 1}. [Subject: ${t.Subject}] Description: ${t.Description || 'None'}`).join('\n');
    }
    
    await editTelegramMessage(chatId, draftStatusMsg.result.message_id, `✍️ <b>Drafting personalized follow-up with Gemini...</b>`, env.TELEGRAM_BOT_TOKEN);
    
    let emailPrompt = `
    You are an elite sales copilot. Write a personalized first-touch follow-up email to this Lead:
    - Lead Name: ${name}
    - Lead Company: ${lead.Company}
    
    Interaction context & notes:
    ${notesContext}
    `;

    if (customInstructions) {
      emailPrompt += `
      Include these custom instructions/points when writing the email:
      "${customInstructions}"
      `;
    }

    emailPrompt += `
    Write a warm, concise, and professional email. Do not use placeholders (like [My Name] or [My Company]), sign off simply with "Best regards,".
    Format the response using HTML (<b>, <i>, and <code> tags only). Use standard newlines (not <br> tags) for line breaks to render correctly on Telegram.
    `;
    
    const emailText = await generateGeminiContentDirect(
      env.GEMINI_API_KEY,
      env.GEMINI_MODEL || GEMINI_MODEL,
      emailPrompt
    );
    const cleanEmailText = emailText.replace(/<br\s*\/?>/gi, '\n');
    const finalMsg = `✉️ <b>AI Follow-up Draft for ${escapeHTML(name)}:</b>\n\n${cleanEmailText}`;

    // Parse out subject & plain text body for mailto link pre-population
    let emailSubject = 'Follow-up';
    let emailBody = cleanEmailText;
    
    const subjectMatch = cleanEmailText.match(/(?:<b>Subject:<\/b>|Subject:)\s*(.*)/i);
    if (subjectMatch && subjectMatch[1]) {
      emailSubject = subjectMatch[1].replace(/<\/?[^>]+(>|$)/g, "").trim();
      emailBody = cleanEmailText.replace(/(?:<b>Subject:<\/b>|Subject:).*/i, "").trim();
    }
    
    const plainEmailBody = emailBody.replace(/<\/?[^>]+(>|$)/g, "").trim();
    
    // Generate temporary draft ID and save payload to KV sessions cache (expires in 1 hr)
    const draftId = `draft_${Math.random().toString(36).substring(2, 9)}`;
    await env.CRM_SESSIONS.put(draftId, JSON.stringify({
      to: lead.Email || '',
      subject: emailSubject,
      body: plainEmailBody
    }), { expirationTtl: 3600 });

    const inlineKeyboard = {
      inline_keyboard: [
        [{ text: '✉️ Open in Mail App', url: `${baseUrl}/email?id=${draftId}` }]
      ]
    };

    await editTelegramMessage(chatId, draftStatusMsg.result.message_id, finalMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    await editTelegramMessage(chatId, draftStatusMsg.result.message_id, `❌ <b>Failed to draft follow-up:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function sendTelegramMessage(chatId: string, text: string, token: string, replyMarkup?: any): Promise<any> {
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

async function editTelegramMessage(chatId: string, messageId: number, text: string, token: string, replyMarkup?: any): Promise<any> {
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

async function sendTelegramChatAction(chatId: string, action: string, token: string): Promise<void> {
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

async function setTelegramCommands(token: string): Promise<void> {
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

async function answerTelegramCallbackQuery(callbackQueryId: string, token: string, text?: string): Promise<void> {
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

async function sendTelegramContact(chatId: string, firstName: string, lastName: string, phoneNumber: string, token: string): Promise<void> {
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

async function getSalesforceClient(env: Env, forceRefresh = false): Promise<{ access_token: string; instance_url: string }> {
  const cacheKey = 'sf_oauth_cache';
  if (!forceRefresh) {
    try {
      const cached = await env.CRM_SESSIONS.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (e) {
      console.warn("Failed to read Salesforce token cache:", e);
    }
  }

  const loginParams = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.SF_CLIENT_ID,
    client_secret: env.SF_CLIENT_SECRET
  });

  const response = await fetch(env.SF_LOGIN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: loginParams.toString()
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Salesforce login failed: ${errText}`);
  }

  const authData = await response.json() as { access_token: string; instance_url: string };
  
  try {
    await env.CRM_SESSIONS.put(cacheKey, JSON.stringify(authData), { expirationTtl: 3000 }); // Cache for 50 minutes
  } catch (e) {
    console.error("Failed to write Salesforce token cache to KV:", e);
  }

  return authData;
}

async function clearSalesforceTokenCache(env: Env): Promise<void> {
  try {
    await env.CRM_SESSIONS.delete('sf_oauth_cache');
  } catch (e) {
    console.error("Failed to clear Salesforce token cache:", e);
  }
}

async function checkSalesforceResponse(response: Response, defaultMessage: string, env: Env): Promise<void> {
  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 401 || errText.includes('INVALID_SESSION_ID') || errText.includes('Session expired')) {
      await clearSalesforceTokenCache(env);
    }
    throw new Error(`${defaultMessage}: [${response.status}] ${errText}`);
  }
}

async function fetchSalesforceLeadDetails(leadId: string, env: Env): Promise<any> {
  const query = `SELECT Id, FirstName, LastName, Company, Email, Phone, Status, Title, Website, Street, Description, CreatedDate FROM Lead WHERE Id = '${leadId}'`;
  const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);
  const data = await response.json() as { records: any[] };
  return data.records[0];
}

function formatLeadCard(lead: any, baseUrl: string): { text: string; inlineKeyboard: any } {
  const name = `${lead.FirstName || ''} ${lead.LastName}`.trim();
  const date = new Date(lead.CreatedDate).toLocaleDateString();
  
  let text = `👤 <b>${escapeHTML(name)}</b>\n` +
    `• <b>Company:</b> <i>${escapeHTML(lead.Company)}</i>\n` +
    `• <b>Status:</b> <code>${escapeHTML(lead.Status)}</code>\n`;

  if (lead.Title) {
    text += `• <b>Title:</b> ${escapeHTML(lead.Title)}\n`;
  }
  
  if (lead.Email) {
    text += `✉️ <b>Email:</b> <a href="${baseUrl}/email?to=${encodeURIComponent(lead.Email)}">${escapeHTML(lead.Email)}</a>\n`;
  } else {
    text += `✉️ <b>Email:</b> <i>N/A</i>\n`;
  }

  if (lead.Phone) {
    text += `📞 <b>Phone:</b> <a href="${baseUrl}/call?num=${encodeURIComponent(lead.Phone)}">${escapeHTML(lead.Phone)}</a>\n`;
  } else {
    text += `📞 <b>Phone:</b> <i>N/A</i>\n`;
  }

  if (lead.Website) {
    text += `🌐 <b>Website:</b> ${escapeHTML(lead.Website)}\n`;
  }
  if (lead.Street) {
    text += `📍 <b>Address:</b> ${escapeHTML(lead.Street)}\n`;
  }
  if (lead.Description) {
    text += `📝 <b>Description:</b> ${escapeHTML(lead.Description)}\n`;
  }

  text += `\n• <b>Created:</b> ${date}\n` +
    `• <b>ID:</b> <code>${lead.Id}</code>\n\n` +
    `💡 <i>Tip: Tap the phone/email text above to open instantly.</i>`;

  const inlineKeyboard: any = {
    inline_keyboard: [
      [
        { text: '🔄 Status', callback_data: `show_status_menu:${lead.Id}` },
        { text: '📝 Log Note', callback_data: `prompt_note:${lead.Id}` },
        { text: '✉️ AI Follow-up', callback_data: `draft_email:${lead.Id}` }
      ],
      [
        { text: '🗑️ Delete Lead', callback_data: `prompt_delete:${lead.Id}` }
      ]
    ]
  };

  return { text, inlineKeyboard };
}

async function saveSession(chatId: string, session: any, env: Env): Promise<void> {
  await env.CRM_SESSIONS.put(chatId, JSON.stringify(session), { expirationTtl: 1800 });
}

// Upstash Self-Healing Vector Database Helpers
async function getVectorDimension(env: Env): Promise<number> {
  try {
    const response = await fetch(`${env.UPSTASH_VECTOR_REST_URL}/info`, {
      headers: { 'Authorization': `Bearer ${env.UPSTASH_VECTOR_REST_TOKEN}` }
    });
    if (response.ok) {
      const data = await response.json() as { vectorDimension?: number };
      return data.vectorDimension || 768;
    }
  } catch (e) {
    console.error("Failed to fetch Upstash index dimension:", e);
  }
  return 768;
}

async function generateGeminiEmbedding(ai: GoogleGenAI, text: string, dimension: number): Promise<number[]> {
  let vector: number[] | undefined;
  try {
    const geminiEmbed = await ai.models.embedContent({
      model: 'gemini-embedding-2',
      contents: text,
      config: {
        outputDimensionality: Math.min(dimension, 768)
      }
    });
    vector = geminiEmbed.embeddings?.[0]?.values;
  } catch (err: any) {
    console.warn("gemini-embedding-2 failed, attempting fallback gemini-embedding-001. Error:", err.message);
    try {
      const geminiEmbedFallback = await ai.models.embedContent({
        model: 'gemini-embedding-001',
        contents: text
      });
      vector = geminiEmbedFallback.embeddings?.[0]?.values;
    } catch (fallbackErr: any) {
      throw new Error(`Failed to generate embedding vector from Gemini (both gemini-embedding-2 and gemini-embedding-001 failed: ${fallbackErr.message})`);
    }
  }

  if (!vector) {
    throw new Error('Failed to generate embedding vector from Gemini');
  }

  const actualDimension = vector.length;
  if (dimension > actualDimension) {
    const padding = new Array(dimension - actualDimension).fill(0);
    vector = vector.concat(padding);
  } else if (dimension < actualDimension) {
    vector = vector.slice(0, dimension);
  }

  return vector;
}

async function queryVectorDb(vectorDb: Index, ai: GoogleGenAI, cleanSearchQuery: string, env: Env): Promise<any[]> {
  try {
    return await vectorDb.query({
      data: cleanSearchQuery,
      topK: 1,
      includeMetadata: true
    });
  } catch (err: any) {
    const errMsg = err.message || '';
    if (errMsg.includes('embedding data') || errMsg.includes('embedding model') || errMsg.includes('not allowed')) {
      const dimension = await getVectorDimension(env);
      const vector = await generateGeminiEmbedding(ai, cleanSearchQuery, dimension);
      return await vectorDb.query({
        vector: vector,
        topK: 1,
        includeMetadata: true
      });
    }
    throw err;
  }
}

async function upsertVectorDb(vectorDb: Index, ai: GoogleGenAI, leadId: string, text: string, metadata: any, env: Env): Promise<void> {
  try {
    await vectorDb.upsert({
      id: leadId,
      data: text,
      metadata: metadata
    });
  } catch (err: any) {
    const errMsg = err.message || '';
    if (errMsg.includes('embedding data') || errMsg.includes('embedding model') || errMsg.includes('not allowed')) {
      const dimension = await getVectorDimension(env);
      const vector = await generateGeminiEmbedding(ai, text, dimension);
      await vectorDb.upsert({
        id: leadId,
        vector: vector,
        metadata: metadata
      });
    } else {
      throw err;
    }
  }
}

async function handleStatsCommand(chatId: string, env: Env): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  try {
    const statusQuery = `SELECT Status, COUNT(Id) cnt FROM Lead GROUP BY Status`;
    const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(statusQuery)}`);
    
    const todayQuery = `SELECT COUNT(Id) cnt FROM Lead WHERE CreatedDate = TODAY`;
    const responseToday = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(todayQuery)}`);

    const data = await response.json() as { records: { Status: string; cnt: number }[] };
    const dataToday = await responseToday.json() as { records: { cnt: number }[] };

    let total = 0;
    let statusBreakdown = '';
    data.records.forEach(r => {
      total += Number(r.cnt);
      statusBreakdown += `• <b>${escapeHTML(r.Status)}:</b> ${r.cnt}\n`;
    });

    const todayCount = dataToday.records[0]?.cnt || 0;

    const statsMsg = `📊 <b>Salesforce Lead Dashboard</b>\n\n` +
      `• <b>Total Leads:</b> ${total}\n` +
      `• <b>New Leads Today:</b> ${todayCount}\n\n` +
      `<b>Status Breakdown:</b>\n${statusBreakdown || 'None'}`;
      
    await sendTelegramMessage(chatId, statsMsg, env.TELEGRAM_BOT_TOKEN);
  } catch (err: any) {
    console.error(err);
    await sendTelegramMessage(chatId, `❌ <b>Failed to fetch stats:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function handleRecentCommand(chatId: string, env: Env, baseUrl: string): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  try {
    const query = `SELECT Id, FirstName, LastName, Company, CreatedDate FROM Lead ORDER BY CreatedDate DESC LIMIT 5`;
    const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);

    const data = await response.json() as { records: any[] };
    
    if (data.records.length === 0) {
      await sendTelegramMessage(chatId, `📭 No leads found in Salesforce.`, env.TELEGRAM_BOT_TOKEN);
      return;
    }

    let listMsg = `📅 <b>Recent 5 Salesforce Leads:</b>\n\n`;
    const inlineKeyboard: any = { inline_keyboard: [] };

    data.records.forEach((r, idx) => {
      const name = `${r.FirstName || ''} ${r.LastName}`.trim();
      const date = new Date(r.CreatedDate).toLocaleDateString();
      listMsg += `${idx + 1}. <b>${escapeHTML(name)}</b> - <i>${escapeHTML(r.Company)}</i> (${date})\n`;
      inlineKeyboard.inline_keyboard.push([
        { text: `${idx + 1}. 👤 ${name}`, callback_data: `view_lead:${r.Id}` }
      ]);
    });

    await sendTelegramMessage(chatId, listMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    console.error(err);
    await sendTelegramMessage(chatId, `❌ <b>Failed to fetch recent leads:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function handleSearchCommand(chatId: string, queryStr: string, env: Env, baseUrl: string): Promise<void> {
  if (!queryStr.trim()) {
    await sendTelegramMessage(chatId, `🔍 <b>Search Command</b>\nUsage: <code>/search &lt;query&gt;</code> (e.g. <code>/search Satya</code>)`, env.TELEGRAM_BOT_TOKEN);
    return;
  }

  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  try {
    const escaped = escapeSOQL(queryStr.trim());
    const query = `SELECT Id, FirstName, LastName, Company FROM Lead WHERE FirstName LIKE '%${escaped}%' OR LastName LIKE '%${escaped}%' OR Company LIKE '%${escaped}%' OR Email = '${escaped}' LIMIT 5`;
    const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);

    const data = await response.json() as { records: any[] };
    
    if (data.records.length === 0) {
      await sendTelegramMessage(chatId, `🔍 No matching Leads found for "<b>${escapeHTML(queryStr)}</b>".`, env.TELEGRAM_BOT_TOKEN);
      return;
    }

    let listMsg = `🔍 <b>Search Results for "<i>${escapeHTML(queryStr)}</i>" (Top 5):</b>\n\n`;
    const inlineKeyboard: any = { inline_keyboard: [] };

    data.records.forEach((r, idx) => {
      const name = `${r.FirstName || ''} ${r.LastName}`.trim();
      listMsg += `${idx + 1}. <b>${escapeHTML(name)}</b> - <i>${escapeHTML(r.Company)}</i>\n`;
      inlineKeyboard.inline_keyboard.push([
        { text: `${idx + 1}. 👤 ${name}`, callback_data: `view_lead:${r.Id}` }
      ]);
    });

    await sendTelegramMessage(chatId, listMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    console.error(err);
    await sendTelegramMessage(chatId, `❌ <b>Search failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function handleStartCommand(chatId: string, token: string): Promise<void> {
  try {
    await setTelegramCommands(token);
  } catch (err) {
    console.error("Failed to register commands:", err);
  }

  const welcomeMsg = `🤖 <b>Welcome to CRM Copilot!</b>\n` +
    `Your personal companion for Salesforce Lead management on the go.\n\n` +
    `💡 <b>How to Use:</b>\n` +
    `• <b>Create Lead:</b> Send a message (e.g., <i>"Add John Doe from Acme"</i>) or upload a <b>Business Card photo</b>.\n` +
    `• <b>Log Note:</b> Type <i>"Note for John Doe: wants details"</i>.\n` +
    `• <b>Update Field:</b> Type <i>"Update John Doe's email to john@acme.com"</i>.\n\n` +
    `⚙️ <b>Quick Commands:</b>\n` +
    `/recent — View 5 most recent leads\n` +
    `/search [query] — Search Salesforce leads\n` +
    `/status — View current active draft\n` +
    `/stats — CRM metrics dashboard\n` +
    `/cancel — Cancel the current action/reset state`;

  await sendTelegramMessage(chatId, welcomeMsg, token);
}

async function checkAndPromptLeadCreation(chatId: string, session: any, env: Env): Promise<void> {
  if (!session.entities.lastName) {
    session.state = 'AWAITING_LASTNAME';
    await saveSession(chatId, session, env);
    const inlineKeyboard = {
      inline_keyboard: [
        [{ text: '❌ Cancel Draft', callback_data: 'confirm_fuzzy_no' }]
      ]
    };
    await sendTelegramMessage(chatId, `I found the lead details, but I need their <b>Last Name</b>. Please type it below:`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
    return;
  }

  if (!session.entities.company) {
    session.state = 'AWAITING_COMPANY';
    await saveSession(chatId, session, env);
    const name = `${session.entities.firstName || ''} ${session.entities.lastName}`.trim();
    const inlineKeyboard = {
      inline_keyboard: [
        [{ text: '❌ Cancel Draft', callback_data: 'confirm_fuzzy_no' }]
      ]
    };
    await sendTelegramMessage(chatId, `Got name: <b>${escapeHTML(name)}</b>. What <b>Company</b> do they work for?`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
    return;
  }

  if (!session.entities.email && !session.hasAskedEmail) {
    session.state = 'AWAITING_EMAIL';
    await saveSession(chatId, session, env);
    const inlineKeyboard = {
      inline_keyboard: [
        [{ text: '⏭️ Skip Email', callback_data: 'skip_email' }]
      ]
    };
    await sendTelegramMessage(chatId, `Would you like to add an <b>Email Address</b>? (Or type it, or tap Skip)`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
    return;
  }

  if (!session.entities.phone && !session.hasAskedPhone) {
    session.state = 'AWAITING_PHONE';
    await saveSession(chatId, session, env);
    const inlineKeyboard = {
      inline_keyboard: [
        [{ text: '⏭️ Skip Phone', callback_data: 'skip_phone' }]
      ]
    };
    await sendTelegramMessage(chatId, `Would you like to add a <b>Phone Number</b>? (Or type it, or tap Skip)`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
    return;
  }

  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  const statusMsg = await sendTelegramMessage(chatId, `🔍 <b>Checking Salesforce for exact duplicates...</b>`, env.TELEGRAM_BOT_TOKEN);

  try {
    let soql = '';
    if (session.entities.email) {
      soql = `SELECT Id, FirstName, LastName, Company, Email FROM Lead WHERE Email = '${escapeSOQL(session.entities.email)}'`;
    } else {
      const nameParts: string[] = [];
      if (session.entities.firstName) {
        nameParts.push(`FirstName = '${escapeSOQL(session.entities.firstName)}'`);
      }
      nameParts.push(`LastName = '${escapeSOQL(session.entities.lastName)}'`);
      nameParts.push(`Company = '${escapeSOQL(session.entities.company)}'`);
      soql = `SELECT Id, FirstName, LastName, Company, Email FROM Lead WHERE ${nameParts.join(' AND ')}`;
    }
    const sfResponse = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(soql)}`);
    const sfData = await sfResponse.json() as { totalSize: number; records: { Id: string; FirstName?: string; LastName: string; Company: string; Email?: string }[] };
    
    if (sfData.totalSize > 0) {
      const record = sfData.records[0]!;
      const matchName = `${record.FirstName || ''} ${record.LastName}`.trim();
      const matchEmail = record.Email || 'No email';
      
      const blockMsg = `❌ <b>Exact Duplicate Found!</b>\n` +
        `An exact match already exists in Salesforce:\n` +
        `• <b>Name:</b> ${escapeHTML(matchName)}\n` +
        `• <b>Company:</b> ${escapeHTML(record.Company)}\n` +
        `• <b>Email:</b> ${escapeHTML(matchEmail)}\n` +
        `• <b>Lead ID:</b> <code>${record.Id}</code>\n\n` +
        `Lead creation aborted. Session cleared.`;
        
      await editTelegramMessage(chatId, statusMsg.result.message_id, blockMsg, env.TELEGRAM_BOT_TOKEN);
      await env.CRM_SESSIONS.delete(chatId);
      return;
    }

    await editTelegramMessage(chatId, statusMsg.result.message_id, `🧠 <b>Analyzing database for similar leads...</b>`, env.TELEGRAM_BOT_TOKEN);
    const vectorDb = new Index({
      url: env.UPSTASH_VECTOR_REST_URL,
      token: env.UPSTASH_VECTOR_REST_TOKEN,
    });

    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const fullName = `${session.entities.firstName || ''} ${session.entities.lastName}`.trim();
    const cleanSearchQuery = session.entities.email 
      ? `Email: ${session.entities.email}`
      : `Name: ${fullName} | Company: ${session.entities.company}`;

    const vectorResults = await queryVectorDb(vectorDb, ai, cleanSearchQuery, env);

    const firstResult = vectorResults[0];
    const threshold = parseFloat(env.SIMILARITY_THRESHOLD || '0.85');
    if (firstResult && firstResult.score > threshold) {
      // Check if lead actually exists in Salesforce
      const leadId = firstResult.id;
      const verifySoql = `SELECT Id FROM Lead WHERE Id = '${escapeSOQL(leadId)}'`;
      const verifyResponse = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(verifySoql)}`);
      const verifyData = await verifyResponse.json() as { totalSize: number };
      const exists = verifyData.totalSize > 0;

      if (!exists) {
        // Stale vector! Delete it asynchronously and ignore.
        try {
          await vectorDb.delete(leadId);
          console.log(`Pruned stale vector ID from DB: ${leadId}`);
        } catch (delErr) {
          console.error(`Failed to delete stale vector ${leadId}:`, delErr);
        }
      } else {
        const match = firstResult.metadata as { name?: string; company?: string } | undefined;
        if (match) {
          session.state = 'AWAITING_CONFIRMATION';
          await saveSession(chatId, session, env);

          const scorePct = Math.round(firstResult.score * 100);
          let fuzzyMsg = `⚠️ <b>Similar Lead Detected (${scorePct}% match):</b>\n` +
            `• <b>Existing:</b> ${escapeHTML(match.name || 'Unknown')} at <i>${escapeHTML(match.company || 'Unknown')}</i>\n\n` +
            `<b>Your Draft Lead:</b>\n` +
            `• <b>Name:</b> ${escapeHTML(fullName)}\n` +
            `• <b>Company:</b> ${escapeHTML(session.entities.company)}\n` +
            `• <b>Email:</b> ${escapeHTML(session.entities.email || 'N/A')}\n` +
            `• <b>Phone:</b> ${escapeHTML(session.entities.phone || 'N/A')}\n`;

          if (session.entities.title) {
            fuzzyMsg += `• <b>Title:</b> ${escapeHTML(session.entities.title)}\n`;
          }
          if (session.entities.website) {
            fuzzyMsg += `• <b>Website:</b> ${escapeHTML(session.entities.website)}\n`;
          }
          if (session.entities.address) {
            fuzzyMsg += `• <b>Address:</b> ${escapeHTML(session.entities.address)}\n`;
          }
          if (session.entities.description) {
            fuzzyMsg += `• <b>Description:</b> ${escapeHTML(session.entities.description)}\n`;
          }

          fuzzyMsg += `\nDo you still want to create this new Lead?`;

          const inlineKeyboard = {
            inline_keyboard: [
              [
                { text: '✅ Yes, Create Lead', callback_data: 'confirm_fuzzy_yes' },
                { text: '❌ No, Cancel', callback_data: 'confirm_fuzzy_no' }
              ]
            ]
          };

          await editTelegramMessage(chatId, statusMsg.result.message_id, fuzzyMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
          return;
        }
      }
    }

    session.state = 'AWAITING_CONFIRMATION';
    await saveSession(chatId, session, env);

    let draftMsg = `👤 <b>Draft Lead Details:</b>\n` +
      `• <b>First Name:</b> ${escapeHTML(session.entities.firstName || 'N/A')}\n` +
      `• <b>Last Name:</b> ${escapeHTML(session.entities.lastName)}\n` +
      `• <b>Company:</b> ${escapeHTML(session.entities.company)}\n` +
      `• <b>Email:</b> ${escapeHTML(session.entities.email || 'N/A')}\n` +
      `• <b>Phone:</b> ${escapeHTML(session.entities.phone || 'N/A')}\n`;

    if (session.entities.title) {
      draftMsg += `• <b>Title:</b> ${escapeHTML(session.entities.title)}\n`;
    }
    if (session.entities.website) {
      draftMsg += `• <b>Website:</b> ${escapeHTML(session.entities.website)}\n`;
    }
    if (session.entities.address) {
      draftMsg += `• <b>Address:</b> ${escapeHTML(session.entities.address)}\n`;
    }
    if (session.entities.description) {
      draftMsg += `• <b>Description:</b> ${escapeHTML(session.entities.description)}\n`;
    }

    draftMsg += `\nDo you want to create this Lead in Salesforce?`;

    const inlineKeyboard = {
      inline_keyboard: [
        [
          { text: '✅ Create Lead', callback_data: 'confirm_create_yes' },
          { text: '❌ Cancel', callback_data: 'confirm_create_no' }
        ]
      ]
    };

    await editTelegramMessage(chatId, statusMsg.result.message_id, draftMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, statusMsg.result.message_id, `❌ <b>Lead Creation Check Failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function createSalesforceLead(chatId: string, messageId: number, session: any, env: Env): Promise<void> {
  await editTelegramMessage(chatId, messageId, `✍️ <b>Creating new Lead in Salesforce CRM...</b>`, env.TELEGRAM_BOT_TOKEN);
  try {
    const leadBody: any = {
      FirstName: session.entities.firstName || '',
      LastName: session.entities.lastName,
      Company: session.entities.company,
      Email: session.entities.email || '',
      Phone: session.entities.phone || '',
      Status: 'New'
    };

    if (session.entities.title) {
      leadBody.Title = session.entities.title;
    }
    if (session.entities.website) {
      leadBody.Website = session.entities.website;
    }
    if (session.entities.address) {
      leadBody.Street = session.entities.address;
    }
    if (session.entities.description) {
      leadBody.Description = session.entities.description;
    }

    const createResponse = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/sobjects/Lead`, {
      method: 'POST',
      body: JSON.stringify(leadBody)
    });

    const createResult = await createResponse.json() as { success: boolean; id?: string; errors?: any[] };

    if (!createResult.success || !createResult.id) {
      const errorDetails = JSON.stringify(createResult.errors || createResult);
      throw new Error(`Salesforce insertion failed: ${errorDetails}`);
    }

    const leadId = createResult.id;

    await editTelegramMessage(chatId, messageId, `📁 <b>Saving lead fingerprint to vector database...</b>`, env.TELEGRAM_BOT_TOKEN);
    const vectorDb = new Index({
      url: env.UPSTASH_VECTOR_REST_URL,
      token: env.UPSTASH_VECTOR_REST_TOKEN,
    });

    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const fullName = `${session.entities.firstName || ''} ${session.entities.lastName}`.trim();
    const vectorText = session.entities.email 
      ? `Email: ${session.entities.email}`
      : `Name: ${fullName} | Company: ${session.entities.company}`;
    try {
      await upsertVectorDb(
        vectorDb, 
        ai, 
        leadId, 
        vectorText, 
        { name: fullName, company: session.entities.company }, 
        env
      );
    } catch (vectorErr) {
      console.error("Vector upsert failed:", vectorErr);
    }

    await env.CRM_SESSIONS.delete(chatId);
    
    await editTelegramMessage(chatId, messageId, `✅ <b>Lead successfully created in Salesforce!</b>\n• <b>ID:</b> <code>${leadId}</code>`, env.TELEGRAM_BOT_TOKEN);

    if (session.entities.phone) {
      await sendTelegramContact(
        chatId,
        session.entities.firstName || '',
        session.entities.lastName,
        session.entities.phone,
        env.TELEGRAM_BOT_TOKEN
      );
    }
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, messageId, `❌ <b>Failed to create Lead:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function executeLogNote(chatId: string, messageId: number, session: any, env: Env): Promise<void> {
  await editTelegramMessage(chatId, messageId, `🔍 <b>Searching Salesforce for Lead: "${escapeHTML(session.leadNameQuery)}"...</b>`, env.TELEGRAM_BOT_TOKEN);
  try {
    const escaped = escapeSOQL(session.leadNameQuery);
    const query = `SELECT Id, FirstName, LastName, Company, Email FROM Lead WHERE FirstName LIKE '%${escaped}%' OR LastName LIKE '%${escaped}%' OR Company LIKE '%${escaped}%' OR Email = '${escaped}' LIMIT 5`;
    const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);

    const data = await response.json() as { records: { Id: string; FirstName?: string; LastName: string; Company: string; Email?: string }[] };

    if (data.records.length === 0) {
      await editTelegramMessage(chatId, messageId, `❌ <b>Failed to log note:</b> Lead "<i>${escapeHTML(session.leadNameQuery)}</i>" not found in Salesforce.`, env.TELEGRAM_BOT_TOKEN);
      await env.CRM_SESSIONS.delete(chatId);
      return;
    }

    if (data.records.length === 1) {
      const lead = data.records[0]!;
      await editTelegramMessage(chatId, messageId, `✍️ <b>Logging activity note in Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);

      await createSalesforceTask(lead.Id, "Telegram Interaction Note", session.noteContent, env);

      const leadName = `${lead.FirstName || ''} ${lead.LastName}`.trim();
      await editTelegramMessage(chatId, messageId, `✅ <b>Note successfully logged under Lead:</b> <b>${escapeHTML(leadName)}</b> (<i>${escapeHTML(lead.Company)}</i>)!`, env.TELEGRAM_BOT_TOKEN);
      await env.CRM_SESSIONS.delete(chatId);
      return;
    }

    session.state = 'AWAITING_NOTE_CONFIRMATION';
    session.tempLeads = data.records.map(r => ({ id: r.Id, name: `${r.FirstName || ''} ${r.LastName}`.trim(), company: r.Company }));
    await saveSession(chatId, session, env);

    const inlineKeyboard = {
      inline_keyboard: [
        ...session.tempLeads.map((l: any, idx: number) => [
          { text: `👤 ${l.name} (${l.company})`, callback_data: `select_note_lead:${idx}` }
        ]),
        [{ text: '❌ Cancel', callback_data: 'confirm_note_no' }]
      ]
    };

    await editTelegramMessage(chatId, messageId, `🔍 Multiple Leads matched "<b>${escapeHTML(session.leadNameQuery)}</b>". Please select the correct one:`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, messageId, `❌ <b>Note logging failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function createSalesforceTask(leadId: string, subject: string, description: string, env: Env): Promise<void> {
  const body = {
    WhoId: leadId,
    Subject: subject,
    Description: description,
    Status: 'Completed',
    Priority: 'Normal'
  };

  await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/sobjects/Task`, {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

async function executeLeadUpdate(chatId: string, messageId: number, session: any, env: Env): Promise<void> {
  await editTelegramMessage(chatId, messageId, `🔍 <b>Searching Salesforce for Lead: "${escapeHTML(session.leadNameQuery)}"...</b>`, env.TELEGRAM_BOT_TOKEN);
  try {
    const escaped = escapeSOQL(session.leadNameQuery);
    const query = `SELECT Id, FirstName, LastName, Company, Email FROM Lead WHERE FirstName LIKE '%${escaped}%' OR LastName LIKE '%${escaped}%' OR Company LIKE '%${escaped}%' OR Email = '${escaped}' LIMIT 5`;
    const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);

    const data = await response.json() as { records: { Id: string; FirstName?: string; LastName: string; Company: string; Email?: string }[] };

    if (data.records.length === 0) {
      await editTelegramMessage(chatId, messageId, `❌ <b>Failed to update:</b> Lead "<i>${escapeHTML(session.leadNameQuery)}</i>" not found in Salesforce.`, env.TELEGRAM_BOT_TOKEN);
      await env.CRM_SESSIONS.delete(chatId);
      return;
    }

    if (data.records.length === 1) {
      const lead = data.records[0]!;
      await editTelegramMessage(chatId, messageId, `✍️ <b>Updating lead fields in Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);

      await updateSalesforceLeadFields(lead.Id, session.updates, env);

      const leadName = `${lead.FirstName || ''} ${lead.LastName}`.trim();
      
      let updateReport = '';
      if (session.updates.email) updateReport += `• <b>Email:</b> ${escapeHTML(session.updates.email)}\n`;
      if (session.updates.phone) updateReport += `• <b>Phone:</b> ${escapeHTML(session.updates.phone)}\n`;
      if (session.updates.company) updateReport += `• <b>Company:</b> ${escapeHTML(session.updates.company)}\n`;
      if (session.updates.status) updateReport += `• <b>Status:</b> ${escapeHTML(session.updates.status)}\n`;

      await editTelegramMessage(
        chatId, 
        messageId, 
        `✅ <b>Lead updated successfully!</b>\n` +
        `• <b>Lead:</b> ${escapeHTML(leadName)} (${escapeHTML(lead.Company)})\n` +
        `<b>Applied Updates:</b>\n${updateReport}`,
        env.TELEGRAM_BOT_TOKEN
      );
      await env.CRM_SESSIONS.delete(chatId);
      return;
    }

    session.state = 'AWAITING_UPDATE_CONFIRMATION';
    session.tempLeads = data.records.map(r => ({ id: r.Id, name: `${r.FirstName || ''} ${r.LastName}`.trim(), company: r.Company }));
    await saveSession(chatId, session, env);

    const inlineKeyboard = {
      inline_keyboard: [
        ...session.tempLeads.map((l: any, idx: number) => [
          { text: `👤 ${l.name} (${l.company})`, callback_data: `select_update_lead:${idx}` }
        ]),
        [{ text: '❌ Cancel', callback_data: 'confirm_update_no' }]
      ]
    };

    await editTelegramMessage(chatId, messageId, `🔍 Multiple Leads matched "<b>${escapeHTML(session.leadNameQuery)}</b>". Please select the correct one:`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, messageId, `❌ <b>Lead update failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

async function updateSalesforceLeadFields(leadId: string, updates: any, env: Env): Promise<void> {
  const body: any = {};
  if (updates.email) body.Email = updates.email;
  if (updates.phone) body.Phone = updates.phone;
  if (updates.company) body.Company = updates.company;
  if (updates.status) body.Status = updates.status;

  await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/sobjects/Lead/${leadId}`, {
    method: 'PATCH',
    body: JSON.stringify(body)
  });
}

async function handlePhotoUpload(chatId: string, photoArray: any[], ai: GoogleGenAI, env: Env): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  const statusMsg = await sendTelegramMessage(chatId, `📥 <b>Downloading image...</b>`, env.TELEGRAM_BOT_TOKEN);
  
  try {
    const largestPhoto = photoArray[photoArray.length - 1];
    const fileId = largestPhoto.file_id;
    
    const fileResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`);
    const fileData = await fileResponse.json() as { ok: boolean; result?: { file_path: string } };
    if (!fileData.ok || !fileData.result) {
      throw new Error('Failed to retrieve photo path from Telegram.');
    }
    
    await editTelegramMessage(chatId, statusMsg.result.message_id, `🔍 <b>Analyzing business card with Gemini...</b>`, env.TELEGRAM_BOT_TOKEN);
    const imgResponse = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fileData.result.file_path}`);
    if (!imgResponse.ok) {
      throw new Error('Failed to download photo file.');
    }
    const base64Data = Buffer.from(await imgResponse.arrayBuffer()).toString('base64');

    const ocrPrompt = `
      Analyze this business card image. Extract the following lead details:
      - firstName (If a full name is given, split it. Keep empty if not present)
      - lastName (Last/family name. Required if possible. Keep empty if not present)
      - company (Company name they work for. Keep empty if not present)
      - email (Email address. Keep empty if not present)
      - phone (Phone number. Keep empty if not present)
      - title (Job title or designation. Keep empty if not present)
      - website (Company website or URL. Keep empty if not present)
      - address (Complete physical or mailing address. Keep empty if not present)
      - description (Any other notable information like tags, certification details, list of services, or context. Keep empty if not present)
      
      Respond in JSON matching the exact schema:
      {
        "firstName": "string or null",
        "lastName": "string or null",
        "company": "string or null",
        "email": "string or null",
        "phone": "string or null",
        "title": "string or null",
        "website": "string or null",
        "address": "string or null",
        "description": "string or null"
      }
    `;

    const geminiText = await generateGeminiContentDirect(
      env.GEMINI_API_KEY,
      env.GEMINI_MODEL || GEMINI_MODEL,
      [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: base64Data,
                mimeType: 'image/jpeg'
              }
            },
            {
              text: ocrPrompt
            }
          ]
        }
      ],
      'application/json'
    );

    const extracted = parseGeminiJson(geminiText);
    
    const session = {
      state: 'IDLE',
      entities: {
        firstName: extracted.firstName || '',
        lastName: extracted.lastName || '',
        company: extracted.company || '',
        email: extracted.email || '',
        phone: extracted.phone || '',
        title: extracted.title || '',
        website: extracted.website || '',
        address: extracted.address || '',
        description: extracted.description || ''
      },
      hasAskedEmail: false,
      hasAskedPhone: false
    };

    await saveSession(chatId, session, env);
    await editTelegramMessage(chatId, statusMsg.result.message_id, `✅ <b>Business Card parsed successfully!</b>`, env.TELEGRAM_BOT_TOKEN);
    
    await checkAndPromptLeadCreation(chatId, session, env);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, statusMsg.result.message_id, `❌ <b>Failed to scan business card:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

function buildRedirectHtml(redirectUrl: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Opening App...</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #0f172a;
      color: #f1f5f9;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
    }
    .spinner {
      border: 4px solid rgba(255, 255, 255, 0.1);
      width: 36px;
      height: 36px;
      border-radius: 50%;
      border-left-color: #38bdf8;
      animation: spin 1s linear infinite;
      margin-bottom: 20px;
    }
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    h1 {
      font-size: 20px;
      margin: 0 0 10px 0;
      font-weight: 600;
    }
    p {
      font-size: 14px;
      color: #94a3b8;
      margin: 0;
    }
  </style>
</head>
<body>
  <div class="spinner"></div>
  <h1>Opening App...</h1>
  <p>You can close this window now.</p>
  <script>
    window.location.href = ${JSON.stringify(redirectUrl)};
  </script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestUrl = new URL(request.url);
    const baseUrl = `${requestUrl.protocol}//${requestUrl.host}`;

    if (request.method === 'GET') {
      if (requestUrl.pathname === '/call') {
        const number = requestUrl.searchParams.get('num');
        if (number) {
          const html = buildRedirectHtml(`tel:${number}`);
          return new Response(html, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
      }
      if (requestUrl.pathname === '/email') {
        const email = requestUrl.searchParams.get('to');
        const draftId = requestUrl.searchParams.get('id');
        
        if (draftId) {
          const draftRaw = await env.CRM_SESSIONS.get(draftId);
          if (draftRaw) {
            const draft = JSON.parse(draftRaw);
            const mailtoUrl = `mailto:${draft.to}?subject=${encodeURIComponent(draft.subject)}&body=${encodeURIComponent(draft.body)}`;
            const html = buildRedirectHtml(mailtoUrl);
            return new Response(html, {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
          }
        }
        
        if (email) {
          const html = buildRedirectHtml(`mailto:${email}`);
          return new Response(html, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
      }
      return new Response('Not Found', { status: 404 });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    if (env.TELEGRAM_SECRET_TOKEN) {
      const incomingToken = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (incomingToken !== env.TELEGRAM_SECRET_TOKEN) {
        console.warn("Unauthorized webhook request: secret token mismatch");
        return new Response('Unauthorized', { status: 403 });
      }
    }

    try {
      const payload: any = await request.json();

      // Security authorization check
      if (!isUserAuthorized(payload, env)) {
        console.warn("Unauthorized access attempt from user:", JSON.stringify(payload.message?.from || payload.callback_query?.from));
        return new Response('Unauthorized', { status: 200 });
      }

      // 1. Handle Callback Queries (Inline keyboard interactions)
      if (payload.callback_query) {
        const callbackQuery = payload.callback_query;
        const chatId = callbackQuery.message.chat.id.toString();
        const data = callbackQuery.data;
        const messageId = callbackQuery.message.message_id;
        const callbackQueryId = callbackQuery.id;

        await answerTelegramCallbackQuery(callbackQueryId, env.TELEGRAM_BOT_TOKEN);

        // A. Handle session-free Lead Card callbacks (Status menus, Status update sets, card refresh, email templates)
        if (data.startsWith('show_status_menu:')) {
          const leadId = data.split(':')[1]!;
          const inlineKeyboard = {
            inline_keyboard: [
              [
                { text: '🆕 New', callback_data: `set_status:${leadId}:New` },
                { text: '⚙️ Working', callback_data: `set_status:${leadId}:Working` }
              ],
              [
                { text: '💬 Engaged', callback_data: `set_status:${leadId}:Engaged` },
                { text: '✅ Qualified', callback_data: `set_status:${leadId}:Qualified` }
              ],
              [
                { text: '❌ Disqualified', callback_data: `set_status:${leadId}:Disqualified` }
              ],
              [
                { text: '⬅️ Back', callback_data: `refresh_lead_card:${leadId}` }
              ]
            ]
          };
          await editTelegramMessage(chatId, messageId, `🔄 <b>Select new status for Lead:</b>`, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('set_status:')) {
          const parts = data.split(':');
          const leadId = parts[1]!;
          const status = parts[2]!;
          await editTelegramMessage(chatId, messageId, `⚙️ <b>Updating lead status to "${escapeHTML(status)}"...</b>`, env.TELEGRAM_BOT_TOKEN);
          try {
            await updateSalesforceLeadFields(leadId, { status }, env);
            
            const lead = await fetchSalesforceLeadDetails(leadId, env);
            const { text: cardMsg, inlineKeyboard } = formatLeadCard(lead, baseUrl);
            
            const updatedCardMsg = cardMsg.replace(
              `<code>${escapeHTML(lead.Status)}</code>`,
              `<code>${escapeHTML(lead.Status)}</code> (Updated!)`
            );

            await editTelegramMessage(chatId, messageId, updatedCardMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
          } catch (err: any) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Failed to update status:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('refresh_lead_card:')) {
          const leadId = data.split(':')[1]!;
          try {
            const lead = await fetchSalesforceLeadDetails(leadId, env);
            const { text: cardMsg, inlineKeyboard } = formatLeadCard(lead, baseUrl);

            await editTelegramMessage(chatId, messageId, cardMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
          } catch (err: any) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Failed to refresh card:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('view_lead:')) {
          const leadId = data.split(':')[1]!;
          try {
            const lead = await fetchSalesforceLeadDetails(leadId, env);
            const { text: cardMsg, inlineKeyboard } = formatLeadCard(lead, baseUrl);
            await sendTelegramMessage(chatId, cardMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
          } catch (err: any) {
            await sendTelegramMessage(chatId, `❌ <b>Failed to view lead details:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('draft_email:')) {
          const leadId = data.split(':')[1]!;
          const session = {
            state: 'AWAITING_EMAIL_INSTRUCTIONS',
            emailDraftLeadId: leadId
          };
          await saveSession(chatId, session, env);
          
          const inlineKeyboard = {
            inline_keyboard: [
              [{ text: '⏭️ Use Default Draft', callback_data: `execute_draft_default:${leadId}` }],
              [{ text: '❌ Cancel', callback_data: 'confirm_draft_instructions_cancel' }]
            ]
          };
          
          await sendTelegramMessage(
            chatId, 
            `💡 <b>AI Follow-up Customizer</b>\n\n` +
            `Please type any custom instructions or details you want to include in the email draft (e.g., <i>"ask for a call next Tuesday"</i>, <i>"keep it casual"</i>).\n\n` +
            `Or tap the button below to use the default template:`,
            env.TELEGRAM_BOT_TOKEN,
            inlineKeyboard
          );
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('execute_draft_default:')) {
          const leadId = data.split(':')[1]!;
          await editTelegramMessage(chatId, messageId, `⚙️ <b>Generating default draft...</b>`, env.TELEGRAM_BOT_TOKEN);
          await env.CRM_SESSIONS.delete(chatId);
          await executeEmailDraft(chatId, leadId, null, env, baseUrl);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_draft_instructions_cancel') {
          await env.CRM_SESSIONS.delete(chatId);
          await editTelegramMessage(chatId, messageId, `❌ <b>Draft generation cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('prompt_note:')) {
          const leadId = data.split(':')[1]!;
          const session = {
            state: 'AWAITING_NOTE_TEXT',
            noteLeadId: leadId
          };
          await saveSession(chatId, session, env);
          
          const inlineKeyboard = {
            inline_keyboard: [
              [{ text: '❌ Cancel', callback_data: 'confirm_note_instructions_cancel' }]
            ]
          };
          
          await sendTelegramMessage(
            chatId, 
            `📝 <b>Log Activity Note</b>\n\n` +
            `Please type the note content you want to log for this Lead (e.g., <i>"Met at conference, very interested in our premium plans"</i>):`,
            env.TELEGRAM_BOT_TOKEN,
            inlineKeyboard
          );
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_note_instructions_cancel') {
          await env.CRM_SESSIONS.delete(chatId);
          await editTelegramMessage(chatId, messageId, `❌ <b>Note logging cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('prompt_delete:')) {
          const leadId = data.split(':')[1]!;
          const inlineKeyboard = {
            inline_keyboard: [
              [
                { text: '🗑️ Yes, Delete Lead', callback_data: `execute_delete:${leadId}` },
                { text: '❌ No, Cancel', callback_data: `confirm_delete_cancel:${leadId}` }
              ]
            ]
          };
          
          await editTelegramMessage(
            chatId,
            messageId,
            `🗑️ <b>Delete Lead Confirmation</b>\n\n` +
            `Are you sure you want to permanently delete this Lead from Salesforce? This action cannot be undone.`,
            env.TELEGRAM_BOT_TOKEN,
            inlineKeyboard
          );
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('confirm_delete_cancel:')) {
          const leadId = data.split(':')[1]!;
          try {
            const lead = await fetchSalesforceLeadDetails(leadId, env);
            const { text: cardMsg, inlineKeyboard } = formatLeadCard(lead, baseUrl);
            await editTelegramMessage(chatId, messageId, cardMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
          } catch (err: any) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Failed to refresh card:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('execute_delete:')) {
          const leadId = data.split(':')[1]!;
          await editTelegramMessage(chatId, messageId, `⚙️ <b>Deleting lead from Salesforce CRM...</b>`, env.TELEGRAM_BOT_TOKEN);
          try {
            await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/sobjects/Lead/${leadId}`, {
              method: 'DELETE'
            });
            
            await editTelegramMessage(chatId, messageId, `🗄️ <b>Pruning lead fingerprint from similarity cache...</b>`, env.TELEGRAM_BOT_TOKEN);
            try {
              const vectorDb = new Index({
                url: env.UPSTASH_VECTOR_REST_URL,
                token: env.UPSTASH_VECTOR_REST_TOKEN,
              });
              await vectorDb.delete(leadId);
            } catch (vErr) {
              console.error("Failed to delete from Upstash Vector DB during delete operation:", vErr);
            }
            
            await editTelegramMessage(chatId, messageId, `✅ <b>Lead successfully deleted from Salesforce and similarity search cache.</b>`, env.TELEGRAM_BOT_TOKEN);
          } catch (err: any) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Failed to delete Lead:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        // B. Handle session-dependent callbacks (Lead confirmations, Note/Update confirmations)
        const sessionRaw = await env.CRM_SESSIONS.get(chatId);
        if (!sessionRaw) {
          await editTelegramMessage(chatId, messageId, `❌ <b>Session expired or not found.</b> Please start over.`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }
        const session = JSON.parse(sessionRaw);

        if (data === 'skip_email') {
          session.state = 'IDLE';
          session.hasAskedEmail = true;
          await saveSession(chatId, session, env);
          await editTelegramMessage(chatId, messageId, `⏭️ <b>Email address skipped.</b>`, env.TELEGRAM_BOT_TOKEN);
          await checkAndPromptLeadCreation(chatId, session, env);
          return new Response('OK', { status: 200 });
        }

        if (data === 'skip_phone') {
          session.state = 'IDLE';
          session.hasAskedPhone = true;
          await saveSession(chatId, session, env);
          await editTelegramMessage(chatId, messageId, `⏭️ <b>Phone number skipped.</b>`, env.TELEGRAM_BOT_TOKEN);
          await checkAndPromptLeadCreation(chatId, session, env);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_create_no' || data === 'confirm_fuzzy_no' || data === 'confirm_note_no' || data === 'confirm_update_no') {
          await env.CRM_SESSIONS.delete(chatId);
          await editTelegramMessage(chatId, messageId, `❌ <b>Action cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_create_yes' || data === 'confirm_fuzzy_yes') {
          await createSalesforceLead(chatId, messageId, session, env);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_note_yes') {
          await executeLogNote(chatId, messageId, session, env);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_update_yes') {
          await executeLeadUpdate(chatId, messageId, session, env);
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('select_note_lead:')) {
          const idx = parseInt(data.split(':')[1]!);
          const lead = session.tempLeads[idx];
          if (!lead) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Error:</b> Invalid lead selection.`, env.TELEGRAM_BOT_TOKEN);
            return new Response('OK', { status: 200 });
          }
          await editTelegramMessage(chatId, messageId, `✍️ <b>Logging activity note in Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);
          try {
            await createSalesforceTask(lead.id, "Telegram Interaction Note", session.noteContent, env);
            await editTelegramMessage(chatId, messageId, `✅ <b>Note successfully logged under Lead:</b> <b>${escapeHTML(lead.name)}</b> (<i>${escapeHTML(lead.company)}</i>)!`, env.TELEGRAM_BOT_TOKEN);
            await env.CRM_SESSIONS.delete(chatId);
          } catch (err: any) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Note logging failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('select_update_lead:')) {
          const idx = parseInt(data.split(':')[1]!);
          const lead = session.tempLeads[idx];
          if (!lead) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Error:</b> Invalid lead selection.`, env.TELEGRAM_BOT_TOKEN);
            return new Response('OK', { status: 200 });
          }
          await editTelegramMessage(chatId, messageId, `✍️ <b>Updating lead fields in Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);
          try {
            await updateSalesforceLeadFields(lead.id, session.updates, env);
            
            let updateReport = '';
            if (session.updates.email) updateReport += `• <b>Email:</b> ${escapeHTML(session.updates.email)}\n`;
            if (session.updates.phone) updateReport += `• <b>Phone:</b> ${escapeHTML(session.updates.phone)}\n`;
            if (session.updates.company) updateReport += `• <b>Company:</b> ${escapeHTML(session.updates.company)}\n`;
            if (session.updates.status) updateReport += `• <b>Status:</b> ${escapeHTML(session.updates.status)}\n`;

            await editTelegramMessage(
              chatId, 
              messageId, 
              `✅ <b>Lead updated successfully!</b>\n` +
              `• <b>Lead:</b> ${escapeHTML(lead.name)} (${escapeHTML(lead.company)})\n` +
              `<b>Applied Updates:</b>\n${updateReport}`,
              env.TELEGRAM_BOT_TOKEN
            );
            await env.CRM_SESSIONS.delete(chatId);
          } catch (err: any) {
            await editTelegramMessage(chatId, messageId, `❌ <b>Lead update failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
          return new Response('OK', { status: 200 });
        }

        return new Response('OK', { status: 200 });
      }

      // 2. Handle standard Text & Photo uploads
      const message = payload.message;
      if (!message) {
        return new Response('OK', { status: 200 });
      }

      const chatId = message.chat.id.toString();
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

      // Multimodal processing (photo message)
      if (message.photo && message.photo.length > 0) {
        await handlePhotoUpload(chatId, message.photo, ai, env);
        return new Response('OK', { status: 200 });
      }

      if (!message.text) {
        return new Response('OK', { status: 200 });
      }

      let text = message.text.trim();
      const lowerText = text.toLowerCase();

      // Check for plain text shortcut keywords and convert them to internal slash commands
      if (!text.startsWith('/')) {
        if (lowerText === 'recent' || lowerText === 'recent leads') {
          text = '/recent';
        } else if (lowerText.startsWith('search ') || lowerText.startsWith('find ') || lowerText.startsWith('lookup ')) {
          const spaceIdx = text.indexOf(' ');
          const arg = text.substring(spaceIdx + 1).trim();
          text = `/search ${arg}`;
        } else if (lowerText === 'stats' || lowerText === 'dashboard' || lowerText === 'metrics') {
          text = '/stats';
        } else if (lowerText === 'cancel' || lowerText === 'clear') {
          text = '/cancel';
        } else if (lowerText === 'help' || lowerText === 'start') {
          text = '/start';
        }
      }

      // Direct Slash Commands Router
      if (text.startsWith('/')) {
        const cmdParts = text.split(' ');
        const command = cmdParts[0]!.toLowerCase();
        const arg = cmdParts.slice(1).join(' ');

        if (command === '/start' || command === '/help') {
          await handleStartCommand(chatId, env.TELEGRAM_BOT_TOKEN);
          await env.CRM_SESSIONS.delete(chatId);
        } else if (command === '/cancel' || command === '/clear') {
          await env.CRM_SESSIONS.delete(chatId);
          await sendTelegramMessage(chatId, `❌ <b>Action cancelled.</b> Any draft lead details or pending requests have been reset.`, env.TELEGRAM_BOT_TOKEN);
        } else if (command === '/status') {
          const sessionRaw = await env.CRM_SESSIONS.get(chatId);
          const session = sessionRaw ? JSON.parse(sessionRaw) : null;
          if (!session || (!session.entities && !session.leadNameQuery)) {
            await sendTelegramMessage(chatId, `📭 <b>No active draft.</b> Send me lead details or upload a business card to start.`, env.TELEGRAM_BOT_TOKEN);
          } else {
            let details = `📝 <b>Active Session Draft Status</b>\n` +
              `• <b>Current State:</b> <code>${session.state}</code>\n\n`;
            if (session.entities) {
              details += `<b>Draft Lead Details:</b>\n` +
                `• <b>First Name:</b> ${escapeHTML(session.entities.firstName || 'Not provided')}\n` +
                `• <b>Last Name:</b> ${escapeHTML(session.entities.lastName || 'Not provided')}\n` +
                `• <b>Company:</b> ${escapeHTML(session.entities.company || 'Not provided')}\n` +
                `• <b>Email:</b> ${escapeHTML(session.entities.email || 'Not provided')}\n` +
                `• <b>Phone:</b> ${escapeHTML(session.entities.phone || 'Not provided')}\n`;
              
              if (session.entities.title) {
                details += `• <b>Title:</b> ${escapeHTML(session.entities.title)}\n`;
              }
              if (session.entities.website) {
                details += `• <b>Website:</b> ${escapeHTML(session.entities.website)}\n`;
              }
              if (session.entities.address) {
                details += `• <b>Address:</b> ${escapeHTML(session.entities.address)}\n`;
              }
              if (session.entities.description) {
                details += `• <b>Description:</b> ${escapeHTML(session.entities.description)}\n`;
              }
            }
            if (session.leadNameQuery) {
              details += `• <b>Target Query:</b> ${escapeHTML(session.leadNameQuery)}\n`;
            }
            if (session.noteContent) {
              details += `• <b>Note Content:</b> <i>"${escapeHTML(session.noteContent)}"</i>\n`;
            }
            if (session.updates) {
              let updateReport = '';
              if (session.updates.email) updateReport += `  - Email: ${session.updates.email}\n`;
              if (session.updates.phone) updateReport += `  - Phone: ${session.updates.phone}\n`;
              if (session.updates.company) updateReport += `  - Company: ${session.updates.company}\n`;
              if (session.updates.status) updateReport += `  - Status: ${session.updates.status}\n`;
              details += `<b>Draft Updates:</b>\n${updateReport || 'None'}\n`;
            }
            details += `\nUse /cancel to clear this draft.`;
            await sendTelegramMessage(chatId, details, env.TELEGRAM_BOT_TOKEN);
          }
        } else if (command === '/search') {
          await handleSearchCommand(chatId, arg, env, baseUrl);
        } else if (command === '/recent') {
          await handleRecentCommand(chatId, env, baseUrl);
        } else if (command === '/stats') {
          await handleStatsCommand(chatId, env);
        } else if (command === '/models') {
          await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
          try {
            const listResponse = await ai.models.list();
            const names = listResponse.page?.map((m: any) => m.name).join('\n') || 'None';
            await sendTelegramMessage(chatId, `📋 <b>Available Models:</b>\n<pre>${escapeHTML(names)}</pre>`, env.TELEGRAM_BOT_TOKEN);
          } catch (e: any) {
            await sendTelegramMessage(chatId, `❌ Failed to list models: <i>${escapeHTML(e.message)}</i>`, env.TELEGRAM_BOT_TOKEN);
          }
        } else {
          await sendTelegramMessage(chatId, `❓ Unknown command. Use /help to see available commands.`, env.TELEGRAM_BOT_TOKEN);
        }
        return new Response('OK', { status: 200 });
      }

      // Fetch active session state
      const sessionRaw = await env.CRM_SESSIONS.get(chatId);
      let session = sessionRaw ? JSON.parse(sessionRaw) : { state: 'IDLE', entities: {} };

      // Conversational clarification states
      if (session.state === 'AWAITING_LASTNAME') {
        session.entities.lastName = text;
        session.state = 'IDLE';
        await checkAndPromptLeadCreation(chatId, session, env);
        return new Response('OK', { status: 200 });
      }

      if (session.state === 'AWAITING_COMPANY') {
        session.entities.company = text;
        session.state = 'IDLE';
        await checkAndPromptLeadCreation(chatId, session, env);
        return new Response('OK', { status: 200 });
      }

      if (session.state === 'AWAITING_EMAIL') {
        if (text.toLowerCase() !== '/skip' && text.toLowerCase() !== 'skip') {
          session.entities.email = text;
        }
        session.state = 'IDLE';
        session.hasAskedEmail = true;
        await checkAndPromptLeadCreation(chatId, session, env);
        return new Response('OK', { status: 200 });
      }

      if (session.state === 'AWAITING_PHONE') {
        if (text.toLowerCase() !== '/skip' && text.toLowerCase() !== 'skip') {
          session.entities.phone = text;
        }
        session.state = 'IDLE';
        session.hasAskedPhone = true;
        await checkAndPromptLeadCreation(chatId, session, env);
        return new Response('OK', { status: 200 });
      }

      if (session.state === 'AWAITING_EMAIL_INSTRUCTIONS') {
        const leadId = session.emailDraftLeadId;
        const customInstructions = text.trim();
        await env.CRM_SESSIONS.delete(chatId);
        
        if (customInstructions.toLowerCase() === '/skip' || customInstructions.toLowerCase() === 'skip') {
          await sendTelegramMessage(chatId, `⚙️ <b>Generating default draft...</b>`, env.TELEGRAM_BOT_TOKEN);
          await executeEmailDraft(chatId, leadId, null, env, baseUrl);
        } else if (customInstructions.toLowerCase() === '/cancel' || customInstructions.toLowerCase() === 'cancel') {
          await sendTelegramMessage(chatId, `❌ <b>Draft generation cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
        } else {
          await sendTelegramMessage(chatId, `⚙️ <b>Generating custom draft...</b>`, env.TELEGRAM_BOT_TOKEN);
          await executeEmailDraft(chatId, leadId, customInstructions, env, baseUrl);
        }
        return new Response('OK', { status: 200 });
      }

      if (session.state === 'AWAITING_NOTE_TEXT') {
        const leadId = session.noteLeadId;
        const noteContent = text.trim();
        await env.CRM_SESSIONS.delete(chatId);
        
        if (noteContent.toLowerCase() === '/cancel' || noteContent.toLowerCase() === 'cancel') {
          await sendTelegramMessage(chatId, `❌ <b>Note logging cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
        } else {
          const statusMsg = await sendTelegramMessage(chatId, `✍️ <b>Logging activity note in Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);
          try {
            await createSalesforceTask(leadId, "Telegram Interaction Note", noteContent, env);
            const lead = await fetchSalesforceLeadDetails(leadId, env);
            const leadName = `${lead.FirstName || ''} ${lead.LastName}`.trim();
            await editTelegramMessage(chatId, statusMsg.result.message_id, `✅ <b>Note successfully logged under Lead:</b> <b>${escapeHTML(leadName)}</b> (<i>${escapeHTML(lead.Company)}</i>)!`, env.TELEGRAM_BOT_TOKEN);
          } catch (err: any) {
            await editTelegramMessage(chatId, statusMsg.result.message_id, `❌ <b>Note logging failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
        }
        return new Response('OK', { status: 200 });
      }

      // Idle State: Classify Natural Language Intent
      await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);

      const systemPrompt = `
      You are an intelligent intent classifier and entity extractor for a Salesforce CRM Bot.
      Your goal is to parse the user's natural language input and determine their intent.

      Classify the input into one of these intents:
      1. CREATE_LEAD: The user wants to add/create a new contact or lead. This includes explicit instructions (e.g. "Add Satya Nadella from Microsoft", "Met John Doe") AND any raw inputs that are simply a person's name, email, or contact card (e.g. "James Bond", "Arthur Dent", "john@acme.com").
      2. LOG_NOTE: The user wants to log an activity note, meeting notes, or task notes to an existing lead (e.g., "Note for John Doe: wants demo next week", "Log note to Jane Smith: she will call us tomorrow").
      3. UPDATE_LEAD: The user wants to update an existing lead's fields (e.g., "Update Satya's email to satya@microsoft.com", "Change Jane Smith's company to Globex").
      4. OTHER: General conversation, greeting, start/help commands, or query requests (e.g., "hello", "who are you").

      For CREATE_LEAD, extract:
      - leadDetails: { firstName, lastName, company, email, phone, title, website, address, description } (all fields optional. If a simple name like "James Bond" is given, extract "James" as firstName, "Bond" as lastName, and leave other fields null. Do not guess).

      For LOG_NOTE, extract:
      - leadNameQuery: The name or email of the lead the note is for (e.g., "John Doe" or "Satya").
      - noteContent: The content of the note.

      For UPDATE_LEAD, extract:
      - leadNameQuery: The name or email of the lead to update.
      - updates: { email, phone, company, status } (extract only fields they explicitly requested to change).

      For OTHER, leave details empty.

      Provide output in JSON format matching this schema:
      {
        "intent": "CREATE_LEAD" | "LOG_NOTE" | "UPDATE_LEAD" | "OTHER",
        "confidence": "HIGH" | "LOW",
        "leadNameQuery": "string or null",
        "noteContent": "string or null",
        "updates": {
          "email": "string or null",
          "phone": "string or null",
          "company": "string or null",
          "status": "string or null"
        },
        "leadDetails": {
          "firstName": "string or null",
          "lastName": "string or null",
          "company": "string or null",
          "email": "string or null",
          "phone": "string or null",
          "title": "string or null",
          "website": "string or null",
          "address": "string or null",
          "description": "string or null"
        }
      }
      `;

      const prompt = `
      Analyze the user's natural language input: "${text}".
      Determine their intent and extract any structured parameters.
      `;

      let parsed: any = { intent: 'OTHER' };
      try {
        const geminiText = await generateGeminiContentDirect(
          env.GEMINI_API_KEY,
          env.GEMINI_MODEL || GEMINI_MODEL,
          [
            {
              role: 'user',
              parts: [
                { text: systemPrompt },
                { text: prompt }
              ]
            }
          ],
          'application/json'
        );
        parsed = parseGeminiJson(geminiText);
      } catch (parseErr: any) {
        console.error("Gemini Content/JSON Parse Error:", parseErr);
        const errMsg = parseErr?.message || '';
        if (
          errMsg.includes('Gemini') ||
          errMsg.includes('quota') ||
          errMsg.includes('rate limit') ||
          errMsg.includes('API key') ||
          errMsg.includes('fetch failed') ||
          errMsg.includes('RESOURCE_EXHAUSTED')
        ) {
          await sendTelegramMessage(chatId, `❌ <b>AI Classification Failed:</b>\n\n${toFriendlyError(parseErr)}`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }
      }

      if (parsed.intent === 'LOG_NOTE' && parsed.leadNameQuery && parsed.noteContent) {
        session.state = 'AWAITING_NOTE_CONFIRMATION';
        session.leadNameQuery = parsed.leadNameQuery;
        session.noteContent = parsed.noteContent;
        await saveSession(chatId, session, env);

        const confirmMsg = `📝 <b>Sensed Note Logging:</b>\n` +
          `• <b>For Lead:</b> <i>${escapeHTML(parsed.leadNameQuery)}</i>\n` +
          `• <b>Note Content:</b> <i>"${escapeHTML(parsed.noteContent)}"</i>\n\n` +
          `Do you want to log this note to Salesforce?`;

        const inlineKeyboard = {
          inline_keyboard: [
            [
              { text: '✅ Log Note', callback_data: 'confirm_note_yes' },
              { text: '❌ Cancel', callback_data: 'confirm_note_no' }
            ]
          ]
        };

        await sendTelegramMessage(chatId, confirmMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
        return new Response('OK', { status: 200 });
      }

      if (parsed.intent === 'UPDATE_LEAD' && parsed.leadNameQuery && parsed.updates && Object.keys(parsed.updates).some(k => parsed.updates[k])) {
        session.state = 'AWAITING_UPDATE_CONFIRMATION';
        session.leadNameQuery = parsed.leadNameQuery;
        session.updates = parsed.updates;
        await saveSession(chatId, session, env);

        let updateReport = '';
        if (parsed.updates.email) updateReport += `• <b>Email:</b> ${escapeHTML(parsed.updates.email)}\n`;
        if (parsed.updates.phone) updateReport += `• <b>Phone:</b> ${escapeHTML(parsed.updates.phone)}\n`;
        if (parsed.updates.company) updateReport += `• <b>Company:</b> ${escapeHTML(parsed.updates.company)}\n`;
        if (parsed.updates.status) updateReport += `• <b>Status:</b> ${escapeHTML(parsed.updates.status)}\n`;

        const confirmMsg = `🔄 <b>Sensed Lead Update:</b>\n` +
          `• <b>For Lead:</b> <i>${escapeHTML(parsed.leadNameQuery)}</i>\n` +
          `<b>Proposed Updates:</b>\n${updateReport}\n` +
          `Do you want to apply these updates in Salesforce?`;

        const inlineKeyboard = {
          inline_keyboard: [
            [
              { text: '✅ Update Lead', callback_data: 'confirm_update_yes' },
              { text: '❌ Cancel', callback_data: 'confirm_update_no' }
            ]
          ]
        };

        await sendTelegramMessage(chatId, confirmMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
        return new Response('OK', { status: 200 });
      }

      if (parsed.intent === 'CREATE_LEAD' && parsed.leadDetails) {
        session.entities = {
          firstName: parsed.leadDetails.firstName || '',
          lastName: parsed.leadDetails.lastName || '',
          company: parsed.leadDetails.company || '',
          email: parsed.leadDetails.email || '',
          phone: parsed.leadDetails.phone || '',
          title: parsed.leadDetails.title || '',
          website: parsed.leadDetails.website || '',
          address: parsed.leadDetails.address || '',
          description: parsed.leadDetails.description || ''
        };
        session.hasAskedEmail = false;
        session.hasAskedPhone = false;
        await checkAndPromptLeadCreation(chatId, session, env);
        return new Response('OK', { status: 200 });
      }

      // Default fallback: check if we extracted fields representing a creation draft anyway
      if (parsed.leadDetails && (parsed.leadDetails.lastName || parsed.leadDetails.company || parsed.leadDetails.email)) {
        session.entities = {
          firstName: parsed.leadDetails.firstName || '',
          lastName: parsed.leadDetails.lastName || '',
          company: parsed.leadDetails.company || '',
          email: parsed.leadDetails.email || '',
          phone: parsed.leadDetails.phone || '',
          title: parsed.leadDetails.title || '',
          website: parsed.leadDetails.website || '',
          address: parsed.leadDetails.address || '',
          description: parsed.leadDetails.description || ''
        };
        session.hasAskedEmail = false;
        session.hasAskedPhone = false;
        await checkAndPromptLeadCreation(chatId, session, env);
        return new Response('OK', { status: 200 });
      }

      // Conversation / Unrecognized greeting fallback
      await handleStartCommand(chatId, env.TELEGRAM_BOT_TOKEN);
      return new Response('OK', { status: 200 });
    } catch (err: any) {
      console.error(err);
      return new Response(err.message || 'Server Error', { status: 500 });
    }
  }
};
