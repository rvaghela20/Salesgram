# Salesforce Telegram CRM Copilot: Technical Documentation

A technical overview of the architecture, data flows, API integrations, and configurations of the CRM Bot.

---

## 🏗️ Architecture Overview

The system is built as a zero-dependency, serverless application deployed on Cloudflare Workers, integrating several cloud services:


### 1. Cloudflare Workers (Runtime)
* Serverless execution environment.
* Exposes HTTPS webhook endpoint `/` to receive updates from Telegram.
* Exposes redirection endpoints `/call` and `/email` to handle standard OS URI schemes.
* Exposes `/oauth/callback` to handle Salesforce OAuth flows.

### 2. Cloudflare KV Store (`CRM_SESSIONS`)
* Distributed key-value store used for conversational session state persistence and caching:
  * Key: `chatId` (Telegram Chat ID) ➡️ JSON session object (e.g., active drafts, intent parameters, state machine properties).
  * Key: `sf_oauth_cache` ➡️ Caches Salesforce access tokens with a 50-minute TTL to bypass repetitive handshake logins on every click.
  * Used to temporarily cache large email draft bodies to bypass URL character limits.

### 3. Salesforce REST API
* Authentication: Server-to-server OAuth 2.0 Client Credentials flow.
* Data Operations:
  * Lead Querying: SOQL lookup queries for duplicates (`SELECT Id FROM Lead WHERE ...`). Escaped using custom `escapeSOQL` logic which replaces backslashes and single quotes to prevent injection bypasses.
  * Lead Details: Fetches standard lead fields.
  * API Constant: Endpoint paths use `SF_API_VERSION = 'v60.0'` for maintainability.
  * Lead Insertion: `POST /services/data/${SF_API_VERSION}/sobjects/Lead`.
  * Lead Updates: `PATCH /services/data/${SF_API_VERSION}/sobjects/Lead/<Id>`.
  * Activity History: Queries last 3 `Task` records linked to the Lead.
  * Note Logging: Inserts completed `Task` records representing customer interactions.
  * Token Auto-Recovery & Retry: Requests are routed through the unified `fetchSalesforceREST` wrapper. It automatically intercepts `401 Unauthorized` responses, clears the cached token in KV, re-authenticates in-flight, and retries the request once before reporting a failure.

### 4. Upstash Vector Database
* Purpose: Semantic search engine for fuzzy duplicate checks.
* Vector IDs: Mapped directly to Salesforce Lead IDs.
* Vector Data: Semantic text payload constructed as `Email: <email>` or `Name: <fullName> | Company: <company>`.
* Vector Metadata: Stores `{ name, company }` for rendering similarity alerts.
* Embeddings: Automatically calculated by Upstash (or fallback to Gemini text-embedding-004 model via Direct Fetch).

