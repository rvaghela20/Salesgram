import { Env, SF_API_VERSION } from './types';
import { 
  sendTelegramMessage, 
  editTelegramMessage, 
  sendTelegramChatAction, 
  sendTelegramContact, 
  escapeHTML 
} from './telegram';
import { syncLeadVectorToDb, executeCrmRagQuery, queryVectorDb } from './vector';
import { GoogleGenAI } from '@google/genai';
import { Index } from '@upstash/vector';

export function escapeSOQL(str: string): string {
  if (!str) return '';
  return str
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

export function extractErrorMessage(message: string): string {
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

export function toFriendlyError(err: any): string {
  const rawMessage = err?.message || String(err || '');
  const cleanMsg = extractErrorMessage(rawMessage);

  if (rawMessage.includes('RESOURCE_EXHAUSTED') || rawMessage.includes('quota') || rawMessage.includes('rate limit') || rawMessage.includes('429')) {
    return `⚠️ <b>AI Quota Limit Exceeded:</b> The Google Gemini AI service is currently rate-limited or out of free quota. Please wait a minute or two and try again.`;
  }
  if (rawMessage.includes('API_KEY_INVALID') || rawMessage.includes('API key not valid')) {
    return `🔑 <b>AI Configuration Error:</b> The Gemini API key is invalid or has expired. Please verify your environment variables.`;
  }
  if (rawMessage.includes('embedding model') || rawMessage.includes('embedding-2') || rawMessage.includes('embedding-001')) {
    return `🧠 <b>AI Embedding Error:</b> Failed to generate the similarity embedding for this lead. Check Gemini service availability.`;
  }
  if (rawMessage.includes('Salesforce login failed') || rawMessage.includes('invalid_grant') || rawMessage.includes('authentication failure')) {
    return `🔌 <b>Salesforce Login Failed:</b> Authentication with Salesforce CRM failed. Please verify the client ID, client secret, or login URL configured in the worker.`;
  }
  if (rawMessage.includes('DUPLICATES_DETECTED') || cleanMsg.includes('DUPLICATES_DETECTED') || cleanMsg.includes('Use one of these records')) {
    return `⚠️ <b>Salesforce Duplicate Detected:</b> A duplicate lead already exists in Salesforce matching this record.`;
  }
  if (rawMessage.includes('FIELD_CUSTOM_VALIDATION_EXCEPTION')) {
    return `🚫 <b>Salesforce Validation Failed:</b> A custom validation rule blocked this action:\n<i>${escapeHTML(cleanMsg.replace(/FIELD_CUSTOM_VALIDATION_EXCEPTION:\s*/g, ''))}</i>`;
  }
  if (rawMessage.includes('REQUIRED_FIELD_MISSING')) {
    return `📝 <b>Salesforce Missing Fields:</b> One or more required fields are missing in Salesforce:\n<i>${escapeHTML(cleanMsg.replace(/REQUIRED_FIELD_MISSING:\s*/g, ''))}</i>`;
  }
  if (rawMessage.includes('Upstash') || rawMessage.includes('UPSTASH_VECTOR')) {
    return `🗄️ <b>Database Error:</b> Failed to connect to or query the similarity search database. Please check your Upstash credentials.`;
  }
  if (rawMessage.toLowerCase().includes('fetch failed') || rawMessage.toLowerCase().includes('failed to fetch')) {
    return `🌐 <b>Network Connection Issue:</b> A network connection to external APIs (Salesforce, Gemini, or Upstash) timed out or failed. Please check connection status and retry.`;
  }
  if (rawMessage.includes('Salesforce') || rawMessage.includes('sobjects')) {
    return `❌ <b>Salesforce CRM Error:</b> ${escapeHTML(cleanMsg)}`;
  }
  return `❌ <b>Error:</b> ${escapeHTML(cleanMsg)}`;
}

export async function fetchSalesforceREST(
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

export async function getSalesforceClient(env: Env, forceRefresh = false): Promise<{ access_token: string; instance_url: string }> {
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
    await env.CRM_SESSIONS.put(cacheKey, JSON.stringify(authData), { expirationTtl: 3000 });
  } catch (e) {
    console.error("Failed to write Salesforce token cache to KV:", e);
  }

  return authData;
}

export async function clearSalesforceTokenCache(env: Env): Promise<void> {
  try {
    await env.CRM_SESSIONS.delete('sf_oauth_cache');
  } catch (e) {
    console.error("Failed to clear Salesforce token cache:", e);
  }
}

export async function checkSalesforceResponse(response: Response, defaultMessage: string, env: Env): Promise<void> {
  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 401 || errText.includes('INVALID_SESSION_ID') || errText.includes('Session expired')) {
      await clearSalesforceTokenCache(env);
    }
    throw new Error(`${defaultMessage}: [${response.status}] ${errText}`);
  }
}

