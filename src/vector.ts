import { Index } from '@upstash/vector';
import { GoogleGenAI } from '@google/genai';
import { Env, SF_API_VERSION, GEMINI_MODEL } from './types';
import { 
  fetchSalesforceLeadDetails, 
  fetchSalesforceREST, 
  toFriendlyError 
} from './salesforce';
import { 
  sendTelegramMessage, 
  editTelegramMessage, 
  escapeHTML 
} from './telegram';
import { generateGeminiContentDirect } from './gemini';

export async function getVectorDimension(env: Env): Promise<number> {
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

export async function generateGeminiEmbedding(ai: GoogleGenAI, text: string, dimension: number): Promise<number[]> {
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

export async function queryVectorDb(vectorDb: Index, ai: GoogleGenAI, cleanSearchQuery: string, env: Env): Promise<any[]> {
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

export async function upsertVectorDb(vectorDb: Index, ai: GoogleGenAI, leadId: string, text: string, metadata: any, env: Env): Promise<void> {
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

export async function syncLeadVectorToDb(leadId: string, env: Env): Promise<void> {
  try {
    const vectorDb = new Index({
      url: env.UPSTASH_VECTOR_REST_URL,
      token: env.UPSTASH_VECTOR_REST_TOKEN
    });
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

    const taskQuery = `SELECT Subject, Description FROM Task WHERE WhoId = '${leadId}' ORDER BY CreatedDate DESC LIMIT 5`;
    const [lead, taskResponse] = await Promise.all([
      fetchSalesforceLeadDetails(leadId, env),
      fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(taskQuery)}`)
    ]);
    const name = `${lead.FirstName || ''} ${lead.LastName}`.trim();
    const taskData = await taskResponse.json() as { records: { Subject: string; Description?: string }[] };
    const notesStr = taskData.records.map(t => `- [${t.Subject}] ${t.Description || ''}`).join('\n');

    const searchString = `Name: ${name}\n` +
      `Company: ${lead.Company || 'N/A'}\n` +
      `Email: ${lead.Email || 'N/A'}\n` +
      `Phone: ${lead.Phone || 'N/A'}\n` +
      `Title: ${lead.Title || 'N/A'}\n` +
      `Description: ${lead.Description || 'N/A'}\n` +
      `Interaction Notes:\n${notesStr || 'None'}`;

    await upsertVectorDb(
      vectorDb, 
      ai, 
      leadId, 
      searchString, 
      { name, company: lead.Company || '', email: lead.Email || '' }, 
      env
    );
  } catch (err) {
    console.error(`Failed to sync vector DB for lead ${leadId}:`, err);
  }
}

export async function executeCrmRagQuery(chatId: string, userText: string, env: Env): Promise<void> {
  const queryMsg = await sendTelegramMessage(chatId, `🧠 <i>Analyzing CRM memory with Gemini...</i>`, env.TELEGRAM_BOT_TOKEN);
  
  try {
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const vectorDb = new Index({
      url: env.UPSTASH_VECTOR_REST_URL,
      token: env.UPSTASH_VECTOR_REST_TOKEN
    });

    const matches = await queryVectorDb(vectorDb, ai, userText, env);
    if (!matches || matches.length === 0) {
      await editTelegramMessage(chatId, queryMsg.result.message_id, `🔍 No matching semantic records found in CRM memory.`, env.TELEGRAM_BOT_TOKEN);
      return;
    }

    const topMatches = matches.slice(0, 3);
    let ragContext = '';

    const fetchResults = await Promise.all(
      topMatches.map(async (match: any) => {
        const leadId = match.id;
        try {
          const taskQuery = `SELECT Subject, Description FROM Task WHERE WhoId = '${leadId}' ORDER BY CreatedDate DESC LIMIT 3`;
          const [lead, taskResponse] = await Promise.all([
            fetchSalesforceLeadDetails(leadId, env),
            fetchSalesforceREST(env, `/services/data/${SF_API_VERSION}/query/?q=${encodeURIComponent(taskQuery)}`)
          ]);
          const name = `${lead.FirstName || ''} ${lead.LastName}`.trim();
          const taskData = await taskResponse.json() as { records: { Subject: string; Description?: string }[] };
          const notes = taskData.records.map(t => `- [Subject: ${t.Subject}] ${t.Description || ''}`).join('\n');

          return `Lead: ${name} (${lead.Company || 'N/A'})\n` +
            `Status: ${lead.Status || 'N/A'}, Phone: ${lead.Phone || 'N/A'}, Email: ${lead.Email || 'N/A'}\n` +
            `Recent Notes:\n${notes || 'None'}\n\n`;
        } catch (leadErr) {
          console.warn(`Failed to fetch Salesforce details for lead ${leadId}:`, leadErr);
          return '';
        }
      })
    );
    ragContext = fetchResults.filter(Boolean).join('');

    if (!ragContext) {
      await editTelegramMessage(chatId, queryMsg.result.message_id, `🔍 Found records in vector search but failed to retrieve details from Salesforce.`, env.TELEGRAM_BOT_TOKEN);
      return;
    }

    const systemPrompt = `
    You are an intelligent Salesforce CRM Copilot. Answer the user's business question based on the retrieved CRM context.
    
    User Question: "${userText}"
    
    CRM Context (Leads and their interaction notes):
    ${ragContext}
    
    Provide a direct, natural, conversational answer explaining the details.
    Format your response in clean HTML (use <b>, <i>, <code> tags only). Keep it concise.
    `;

    const answer = await generateGeminiContentDirect(
      env.GEMINI_API_KEY,
      env.GEMINI_MODEL || GEMINI_MODEL,
      systemPrompt
    );

    await editTelegramMessage(chatId, queryMsg.result.message_id, answer, env.TELEGRAM_BOT_TOKEN);
  } catch (err: any) {
    console.error(err);
    await editTelegramMessage(chatId, queryMsg.result.message_id, `❌ <b>CRM search failed:</b>\n\n${toFriendlyError(err)}`, env.TELEGRAM_BOT_TOKEN);
  }
}
