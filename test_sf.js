const fs = require('fs');
const path = require('path');

function loadDevVars() {
  const envPath = path.join(__dirname, '.dev.vars');
  if (!fs.existsSync(envPath)) {
    console.error('.dev.vars file not found!');
    process.exit(1);
  }
  const content = fs.readFileSync(envPath, 'utf8');
  const vars = {};
  content.split('\n').forEach(line => {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*["']?(.*?)["']?\s*$/);
    if (match) {
      vars[match[1]] = match[2];
    }
  });
  return vars;
}

async function tryClientCredentials(env) {
  console.log(`\nTesting modern Client Credentials Flow...`);

  const loginParams = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.SF_CLIENT_ID,
    client_secret: env.SF_CLIENT_SECRET
  });

  const loginUrl = env.SF_LOGIN_URL || 'https://rohit-vaghela-dev-ed.develop.my.salesforce.com/services/oauth2/token';
  console.log("Login URL:", loginUrl);

  try {
    const response = await fetch(loginUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: loginParams.toString()
    });

    const status = response.status;
    const body = await response.text();

    console.log(`Status: ${status}`);
    console.log(`Body: ${body}`);

    if (response.ok) {
      console.log(`✅ SUCCESS! Client Credentials Flow authenticated successfully.`);
      return true;
    } else {
      console.log(`❌ Failed Client Credentials Flow.`);
      return false;
    }
  } catch (err) {
    console.error(`Error during Client Credentials Flow:`, err.message);
    return false;
  }
}

async function tryUsernamePassword(env, useToken) {
  const label = useToken ? "WITH Security Token" : "WITHOUT Security Token";
  console.log(`\nTesting legacy Username-Password Flow ${label}...`);

  const password = useToken ? (env.SF_PASSWORD + env.SF_TOKEN) : env.SF_PASSWORD;

  const loginParams = new URLSearchParams({
    grant_type: 'password',
    client_id: env.SF_CLIENT_ID,
    client_secret: env.SF_CLIENT_SECRET,
    username: env.SF_USERNAME,
    password: password
  });

  const loginUrl = 'https://login.salesforce.com/services/oauth2/token';

  try {
    const response = await fetch(loginUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: loginParams.toString()
    });

    const status = response.status;
    const body = await response.text();

    console.log(`Status: ${status}`);
    console.log(`Body: ${body}`);

    if (response.ok) {
      console.log(`✅ Success ${label}!`);
      return true;
    } else {
      console.log(`❌ Failed ${label}.`);
      return false;
    }
  } catch (err) {
    console.error(`Error during ${label}:`, err.message);
    return false;
  }
}

async function run() {
  const env = loadDevVars();
  console.log("Diagnostic starting...");
  
  // Test 1: Client Credentials Flow (Modern & Preferred)
  const successCC = await tryClientCredentials(env);
  if (successCC) return;

  // Test 2: Username-Password with Token
  const successWith = await tryUsernamePassword(env, true);
  if (successWith) return;

  // Test 3: Username-Password without Token
  const successWithout = await tryUsernamePassword(env, false);
  if (successWithout) return;

  console.log("\n❌ All authentication flows failed.");
}

run();
