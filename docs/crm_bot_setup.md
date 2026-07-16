# CRM Bot — Setup & Implementation Guide

This guide walks you through setting up the serverless developer stack for the **CRM Bot** using Cloudflare Workers, Cloudflare KV, Upstash Vector, Google Gemini, and Salesforce.

> **Stack Flexibility:**
> While this implementation guide details the specific stack choice used for this project (**Cloudflare Workers, Cloudflare KV, Upstash Vector, Google Gemini, Salesforce, and Telegram**), the core system design is highly modular. You can easily adapt these concepts to substitute alternative services—such as using another vector database (e.g., Pinecone or pgvector), different LLM APIs (e.g., OpenAI or Anthropic), other CRMs (e.g., HubSpot), or different messaging interfaces (e.g., WhatsApp or Slack).

This implementation uses the modern and secure **Salesforce OAuth 2.0 Client Credentials Flow** (server-to-server integration), which completely avoids legacy username/password/token requirements.

---

## 🛠️ Step 1: Account Setup & API Keys (100% Free)

### 1. Google AI Studio (Gemini API)
1. Go to [Google AI Studio](https://aistudio.google.com/).
2. Log in with your Google account.
3. Click **Get API Key** and create a new API key.
4. Save this as `GEMINI_API_KEY`.

### 2. Upstash (Vector Database)
1. Go to [Upstash Console](https://console.upstash.com/).
2. Create a free account.
3. Navigate to the **Vector** tab and click **Create Index**.
4. Configure your index:
   * **Name:** `<YOUR_INDEX_NAME>` (e.g., `crm-bot-embeddings`)
   * **Mode:** Select **Text Mode** and choose a built-in embedding model (e.g., `Gemini` or a free public model like `bge-m3`).
     > [!IMPORTANT]
     > Using a built-in embedding model allows you to query the index using raw text (`data: text`) directly. Otherwise, you would have to manually compute vector arrays (floats) on your worker and send them, which adds significant code complexity.
5. Copy the `UPSTASH_VECTOR_REST_URL` and `UPSTASH_VECTOR_REST_TOKEN` from the database credentials section.

### 3. Telegram (Messaging Interface)
1. Open Telegram and search for [@BotFather](https://t.me/BotFather).
2. Type `/newbot` and follow the prompts:
   * **Name:** `<YOUR_BOT_NAME>` (e.g., `CRM Bot Admin`)
   * **Username:** Must end in `bot` (e.g., `MyCRMBot`).
3. Copy the HTTP API token generated. Save this as `TELEGRAM_BOT_TOKEN`.
4. *(Optional)* Search for `@userinfobot` on Telegram and send it a message to retrieve your personal `chat_id`. This is useful for restricting access or testing.

### 4. Salesforce (CRM Environment Setup)
To connect your Cloudflare Worker to Salesforce via the Client Credentials flow, you need to configure API access. Follow these detailed steps:

#### Part A: Sign Up for a Developer Org
1. Go to [developer.salesforce.com/signup](https://developer.salesforce.com/signup).
2. Fill out the registration form. Use a valid email address as your username (it doesn't have to be your active email, but username format must be `user@domain.com`).
3. Open the activation email and set your password.

#### Part B: Enable Connected Apps (Spring '26 and Later)
In newer Salesforce orgs, Connected App creation is disabled by default in favor of External Client Apps. To enable Connected Apps for this setup:
1. In your Salesforce org, go to **Setup** (Gear Icon in top-right ➡️ Setup).
2. In the Quick Find search box on the left, type `External Client Apps`.
3. Select **Settings** under the External Client Apps section.
4. Toggle **"Allow creation of connected apps"** to **On**, and click **Enable**.
5. Once enabled, navigate back to the **App Manager** (type `App Manager` in Quick Find).
6. In the top-right corner, you will now see the **New Connected App** button. Click it.

#### Part C: Create and Configure the Connected App
1. Fill in the **Basic Information**:
   * **Connected App Name:** `<YOUR_CONNECTED_APP_NAME>` (e.g., `CRM_Bot`)
   * **API Name:** `<YOUR_CONNECTED_APP_API_NAME>` (automatically fills)
   * **Contact Email:** Enter your email address.
2. Under **API (Enable OAuth Settings)**:
   * Check the box for **Enable OAuth Settings**.
   * **Callback URL:** Enter `https://login.salesforce.com/services/oauth2/callback` (standard placeholder URL).
   * **Selected OAuth Scopes:** Add the following scopes from the "Available" list to "Selected":
     * `Access and manage your data (api)`
     * `Perform requests on your behalf at any time (refresh_token, offline_access)`
   * Check **Require Secret for Web Server Flow** and **Require Secret for Refresh Token Flow** (default settings).
   * **Check the box for: "Enable Client Credentials Flow"**.
     > [!IMPORTANT]
     > Enabling the Client Credentials Flow lets the bot connect directly using the app's Client ID & Secret, skipping the need for a security token or user password.
3. Scroll to the bottom and click **Save**. Click **Continue** on the warning page.
4. **Retrieve Credentials:**
   * On the new App page, click **Manage Consumer Details** (you may be asked to enter a verification code sent to your email).
   * Copy the **Consumer Key** (Client ID) and **Consumer Secret** (Client Secret).

#### Part D: Assign the Execution User (Run As)
Because the Client Credentials flow doesn't use username/password to log in, you must specify which Salesforce user the API calls should run as:
1. Go to **Setup** ➡️ **Connected Apps** (under *Manage Apps*).
2. Click **Manage Connected Apps**.
3. Click **Edit** next to your Connected App name (e.g., `<YOUR_CONNECTED_APP_NAME>`).
4. Scroll down to the **Client Credentials Flow** section.
5. In the **Run As** field, click the magnifying glass, search for, and select the Salesforce user to execute API actions (e.g., `<YOUR_SALESFORCE_USER_EMAIL>`).
6. Scroll down to **OAuth Policies** and ensure **IP Relaxation** is set to **"Relax IP restrictions"** and **Permitted Users** is set to **"All users may self-authorize"**.
7. Click **Save at the bottom**.

---

## 💻 Step 2: Cloudflare Workers Project Setup

### 1. Initialize the Project
Run the following commands in your terminal to set up your Cloudflare Worker:
```bash
npm create cloudflare@latest crmbot
```
When prompted by the CLI, select:
1. **Directory:** `crmbot`
2. **Type:** `Hello World Worker` (or `Common APIs`)
3. **TypeScript:** `Yes`
4. **Git repository:** `Yes`
5. **Deploy:** `No` (We will deploy after writing the code)

Now, navigate into the project directory:
```bash
cd crmbot
```

### 2. Install Required Dependencies
Run the following command to install the required libraries:
```bash
npm install @google/genai @upstash/vector
npm install --save-dev typescript @cloudflare/workers-types
```

### 3. Create Cloudflare KV Namespace (Session Memory)
Create a Key-Value store to track conversation states:
```bash
npx wrangler kv namespace create CRM_SESSIONS
```
This command will output a configuration block. Copy and paste it into your `wrangler.jsonc` file:
```json
  "kv_namespaces": [
    {
      "binding": "CRM_SESSIONS",
      "id": "YOUR_KV_NAMESPACE_ID"
    }
  ]
```

### 4. Enable Node.js Compatibility in `wrangler.jsonc`
Add the following line to your `wrangler.jsonc` file inside the root JSON object:
```json
  "compatibility_flags": [
    "nodejs_compat"
  ]
```

---

## 🔒 Step 3: Setting Environment Secrets & Model Selection

### Local Development Environment Secrets
For local testing, create a file named `.dev.vars` in the root of your project directory. Add the following environment variables:
```env
GEMINI_API_KEY="YOUR_GEMINI_API_KEY"
TELEGRAM_BOT_TOKEN="YOUR_TELEGRAM_BOT_TOKEN"
UPSTASH_VECTOR_REST_URL="YOUR_UPSTASH_VECTOR_REST_URL"
UPSTASH_VECTOR_REST_TOKEN="YOUR_UPSTASH_VECTOR_REST_TOKEN"
SF_CLIENT_ID="YOUR_SALESFORCE_CONSUMER_KEY"
SF_CLIENT_SECRET="YOUR_SALESFORCE_CONSUMER_SECRET"
SF_LOGIN_URL="https://<YOUR_ORG_SUBDOMAIN>.develop.my.salesforce.com/services/oauth2/token"

# Optional customizations
# GEMINI_MODEL="gemini-1.5-pro"
# ALLOWED_TELEGRAM_USERS="your_username_or_id"
```

> [!NOTE]
> **Salesforce Environment Setup (`SF_LOGIN_URL`):**
> * **For Sandbox / Developer Orgs:** Point to your dev domain: `https://<YOUR_ORG_SUBDOMAIN>.develop.my.salesforce.com/services/oauth2/token`
> * **For Production Orgs:** Point to your production domain: `https://<YOUR_PRODUCTION_DOMAIN>.my.salesforce.com/services/oauth2/token`
>
> **AI Model Configuration (`GEMINI_MODEL`):**
> By default, the bot uses `gemini-3.1-flash-lite` for cost-effective OCR and parsing. You can target any other Gemini model (such as `gemini-1.5-pro` or `gemini-2.5-flash`) by adding the `GEMINI_MODEL` variable to `.dev.vars` or Cloudflare secrets.

> [!TIP]
> Add `.dev.vars` to your `.gitignore` file to ensure you never commit API keys or Salesforce credentials.

### Production Environment Secrets
Run the following commands to add your API keys securely to Cloudflare’s production servers:
```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put UPSTASH_VECTOR_REST_URL
npx wrangler secret put UPSTASH_VECTOR_REST_TOKEN
npx wrangler secret put SF_CLIENT_ID
npx wrangler secret put SF_CLIENT_SECRET
npx wrangler secret put SF_LOGIN_URL
# Optional secrets
npx wrangler secret put GEMINI_MODEL
npx wrangler secret put ALLOWED_TELEGRAM_USERS
```

---

## 📝 Step 4: Webhook Handler Script (`src/index.ts`)

[Omitted detailed code block for brevity, see src/index.ts for the latest active codebase]

---

## 🚀 Step 5: Deploying & Wiring Up Webhooks

### 1. Deploy the Cloudflare Worker
Deploy your project live to the edge:
```bash
npx wrangler deploy
```
Copy the outputted live URL (e.g. `https://crmbot.YOUR_SUBDOMAIN.workers.dev`).

### 2. Register Webhook with Telegram
Register your live URL with Telegram to start routing bot chat events to your Worker:
```bash
curl -X POST "https://api.telegram.org/bot<YOUR_TELEGRAM_BOT_TOKEN>/setWebhook?url=https://crmbot.YOUR_SUBDOMAIN.workers.dev"
```

---

## 🛠️ Step 6: Troubleshooting Common Errors

### 1. Error: `no client credentials user enabled`
* **Cause:** The Client Credentials flow is enabled on the Connected App, but no user has been assigned to execute the API actions.
* **Solution:** Go to Salesforce Setup ➡️ Manage Connected Apps ➡️ Edit Policies for your app. In the **Client Credentials Flow** section, set the **Run As** field to your Admin user and click Save.

### 2. Error: `request not supported on this domain`
* **Cause:** Trying to authenticate with the Client Credentials flow using the generic `login.salesforce.com` server.
* **Solution:** Ensure your `SF_LOGIN_URL` is pointing directly to your org's custom subdomain (e.g. `https://your-domain-dev-ed.develop.my.salesforce.com/services/oauth2/token`).

### 3. Error: `Buffer is not defined` or `crypto` missing
* **Cause:** The `jsforce` library was used in older implementations, dragging in incompatible Node.js bindings.
* **Solution:** Use the native `fetch` requests detailed in the code block above instead of importing `jsforce`.
