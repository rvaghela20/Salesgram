import { GoogleGenAI } from '@google/genai';
import { Env, SF_API_VERSION, GEMINI_MODEL } from './types';
import { 
  sendTelegramMessage, 
  editTelegramMessage, 
  sendTelegramChatAction, 
  setTelegramCommands, 
  answerTelegramCallbackQuery, 
  saveSession,
  escapeHTML 
} from './telegram';
import { 
  fetchSalesforceREST, 
  fetchSalesforceLeadDetails, 
  formatLeadCard, 
  handleStatsCommand, 
  handleRecentCommand, 
  handleSearchCommand, 
  createSalesforceLead, 
  executeLogNote, 
  executeLeadUpdate, 
  executeCrmQuery, 
  updateSalesforceLeadFields, 
  createSalesforceTask,
  toFriendlyError 
} from './salesforce';
import { 
  syncLeadVectorToDb 
} from './vector';
import { 
  parseGeminiJson, 
  generateGeminiContentDirect, 
  executeEmailDraft, 
  handleConversationalLeadCollection, 
  handlePhotoUpload, 
  handleVoiceUpload 
} from './gemini';
import { Index } from '@upstash/vector';

function isUserAuthorized(payload: any, env: Env): boolean {
  const allowedUsers = env.ALLOWED_TELEGRAM_USERS;
  if (!allowedUsers) return true; // public access if not set
  
  const allowedList = allowedUsers.split(',').map(u => u.trim().toLowerCase());
  
  const fromObj = payload.message?.from || payload.callback_query?.from;
  if (!fromObj) return false;
  
  const username = fromObj.username?.toLowerCase();
  const userId = fromObj.id?.toString();
  
  return (username && allowedList.includes(username)) || (userId && allowedList.includes(userId));
}

async function handleStartCommand(chatId: string, token: string): Promise<void> {
  try {
    await setTelegramCommands(token);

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
  } catch (err) {
    console.error("Failed to start handleStartCommand:", err);
  }
}