export async function fetchSalesforceLeadDetails(leadId: string, env: Env): Promise<any> {
  const query = `SELECT Id, FirstName, LastName, Company, Email, Phone, Status, Title, Website, Street, Description, CreatedDate FROM Lead WHERE Id = '${leadId}'`;
  const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);
  const data = await response.json() as { records: any[] };
  return data.records[0];
}

export function formatLeadCard(lead: any, baseUrl: string): { text: string; inlineKeyboard: any } {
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
        { text: '🔄', callback_data: `show_status_menu:${lead.Id}` },
        { text: '📝', callback_data: `prompt_note:${lead.Id}` },
        { text: '✉️', callback_data: `draft_email:${lead.Id}` },
        { text: '🗑️', callback_data: `prompt_delete:${lead.Id}` }
      ]
    ]
  };

  return { text, inlineKeyboard };
}

export async function handleStatsCommand(chatId: string, env: Env): Promise<void> {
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

export async function handleRecentCommand(chatId: string, env: Env, baseUrl: string): Promise<void> {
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

export async function handleSearchCommand(chatId: string, queryStr: string, env: Env, baseUrl: string): Promise<void> {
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

export async function createSalesforceTask(leadId: string, subject: string, description: string, env: Env): Promise<void> {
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

export async function updateSalesforceLeadFields(leadId: string, updates: any, env: Env): Promise<void> {
  const body: any = {};
  if (updates.email !== undefined) body.Email = updates.email;
  if (updates.phone !== undefined) body.Phone = updates.phone;
  if (updates.company !== undefined) body.Company = updates.company;
  if (updates.status !== undefined) body.Status = updates.status;

  await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/sobjects/Lead/${leadId}`, {
    method: 'PATCH',
    body: JSON.stringify(body)
  });
}

export async function executeCrmQuery(chatId: string, sqlQuery: string, userText: string, env: Env, baseUrl: string): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  
  const queryClean = sqlQuery.trim();
  const lowerQuery = queryClean.toLowerCase();
  
  if (!lowerQuery.startsWith('select ')) {
    await sendTelegramMessage(chatId, `⚠️ <b>Security Alert:</b> Only SELECT queries are permitted. Action blocked.`, env.TELEGRAM_BOT_TOKEN);
    return;
  }
  
  const dangerousKeywords = ['insert ', 'update ', 'delete ', 'drop ', 'truncate ', 'alter ', 'upsert ', 'merge '];
  if (dangerousKeywords.some(keyword => lowerQuery.includes(keyword))) {
    await sendTelegramMessage(chatId, `⚠️ <b>Security Alert:</b> Destructive keywords are not permitted. Action blocked.`, env.TELEGRAM_BOT_TOKEN);
    return;
  }

  const queryMsg = await sendTelegramMessage(chatId, `🔍 <i>Running AI-generated query...</i>`, env.TELEGRAM_BOT_TOKEN);

  try {
    const response = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(queryClean)}`);
    const data = await response.json() as { totalSize: number; records: any[] };

    if (data.totalSize === 0) {
      await editTelegramMessage(chatId, queryMsg.result.message_id, `🔍 <i>No exact matches. Expanding search to notes and history...</i>`, env.TELEGRAM_BOT_TOKEN);
      await executeCrmRagQuery(chatId, userText, env);
      return;
    }

    let resultMsg = `📊 <b>Query Results (${data.totalSize} found):</b>\n\n`;
    const inlineKeyboard: any = { inline_keyboard: [] };

    data.records.forEach((r, idx) => {
      if (r.attributes && r.attributes.type === 'Lead') {
        const name = `${r.FirstName || ''} ${r.LastName}`.trim();
        resultMsg += `${idx + 1}. 👤 <b>${escapeHTML(name)}</b> - <i>${escapeHTML(r.Company || 'N/A')}</i> (Status: ${escapeHTML(r.Status || 'N/A')})\n`;
        inlineKeyboard.inline_keyboard.push([
          { text: `${idx + 1}. 👤 ${name}`, callback_data: `view_lead:${r.Id}` }
        ]);
      } else if (r.attributes && r.attributes.type === 'Task') {
        resultMsg += `${idx + 1}. 📝 <b>Subject:</b> ${escapeHTML(r.Subject)} - <i>Status: ${escapeHTML(r.Status || 'N/A')}</i>\n`;
        if (r.Description) {
          resultMsg += `   <i>"${escapeHTML(r.Description.substring(0, 100))}"</i>\n`;
        }
      } else {
        const name = r.Name || r.Subject || r.Id;
        resultMsg += `${idx + 1}. 📂 <b>${escapeHTML(name)}</b>\n`;
      }
    });

    await editTelegramMessage(chatId, queryMsg.result.message_id, resultMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, queryMsg.result.message_id, `❌ <b>Query execution failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

export async function createSalesforceLead(chatId: string, messageId: number, session: any, env: Env, bypassDuplicateCheck = false): Promise<void> {
  if (!bypassDuplicateCheck) {
    await editTelegramMessage(chatId, messageId, `🔍 <b>Checking for duplicate records...</b>`, env.TELEGRAM_BOT_TOKEN);
    
    // 1. Exact duplicate check using SOQL
    const email = session.entities.email?.trim();
    const firstName = session.entities.firstName?.trim();
    const lastName = session.entities.lastName?.trim();
    const company = session.entities.company?.trim();

    let query = '';
    if (email) {
      query = `SELECT Id, FirstName, LastName, Company FROM Lead WHERE Email = '${escapeSOQL(email)}' LIMIT 1`;
    } else if (firstName && lastName && company) {
      query = `SELECT Id, FirstName, LastName, Company FROM Lead WHERE FirstName = '${escapeSOQL(firstName)}' AND LastName = '${escapeSOQL(lastName)}' AND Company = '${escapeSOQL(company)}' LIMIT 1`;
    } else if (lastName && company) {
      query = `SELECT Id, FirstName, LastName, Company FROM Lead WHERE LastName = '${escapeSOQL(lastName)}' AND Company = '${escapeSOQL(company)}' LIMIT 1`;
    }

    if (query) {
      const checkResponse = await fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(query)}`);
      const checkData = await checkResponse.json() as { records: any[] };
      if (checkData.records && checkData.records.length > 0) {
        const matchedLead = checkData.records[0];
        const name = `${matchedLead.FirstName || ''} ${matchedLead.LastName}`.trim();
        const inlineKeyboard = {
          inline_keyboard: [
            [{ text: `👤 View Existing: ${name}`, callback_data: `view_lead:${matchedLead.Id}` }],
            [{ text: '❌ Cancel Creation', callback_data: 'confirm_create_no' }]
          ]
        };
        await editTelegramMessage(
          chatId,
          messageId,
          `⚠️ <b>Exact Duplicate Detected:</b>\n` +
          `A lead with this email or name already exists in Salesforce:\n` +
          `👤 <b>${escapeHTML(name)}</b> - <i>${escapeHTML(matchedLead.Company || 'N/A')}</i>\n` +
          `• ID: <code>${matchedLead.Id}</code>`,
          env.TELEGRAM_BOT_TOKEN,
          inlineKeyboard
        );
        return;
      }
    }

    // 2. Fuzzy / Semantic duplicate check using Upstash Vector DB
    const searchString = `Name: ${firstName || ''} ${lastName}\n` +
      `Company: ${company || 'N/A'}\n` +
      `Email: ${email || 'N/A'}`;

    try {
      const vectorDb = new Index({
        url: env.UPSTASH_VECTOR_REST_URL,
        token: env.UPSTASH_VECTOR_REST_TOKEN
      });
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
      const threshold = parseFloat(env.SIMILARITY_THRESHOLD || '0.85');

      const matches = await queryVectorDb(vectorDb, ai, searchString, env);
      if (matches && matches.length > 0) {
        const match = matches[0];
        const score = match.score || 0;
        if (score >= threshold) {
          const leadId = match.id;
          let leadExists = false;
          let matchedLead: any = null;
          try {
            matchedLead = await fetchSalesforceLeadDetails(leadId, env);
            if (matchedLead) leadExists = true;
          } catch (e) {
            console.warn(`Upstash match ${leadId} not found in Salesforce. It is stale. Deleting vector...`);
            try {
              await vectorDb.delete(leadId);
            } catch (delErr) {
              console.error("Failed to delete stale vector:", delErr);
            }
          }

          if (leadExists && matchedLead) {
            const matchedName = `${matchedLead.FirstName || ''} ${matchedLead.LastName}`.trim();
            const percentScore = Math.round(score * 100);
            const inlineKeyboard = {
              inline_keyboard: [
                [
                  { text: '✅ Create Anyway', callback_data: 'confirm_fuzzy_yes' },
                  { text: '❌ Cancel', callback_data: 'confirm_create_no' }
                ],
                [{ text: `👤 View Similar: ${matchedName}`, callback_data: `view_lead:${leadId}` }]
              ]
            };
            await editTelegramMessage(
              chatId,
              messageId,
              `⚠️ <b>Fuzzy Duplicate Warning:</b>\n` +
              `A similar lead already exists in Salesforce (Similarity: <b>${percentScore}%</b>):\n` +
              `👤 <b>${escapeHTML(matchedName)}</b> - <i>${escapeHTML(matchedLead.Company || 'N/A')}</i>\n\n` +
              `Do you still want to create this new lead?`,
              env.TELEGRAM_BOT_TOKEN,
              inlineKeyboard
            );
            return;
          }
        }
      }
    } catch (vErr) {
      console.warn("Fuzzy duplicate check failed, proceeding to lead creation anyway. Error:", vErr);
    }
  }

  await editTelegramMessage(chatId, messageId, `✍️ <b>Inserting new Lead into Salesforce...</b>`, env.TELEGRAM_BOT_TOKEN);

  try {
    const leadBody: any = {
      LastName: session.entities.lastName,
      Company: session.entities.company
    };

    if (session.entities.firstName) leadBody.FirstName = session.entities.firstName;
    if (session.entities.email) leadBody.Email = session.entities.email;
    if (session.entities.phone) leadBody.Phone = session.entities.phone;
    if (session.entities.title) leadBody.Title = session.entities.title;
    if (session.entities.website) leadBody.Website = session.entities.website;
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
    await syncLeadVectorToDb(leadId, env);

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

export async function executeLogNote(chatId: string, messageId: number, session: any, env: Env): Promise<void> {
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
      await syncLeadVectorToDb(lead.Id, env);

      const leadName = `${lead.FirstName || ''} ${lead.LastName}`.trim();
      await editTelegramMessage(chatId, messageId, `✅ <b>Note successfully logged under Lead:</b> <b>${escapeHTML(leadName)}</b> (<i>${escapeHTML(lead.Company)}</i>)!`, env.TELEGRAM_BOT_TOKEN);
      await env.CRM_SESSIONS.delete(chatId);
      return;
    }

    session.state = 'AWAITING_NOTE_CONFIRMATION';
    session.tempLeads = data.records.map(r => ({ id: r.Id, name: `${r.FirstName || ''} ${r.LastName}`.trim(), company: r.Company }));
    await env.CRM_SESSIONS.put(chatId, JSON.stringify(session), { expirationTtl: 1800 });

    const inlineKeyboard = {
      inline_keyboard: [
        ...session.tempLeads.map((l: any, idx: number) => [
          { text: `👤 ${l.name} (${l.company})`, callback_data: `select_note_lead:${idx}` }
        ]),
        [
          { text: '❌ Cancel', callback_data: 'confirm_note_no' }
        ]
      ]
    };

    await editTelegramMessage(
      chatId, 
      messageId, 
      `📝 <b>Multiple matching Leads found:</b>\n` +
      `Which Lead do you want to log this note to?\n\n` +
      `<b>Note Content:</b> <i>"${escapeHTML(session.noteContent)}"</i>`, 
      env.TELEGRAM_BOT_TOKEN, 
      inlineKeyboard
    );
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, messageId, `❌ <b>Note logging failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

export async function executeLeadUpdate(chatId: string, messageId: number, session: any, env: Env): Promise<void> {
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
      await syncLeadVectorToDb(lead.Id, env);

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
    await env.CRM_SESSIONS.put(chatId, JSON.stringify(session), { expirationTtl: 1800 });

    const inlineKeyboard = {
      inline_keyboard: [
        ...session.tempLeads.map((l: any, idx: number) => [
          { text: `👤 ${l.name} (${l.company})`, callback_data: `select_update_lead:${idx}` }
        ]),
        [
          { text: '❌ Cancel', callback_data: 'confirm_update_no' }
        ]
      ]
    };

    let updateReport = '';
    if (session.updates.email) updateReport += `  - Email: ${session.updates.email}\n`;
    if (session.updates.phone) updateReport += `  - Phone: ${session.updates.phone}\n`;
    if (session.updates.company) updateReport += `  - Company: ${session.updates.company}\n`;
    if (session.updates.status) updateReport += `  - Status: ${session.updates.status}\n`;

    await editTelegramMessage(
      chatId, 
      messageId, 
      `📝 <b>Multiple matching Leads found:</b>\n` +
      `Which Lead do you want to apply these updates to?\n\n` +
      `<b>Proposed Updates:</b>\n${updateReport}`, 
      env.TELEGRAM_BOT_TOKEN, 
      inlineKeyboard
    );
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, messageId, `❌ <b>Lead update failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}