### 5. Google Gemini 3.1 Flash-Lite
* **Multimodal OCR:** Extracts structured JSON data from uploaded business card photos.
* **Intent Classification:** Parses user messages to identify actions (`CREATE_LEAD`, `LOG_NOTE`, `UPDATE_LEAD`, `OTHER`).
* **Content Generation:** Generates personalized follow-up emails based on CRM interaction history.
  * **API Rate Limit Retry:** Direct Gemini calls automatically handle `429 Too Many Requests` status codes by retrying once after a 2-second delay.
  * **Model Constant:** Uses `GEMINI_MODEL = 'gemini-3.1-flash-lite'` as a baseline default, which can be overridden dynamically using the `env.GEMINI_MODEL` environment variable.
  * **Robust JSON Handling:** Responses from Gemini are passed through a `parseGeminiJson` cleaning helper to strip potential markdown fences (e.g. ` ```json `) before parsing.

---

## 🔄 System Lifecycle & Core Workflows

The following consolidated flowchart illustrates the entire lifecycle of an action inside CRMBot—from the initial user interaction on Telegram/Web browsers, to stateful intent classification, active duplicate checks, and direct CRM data updates:

```text
                           [ USER INITIATES ACTION ]
        (Sends Text, Sends Photo/Card, or Taps Callback action buttons)
                                       │
                                       ▼
                            [ CLOUDFLARE WORKER HUB ]
                                       │
            ┌──────────────────────────┼──────────────────────────┐
            ▼                          ▼                          ▼
      [ GET REQUEST ]           [ WEBHOOK POST ]          [ CALLBACK QUERY ]
       (/call, /email)          (Telegram Message)      (Inline Button Taps)
            │                          │                          │
            ▼                          ▼                          ▼
   [ Native OS redirect ]       [ Whitelist Check ]     [ Route Callback Action ]
   - dark-mode slate loading           │                          │
   - redirect to tel:/mailto:          ├── AWAITING STATE?        ├── Status Update: PATCH SF
                                       │   (LastName, Company,    ├── AI Draft: Context + Gemini
                                       │    Email, Phone, Note)   ├── prompt_note: set AWAITING_NOTE
                                       │   Yes ➡️ Update state    ├── prompt_delete: Delete lead
                                       │                          │                  (SF + Vector DB)
                                       │   No                     ▼
                                       ▼                [ Salesforce REST API ]
                              [ AI Classifier ]         - Uses cached OAuth token in KV
                           - Parse intent & details     - Unified checkSalesforceResponse
                           (Gemini 3.1 Flash-Lite)      - Re-auths / clears KV cache on 401
                                       │
            ┌──────────────────────────┴──────────────────────────┐
            ▼                                                     ▼
      [ intent = CREATE_LEAD ]                             [ intent = LOG_NOTE / UPDATE ]
            │                                                     │
            ▼                                                     ▼
    [ Run Exact SOQL Check ]                              [ Search Salesforce Leads ]
            │                                                     │
    ┌───────┴───────┐                                     ┌───────┴───────┐
    ▼               ▼                                     ▼               ▼
 [ Match ]     [ No Match ]                            [ Match 1 ]   [ Multi/No Match ]
    │               │                                     │               │
    ▼               ▼                                     ▼               ▼
 [ ABORT ]   [ Cosine Similarity Check ]            [ execute Action ] [ Prompt List Menu ]
             (Upstash Vector DB)                     - create task /
                    │                                - PATCH fields
            ┌───────┴───────┐                             │
            ▼               ▼                             ▼
        [ Match ]     [ No Match ]               [ Success Confirmation ]
            │               │
      (SF Exists?)          │
      ┌─────┴─────┐         │
      ▼           ▼         ▼
   [ Stale ]   [ Active ] [ CREATE LEAD IN SF ]
      │           │       - Insert Salesforce record
   (Delete      [ ALERT ] - Upsert Upstash Vector fingerprint
    Vector)               - Return success + Native Contact card
```

### 3. Telegram Native Redirects Bypass (`/call` and `/email`)
Telegram restricts inline keyboard button URLs to `http://` or `https://` (rejecting `tel:` and `mailto:`). The bot bypasses this by routing through the Cloudflare Worker:
* **Direct HTML Anchor Links:** In the message card text, the Email and Phone values are wrapped in HTML links (`<a href="https://<worker-url>/call?num=...">`). When clicked, Telegram immediately opens the link in the web browser (or In-App Browser) without displaying the "Are you sure you want to open this link?" warning popup (which Telegram strictly enforces for inline keyboard URL buttons).
* **HTML Loading Screen:** The Worker intercepts GET requests to `/call` and `/email`, returning a `200 OK` HTML page styled as a dark-mode slate loading screen with a spinner. This page instantly runs a JS redirect (`window.location.href = tel:xxx`) to trigger the OS dialer/mail app natively.

### 4. Direct Callback Action Workflows (Log Note & Delete Lead)
With the new detailed lead card interface, callback query handlers are registered to handle inline clicks directly. The interface features a compact emoji-only toolbar (`[ 🔄 ] [ 📝 ] [ ✉️ ] [ 🗑️ ]`) at the bottom of the card:
* **Log Note Workflow (`prompt_note:<LeadId>`):**
  1. Sets active session state to `AWAITING_NOTE_TEXT` and stores target `noteLeadId` in Cloudflare KV.
  2. Prompts the user in the Telegram chat to type and submit their note.
  3. Once received by the message router, logs a completed `Task` activity record to Salesforce under that Lead ID using `createSalesforceTask`.
  4. Deletes the temporary session to return the bot to `IDLE` state.
* **Delete Lead Workflow (`prompt_delete:<LeadId>`):**
  1. Prompts the user with a confirmation inline keyboard (`Yes, Delete` / `No, Cancel`).
  2. If they click `Yes, Delete` (`execute_delete:<LeadId>`), fires an HTTP `DELETE` query to Salesforce `/sobjects/Lead/<LeadId>`.
  3. Checks response via `checkSalesforceResponse` (clears token cache if session has expired).
  4. On success, asynchronously queries Upstash Vector DB index to delete the corresponding Lead's fingerprint vector, preventing future duplicate detection warnings.
  5. If they click `No, Cancel` (`confirm_delete_cancel:<LeadId>`), automatically refreshes the detailed lead card back to normal.

### 5. Text Shortcut Keywords Routing
* Before processing active session draft states or invoking the Gemini intent classifier, the webhook text router parses plain text messages.
* If a text matches a keyword shortcut (e.g. `search `, `recent`, `stats`, `cancel`, `help`), it rewrites the command prefix internally (e.g. `/search`, `/recent`, `/stats`, `/cancel`, `/start`).
* This enables direct command usage without a `/` prefix and allows users to bypass/cancel active draft dialogs instantly.

---

## 🔐 Security & Authorization
* **Webhook Signature Validation:** If configured, the webhook endpoint validates incoming POST request headers. It matches the `X-Telegram-Bot-Api-Secret-Token` header against `env.TELEGRAM_SECRET_TOKEN` to prevent spoofing/forgery and unauthorized payloads.
* **User Authorization Whitelist:** Access to the Telegram bot operations is restricted using the `ALLOWED_TELEGRAM_USERS` environment variable.
* This variable contains a comma-separated list of approved Telegram **User IDs** or **usernames**.
* In the webhook dispatcher (`isUserAuthorized`), every incoming message's sender is matched against the whitelist. Unauthorized requests are immediately blocked with an HTTP 200 response (to prevent Telegram from retrying).

---

## ⚙️ Environment Variables & Bindings

Configure these inside `wrangler.toml` or as secrets in Cloudflare Wrangler:

| Variable Name | Type | Description |
|---|---|---|
| `CRM_SESSIONS` | KV Binding | Cloudflare KV namespace for session and email body caching. |
| `TELEGRAM_BOT_TOKEN` | Secret | Token generated from Telegram BotFather. |
| `GEMINI_API_KEY` | Secret | API key from Google AI Studio. |
| `UPSTASH_VECTOR_REST_URL` | Secret | REST endpoint URL for your Upstash Vector DB index. |
| `UPSTASH_VECTOR_REST_TOKEN` | Secret | REST authorization token for your Upstash Vector DB index. |
| `SF_CLIENT_ID` | Secret | Connected App Client ID from Salesforce. |
| `SF_CLIENT_SECRET` | Secret | Connected App Client Secret from Salesforce. |
| `SF_LOGIN_URL` | Secret | Salesforce login URL for OAuth token requests. Point to your Developer Org, Sandbox, or Production custom subdomain. |
| `ALLOWED_TELEGRAM_USERS` | Secret | Comma-separated whitelist of allowed Telegram user IDs or usernames. |
| `TELEGRAM_SECRET_TOKEN` | Secret | Optional token validated against `X-Telegram-Bot-Api-Secret-Token` to verify webhook authenticity. |
| `GEMINI_MODEL` | Secret/Vars | Optional override to target other Gemini models (e.g. `gemini-1.5-pro`, `gemini-2.5-flash`, etc. Defaults to `gemini-3.1-flash-lite`). |
| `SIMILARITY_THRESHOLD` | Secret/Vars | Optional override for similarity threshold checks in duplicate matching (defaults to `0.85`). |