function buildRedirectHtml(redirectUrl: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Opening App...</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;700&display=swap" rel="stylesheet">
  <style>
    * {
      box-sizing: border-box;
    }
    body {
      font-family: 'Outfit', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at center, #1e1b4b 0%, #090514 100%);
      color: #f8fafc;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
      overflow: hidden;
    }
    .card {
      background: rgba(255, 255, 255, 0.03);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid rgba(255, 255, 255, 0.08);
      padding: 40px;
      border-radius: 24px;
      display: flex;
      flex-direction: column;
      align-items: center;
      max-width: 380px;
      width: 90%;
      text-align: center;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
      animation: fadeIn 0.8s cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .spinner-container {
      position: relative;
      width: 80px;
      height: 80px;
      margin-bottom: 24px;
    }
    .spinner-outer {
      box-sizing: border-box;
      position: absolute;
      width: 100%;
      height: 100%;
      border: 3px solid transparent;
      border-top-color: #6366f1;
      border-bottom-color: #8b5cf6;
      border-radius: 50%;
      animation: spin 1.2s cubic-bezier(0.5, 0, 0.5, 1) infinite;
    }
    .spinner-inner {
      box-sizing: border-box;
      position: absolute;
      top: 10px;
      left: 10px;
      width: 60px;
      height: 60px;
      border: 3px solid transparent;
      border-left-color: #ec4899;
      border-right-color: #f43f5e;
      border-radius: 50%;
      animation: spin-reverse 1s cubic-bezier(0.5, 0, 0.5, 1) infinite;
    }
    h1 {
      font-size: 24px;
      font-weight: 700;
      margin: 0 0 12px 0;
      background: linear-gradient(135deg, #a5b4fc 0%, #f472b6 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      letter-spacing: -0.02em;
    }
    p {
      font-size: 14px;
      color: #94a3b8;
      margin: 0;
      line-height: 1.6;
      font-weight: 300;
    }
    .pulse-bg {
      position: absolute;
      width: 300px;
      height: 300px;
      background: radial-gradient(circle, rgba(99, 102, 241, 0.15) 0%, rgba(0, 0, 0, 0) 70%);
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      z-index: -1;
      animation: pulse 4s ease-in-out infinite alternate;
    }
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    @keyframes spin-reverse {
      0% { transform: rotate(360deg); }
      100% { transform: rotate(0deg); }
    }
    @keyframes fadeIn {
      0% { opacity: 0; transform: translateY(10px) scale(0.98); }
      100% { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes pulse {
      0% { opacity: 0.6; transform: translate(-50%, -50%) scale(0.9); }
      100% { opacity: 1; transform: translate(-50%, -50%) scale(1.1); }
    }
  </style>
</head>
<body>
  <div class="pulse-bg"></div>
  <div class="card">
    <div class="spinner-container">
      <div class="spinner-outer"></div>
      <div class="spinner-inner"></div>
    </div>
    <h1>Opening Native App</h1>
    <p>Redirecting you to your phone or mail application...</p>
  </div>
  <script>
    setTimeout(() => {
      window.location.href = ${JSON.stringify(redirectUrl)};
    }, 500);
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

      if (!isUserAuthorized(payload, env)) {
        console.warn("Unauthorized access attempt from user:", JSON.stringify(payload.message?.from || payload.callback_query?.from));
        return new Response('Unauthorized', { status: 200 });
      }

      if (payload.callback_query) {
        const callbackQuery = payload.callback_query;
        const chatId = callbackQuery.message.chat.id.toString();
        const data = callbackQuery.data;
        const messageId = callbackQuery.message.message_id;
        const callbackQueryId = callbackQuery.id;

        await answerTelegramCallbackQuery(callbackQueryId, env.TELEGRAM_BOT_TOKEN);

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
            await syncLeadVectorToDb(leadId, env);
            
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
              [
                { text: '👔 Professional', callback_data: `execute_draft_tone:${leadId}:Professional` },
                { text: '☕ Casual', callback_data: `execute_draft_tone:${leadId}:Casual` }
              ],
              [
                { text: '🚀 Cold Outreach', callback_data: `execute_draft_tone:${leadId}:Outreach` },
                { text: '⚡ Short/Urgent', callback_data: `execute_draft_tone:${leadId}:Short` }
              ],
              [{ text: '❌ Cancel', callback_data: 'confirm_draft_instructions_cancel' }]
            ]
          };
          
          await sendTelegramMessage(
            chatId, 
            `💡 <b>AI Follow-up Customizer</b>\n\n` +
            `Type custom instructions (e.g. <i>"ask for a demo call next Tuesday"</i>), OR select a tone variation using the buttons below:`,
            env.TELEGRAM_BOT_TOKEN,
            inlineKeyboard
          );
          return new Response('OK', { status: 200 });
        }

        if (data.startsWith('execute_draft_tone:')) {
          const parts = data.split(':');
          const leadId = parts[1]!;
          const tone = parts[2]!;
          await editTelegramMessage(chatId, messageId, `⚙️ <b>Generating ${tone.toLowerCase()} draft...</b>`, env.TELEGRAM_BOT_TOKEN);
          await env.CRM_SESSIONS.delete(chatId);
          await executeEmailDraft(chatId, leadId, null, tone, env, baseUrl);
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

        const sessionRaw = await env.CRM_SESSIONS.get(chatId);
        if (!sessionRaw) {
          await editTelegramMessage(chatId, messageId, `❌ <b>Session expired or not found.</b> Please start over.`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }
        const session = JSON.parse(sessionRaw);

        if (data === 'skip_email') {
          session.state = 'COLLECTING_LEAD';
          session.hasAskedEmail = true;
          await saveSession(chatId, session, env);
          await editTelegramMessage(chatId, messageId, `⏭️ <b>Email address skipped.</b>`, env.TELEGRAM_BOT_TOKEN);
          await handleConversationalLeadCollection(chatId, "skipped email", session, env);
          return new Response('OK', { status: 200 });
        }

        if (data === 'skip_phone') {
          session.state = 'COLLECTING_LEAD';
          session.hasAskedPhone = true;
          await saveSession(chatId, session, env);
          await editTelegramMessage(chatId, messageId, `⏭️ <b>Phone number skipped.</b>`, env.TELEGRAM_BOT_TOKEN);
          await handleConversationalLeadCollection(chatId, "skipped phone", session, env);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_create_no' || data === 'confirm_fuzzy_no' || data === 'confirm_note_no' || data === 'confirm_update_no') {
          await env.CRM_SESSIONS.delete(chatId);
          await editTelegramMessage(chatId, messageId, `❌ <b>Action cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_create_yes') {
          await createSalesforceLead(chatId, messageId, session, env, false);
          return new Response('OK', { status: 200 });
        }

        if (data === 'confirm_fuzzy_yes') {
          await createSalesforceLead(chatId, messageId, session, env, true);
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
            await syncLeadVectorToDb(lead.id, env);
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
            await syncLeadVectorToDb(lead.id, env);
            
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

      const message = payload.message;
      if (!message) {
        return new Response('OK', { status: 200 });
      }

      const chatId = message.chat.id.toString();
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

      if (message.photo && message.photo.length > 0) {
        await handlePhotoUpload(chatId, message.photo, ai, env);
        return new Response('OK', { status: 200 });
      }

      if (message.voice) {
        await handleVoiceUpload(chatId, message.voice, ai, env, baseUrl);
        return new Response('OK', { status: 200 });
      }

      if (!message.text) {
        return new Response('OK', { status: 200 });
      }

      let text = message.text.trim();
      const lowerText = text.toLowerCase();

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

      const sessionRaw = await env.CRM_SESSIONS.get(chatId);
      let session = sessionRaw ? JSON.parse(sessionRaw) : { state: 'IDLE', entities: {} };

      if (session.state === 'COLLECTING_LEAD') {
        await handleConversationalLeadCollection(chatId, text, session, env);
        return new Response('OK', { status: 200 });
      }

      if (session.state === 'AWAITING_EMAIL_INSTRUCTIONS') {
        const leadId = session.emailDraftLeadId;
        const customInstructions = text.trim();
        await env.CRM_SESSIONS.delete(chatId);
        
        if (customInstructions.toLowerCase() === '/skip' || customInstructions.toLowerCase() === 'skip') {
          await sendTelegramMessage(chatId, `⚙️ <b>Generating default draft...</b>`, env.TELEGRAM_BOT_TOKEN);
          await executeEmailDraft(chatId, leadId, null, null, env, baseUrl);
        } else if (customInstructions.toLowerCase() === '/cancel' || customInstructions.toLowerCase() === 'cancel') {
          await sendTelegramMessage(chatId, `❌ <b>Draft generation cancelled.</b>`, env.TELEGRAM_BOT_TOKEN);
        } else {
          await sendTelegramMessage(chatId, `⚙️ <b>Generating custom draft...</b>`, env.TELEGRAM_BOT_TOKEN);
          await executeEmailDraft(chatId, leadId, customInstructions, null, env, baseUrl);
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
            await syncLeadVectorToDb(leadId, env);
            const lead = await fetchSalesforceLeadDetails(leadId, env);
            const leadName = `${lead.FirstName || ''} ${lead.LastName}`.trim();
            await editTelegramMessage(chatId, statusMsg.result.message_id, `✅ <b>Note successfully logged under Lead:</b> <b>${escapeHTML(leadName)}</b> (<i>${escapeHTML(lead.Company)}</i>)!`, env.TELEGRAM_BOT_TOKEN);
          } catch (err: any) {
            await editTelegramMessage(chatId, statusMsg.result.message_id, `❌ <b>Note logging failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
          }
        }
        return new Response('OK', { status: 200 });
      }

      await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);

      const systemPrompt = `
      You are an intelligent intent classifier and entity extractor for a Salesforce CRM Bot.
      Your goal is to parse the user's natural language input and determine their intent.

      Classify the input into one of these intents:
      1. CREATE_LEAD: The user wants to add/create a new contact or lead. This includes explicit instructions (e.g. "Add Satya Nadella from Microsoft", "Met John Doe") AND any raw inputs that are simply a person's name, email, or contact card (e.g. "James Bond", "Arthur Dent", "john@acme.com").
      2. LOG_NOTE: The user wants to log an activity note, meeting notes, or task notes to an existing lead (e.g., "Note for John Doe: wants demo next week", "Log note to Jane Smith: she will call us tomorrow").
      3. UPDATE_LEAD: The user wants to update an existing lead's fields (e.g., "Update Satya's email to satya@microsoft.com", "Change Jane Smith's company to Globex").
      4. CRM_QUERY: The user wants to search, ask, or query details about leads or activity tasks (e.g., "Who works at Microsoft?", "Do we have any contacts from Stripe?", "Show me leads added today").
      5. OTHER: General conversation, greeting, start/help commands (e.g., "hello", "who are you").

      For CREATE_LEAD, extract:
      - leadDetails: { firstName, lastName, company, email, phone, title, website, address, description } (all fields optional. If a simple name like "James Bond" is given, extract "James" as firstName, "Bond" as lastName, and leave other fields null. Do not guess).

      For LOG_NOTE, extract:
      - leadNameQuery: The name or email of the lead the note is for (e.g., "John Doe" or "Satya").
      - noteContent: The content of the note.

      For UPDATE_LEAD, extract:
      - leadNameQuery: The name or email of the lead to update.
      - updates: { email, phone, company, status } (extract only fields they explicitly requested to change).

      For CRM_QUERY, extract:
      - sqlQuery: Generate a valid, read-only Salesforce SOQL query targeting the Lead or Task object matching the user's question, limited to 5 results.
        Guidelines:
        - Lead object fields: Id, FirstName, LastName, Company, Email, Phone, Status, CreatedDate
        - Task object fields: Id, Subject, Description, Status, Priority, WhoId, CreatedDate. (CRITICAL: Do NOT query FirstName, LastName, Company, Email, or Phone from Task; they do not exist on Task).
        Examples:
        - "Who works at Microsoft?": "SELECT Id, FirstName, LastName, Company, Email, Phone, Status, CreatedDate FROM Lead WHERE Company LIKE '%Microsoft%' LIMIT 5"
        - "Do we have any contacts from Stripe?": "SELECT Id, FirstName, LastName, Company, Email, Phone, Status, CreatedDate FROM Lead WHERE Company LIKE '%Stripe%' LIMIT 5"
        - "Show me leads added today": "SELECT Id, FirstName, LastName, Company, Email, Phone, Status, CreatedDate FROM Lead WHERE CreatedDate = TODAY LIMIT 5"
        - "Do we have any qualified leads?": "SELECT Id, FirstName, LastName, Company, Email, Phone, Status, CreatedDate FROM Lead WHERE Status = 'Qualified' LIMIT 5"
        - "Recent discounts logged?": "SELECT Id, Subject, Description, Status, CreatedDate FROM Task WHERE Subject LIKE '%discount%' OR Description LIKE '%discount%' LIMIT 5"
        Only generate read-only SELECT queries on Lead or Task objects. Do not generate INSERT, UPDATE, or DELETE statements.

      For OTHER, leave details empty.

      Provide output in JSON format matching this schema:
      {
        "intent": "CREATE_LEAD" | "LOG_NOTE" | "UPDATE_LEAD" | "CRM_QUERY" | "OTHER",
        "confidence": "HIGH" | "LOW",
        "leadNameQuery": "string or null",
        "noteContent": "string or null",
        "sqlQuery": "string or null",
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

      if (parsed.intent === 'CRM_QUERY' && parsed.sqlQuery) {
        await executeCrmQuery(chatId, parsed.sqlQuery, text, env, baseUrl);
        return new Response('OK', { status: 200 });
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
        await handleConversationalLeadCollection(chatId, text, session, env);
        return new Response('OK', { status: 200 });
      }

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
        await handleConversationalLeadCollection(chatId, text, session, env);
        return new Response('OK', { status: 200 });
      }

      await handleStartCommand(chatId, env.TELEGRAM_BOT_TOKEN);
      return new Response('OK', { status: 200 });
    } catch (err: any) {
      console.error(err);
      return new Response(err.message || 'Server Error', { status: 500 });
    }
  }
};
