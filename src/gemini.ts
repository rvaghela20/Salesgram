import { GoogleGenAI } from '@google/genai';
import { Env, SF_API_VERSION, GEMINI_MODEL } from './types';
import { 
  fetchSalesforceLeadDetails, 
  fetchSalesforceREST, 
  toFriendlyError,
  executeCrmQuery
} from './salesforce';
import { 
  sendTelegramMessage, 
  editTelegramMessage, 
  sendTelegramChatAction, 
  saveSession,
  escapeHTML 
} from './telegram';

export function parseGeminiJson(text: string): any {
  if (!text) return null;
  let cleaned = text.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```[a-zA-Z]*\n/, '').replace(/\n```$/, '');
  }
  return JSON.parse(cleaned.trim());
}

export async function generateGeminiContentDirect(
  apiKey: string,
  model: string,
  contents: any,
  responseMimeType?: string,
  tools?: any[]
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body: any = {
    contents: typeof contents === 'string' ? [{ parts: [{ text: contents }] }] : contents
  };
  if (responseMimeType) {
    body.generationConfig = { responseMimeType };
  }
  if (tools) {
    body.tools = tools;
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

export async function executeEmailDraft(
  chatId: string,
  leadId: string,
  customInstructions: string | null,
  tone: string | null,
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

    if (tone) {
      emailPrompt += `
      The tone of this email should be strictly: **${tone}**.
      `;
    }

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

export async function processLeadCollectionConversation(
  chatId: string,
  text: string,
  entities: any,
  env: Env
): Promise<{ entities: any; reply: string; readyToConfirm: boolean }> {
  const systemPrompt = `
  You are an expert CRM assistant collecting contact/lead details to save to Salesforce.
  Your goal is to extract information from the user's input and merge it into the existing lead profile state.

  Here is the CURRENT lead profile state (some fields may be empty):
  ${JSON.stringify(entities, null, 2)}

  Process the user's input: "${text}"

  1. Extract any new details (firstName, lastName, company, email, phone, title, website, address, description).
  2. Merge them into the existing state.
  3. If the user corrects any details (e.g. "Actually, his company is Microsoft"), replace the existing value with the correction.
  4. Determine if we have the strictly required fields to create a Salesforce Lead:
     - lastName (required)
     - company (required)
  5. If required fields are missing, generate a friendly, natural reply asking for them. (Keep it to 1 sentence, conversational, e.g. "I have John's name. What company does he work for?").
  6. If all required fields are present, set readyToConfirm to true and generate a conversational confirmation reply (e.g. "Got it! I have Satya Nadella from Microsoft. Ready to save?").

  Respond strictly in JSON format matching this schema:
  {
    "entities": {
      "firstName": "string or null",
      "lastName": "string or null",
      "company": "string or null",
      "email": "string or null",
      "phone": "string or null",
      "title": "string or null",
      "website": "string or null",
      "address": "string or null",
      "description": "string or null"
    },
    "reply": "conversational question or statement",
    "readyToConfirm": true | false
  }
  `;

  const geminiText = await generateGeminiContentDirect(
    env.GEMINI_API_KEY,
    env.GEMINI_MODEL || GEMINI_MODEL,
    systemPrompt,
    'application/json'
  );
  return parseGeminiJson(geminiText);
}

export async function handleConversationalLeadCollection(
  chatId: string,
  text: string,
  session: any,
  env: Env
): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  try {
    const result = await processLeadCollectionConversation(chatId, text, session.entities, env);
    session.entities = {
      firstName: result.entities.firstName || '',
      lastName: result.entities.lastName || '',
      company: result.entities.company || '',
      email: result.entities.email || '',
      phone: result.entities.phone || '',
      title: result.entities.title || '',
      website: result.entities.website || '',
      address: result.entities.address || '',
      description: result.entities.description || ''
    };
    session.state = 'COLLECTING_LEAD';
    await saveSession(chatId, session, env);

    if (result.readyToConfirm) {
      let details = `📝 <b>Lead Confirmation Card</b>\n\n` +
        `• <b>First Name:</b> ${escapeHTML(session.entities.firstName || 'Not provided')}\n` +
        `• <b>Last Name:</b> ${escapeHTML(session.entities.lastName || 'Not provided')}\n` +
        `• <b>Company:</b> ${escapeHTML(session.entities.company || 'Not provided')}\n` +
        `• <b>Email:</b> ${escapeHTML(session.entities.email || 'Not provided')}\n` +
        `• <b>Phone:</b> ${escapeHTML(session.entities.phone || 'Not provided')}\n`;

      if (session.entities.title) details += `• <b>Title:</b> ${escapeHTML(session.entities.title)}\n`;
      if (session.entities.website) details += `• <b>Website:</b> ${escapeHTML(session.entities.website)}\n`;
      if (session.entities.description) details += `• <b>Description:</b> ${escapeHTML(session.entities.description)}\n`;

      details += `\n${result.reply}`;

      const inlineKeyboard = {
        inline_keyboard: [
          [
            { text: '✅ Create Lead', callback_data: 'confirm_create_yes' },
            { text: '❌ Cancel', callback_data: 'confirm_create_no' }
          ]
        ]
      };
      await sendTelegramMessage(chatId, details, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
    } else {
      const inlineKeyboard = {
        inline_keyboard: [
          [{ text: '❌ Cancel Draft', callback_data: 'confirm_create_no' }]
        ]
      };
      await sendTelegramMessage(chatId, result.reply, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
    }
  } catch (err: any) {
    console.error(err);
    await sendTelegramMessage(chatId, `❌ <b>Failed to process conversational lead:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}



export async function handlePhotoUpload(chatId: string, photoArray: any[], ai: GoogleGenAI, env: Env): Promise<void> {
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

    session.state = 'COLLECTING_LEAD';
    await saveSession(chatId, session, env);
    await editTelegramMessage(chatId, statusMsg.result.message_id, `✅ <b>Business Card parsed successfully!</b>`, env.TELEGRAM_BOT_TOKEN);
    await handleConversationalLeadCollection(chatId, "parsed business card", session, env);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, statusMsg.result.message_id, `❌ <b>Failed to scan business card:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}

export async function handleVoiceUpload(chatId: string, voiceObj: any, ai: GoogleGenAI, env: Env, baseUrl: string): Promise<void> {
  await sendTelegramChatAction(chatId, 'typing', env.TELEGRAM_BOT_TOKEN);
  const statusMsg = await sendTelegramMessage(chatId, `📥 <b>Downloading voice note...</b>`, env.TELEGRAM_BOT_TOKEN);
  
  try {
    const fileId = voiceObj.file_id;
    const mimeType = voiceObj.mime_type || 'audio/ogg';
    
    const fileResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`);
    const fileData = await fileResponse.json() as { ok: boolean; result?: { file_path: string } };
    if (!fileData.ok || !fileData.result) {
      throw new Error('Failed to retrieve voice note path from Telegram.');
    }
    
    await editTelegramMessage(chatId, statusMsg.result.message_id, `🎙️ <b>Transcribing and analyzing audio with Gemini...</b>`, env.TELEGRAM_BOT_TOKEN);
    const audioResponse = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fileData.result.file_path}`);
    if (!audioResponse.ok) {
      throw new Error('Failed to download voice note file.');
    }
    const base64Data = Buffer.from(await audioResponse.arrayBuffer()).toString('base64');

    const systemPrompt = `
    You are an intelligent intent classifier and entity extractor for a Salesforce CRM Bot.
    Your goal is to parse the user's natural language input (which is provided as an audio voice message) and determine their intent.

    Classify the input into one of these intents:
    1. CREATE_LEAD: The user wants to add/create a new contact or lead (e.g., "Add Satya Nadella from Microsoft", "Met John Doe").
    2. LOG_NOTE: The user wants to log an activity note, meeting notes, or task notes to an existing lead (e.g., "Note for John Doe: wants demo next week").
    3. UPDATE_LEAD: The user wants to update an existing lead's fields (e.g., "Update Satya's email to satya@microsoft.com").
    4. CRM_QUERY: The user wants to search, ask, or query details about leads or activity tasks (e.g., "Who works at Microsoft?", "Do we have any contacts from Stripe?", "Show me leads added today").
    5. OTHER: General conversation, greeting, start/help commands (e.g., "hello", "who are you").

    Transcribe what the user said in the voice message word-for-word, and output it in the "transcription" field.

    For CREATE_LEAD, extract:
    - leadDetails: { firstName, lastName, company, email, phone, title, website, address, description } (all fields optional).

    For LOG_NOTE, extract:
    - leadNameQuery: The name or email of the lead the note is for.
    - noteContent: The content of the note.

    For UPDATE_LEAD, extract:
    - leadNameQuery: The name or email of the lead to update.
    - updates: { email, phone, company, status } (extract only fields requested).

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
      "transcription": "string or null",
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

    const ocrPrompt = `
    Analyze this voice note audio. Determine the user's intent and extract any structured parameters.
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
                mimeType: mimeType
              }
            },
            {
              text: systemPrompt + "\n\n" + ocrPrompt
            }
          ]
        }
      ],
      'application/json'
    );

    const parsed = parseGeminiJson(geminiText);
    const session = {
      state: 'IDLE',
      entities: {
        firstName: '',
        lastName: '',
        company: '',
        email: '',
        phone: '',
        title: '',
        website: '',
        address: '',
        description: ''
      },
      hasAskedEmail: false,
      hasAskedPhone: false,
      leadNameQuery: null as string | null,
      noteContent: null as string | null,
      updates: null as any
    };

    if (parsed.intent === 'CRM_QUERY' && parsed.sqlQuery) {
      await executeCrmQuery(chatId, parsed.sqlQuery, parsed.transcription || "voice query", env, baseUrl);
      return;
    }

    if (parsed.intent === 'LOG_NOTE' && parsed.leadNameQuery && parsed.noteContent) {
      session.state = 'AWAITING_NOTE_CONFIRMATION';
      session.leadNameQuery = parsed.leadNameQuery;
      session.noteContent = parsed.noteContent;
      await saveSession(chatId, session, env);

      const confirmMsg = `📝 <b>Sensed Note Logging from Voice:</b>\n` +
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
      
      await editTelegramMessage(chatId, statusMsg.result.message_id, confirmMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
      return;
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

      const confirmMsg = `🔄 <b>Sensed Lead Update from Voice:</b>\n` +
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

      await editTelegramMessage(chatId, statusMsg.result.message_id, confirmMsg, env.TELEGRAM_BOT_TOKEN, inlineKeyboard);
      return;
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
      session.state = 'COLLECTING_LEAD';
      await saveSession(chatId, session, env);
      await editTelegramMessage(chatId, statusMsg.result.message_id, `✅ <b>Voice Note parsed successfully!</b>`, env.TELEGRAM_BOT_TOKEN);
      await handleConversationalLeadCollection(chatId, "parsed voice note", session, env);
      return;
    }

    // Default fallback
    await editTelegramMessage(chatId, statusMsg.result.message_id, `❓ <b>Voice note analyzed but no clear action was identified.</b>`, env.TELEGRAM_BOT_TOKEN);
    await env.CRM_SESSIONS.delete(chatId);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, statusMsg.result.message_id, `❌ <b>Failed to process voice note:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}
