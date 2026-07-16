export interface Env {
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

export const GEMINI_MODEL = 'gemini-3.1-flash-lite';
export const SF_API_VERSION = 'v60.0';
