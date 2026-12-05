// OTHUOMA BOT

require('dotenv').config({ path: './.Env' });
const {
  default: ravenConnect,
  Browsers,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadContentFromMessage,
  jidNormalizedUser,
  getContentType,
} = require("wolfsocket");

const pino = require("pino");
const { Boom } = require("@hapi/boom");
const fs = require("fs");
const path = require('path');
const express = require("express");
const chalk = require("chalk");
const FileType = require("file-type");
const figlet = require("figlet");
const app = express();
const logger = pino({ level: 'silent' });
const { session, port, botname } = require("./set.js");
const { owner } = require("./set.js");
const { reportBadMac } = require('./lib/silaAgent');
const debugDashboard = require('./lib/debug-dashboard');
const { shouldProcessStatusUpsert } = require('./lib/status-event-policy');
const makeInMemoryStore = require('./store/store.js'); 
const store = makeInMemoryStore({ logger: logger.child({ stream: 'store' }) });
global.silaStore = store;
const color = (text, color) => !color ? chalk.green(text) : chalk.keyword(color)(text);
const SESSION_DB_URL = process.env.SESSION_DB_URL || '';

async function resolveWhatsAppVersion() {
  try {
    const options = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(10000) }
      : {};
    const live = await fetchLatestWaWebVersion(options);
    if (Array.isArray(live?.version) && live.version.length === 3 && live.isLatest) {
      console.log(`[SILA] Using live WhatsApp Web v${live.version.join('.')}`);
      return live.version;
    }
    console.warn(`[SILA] Live WhatsApp Web version unavailable: ${live?.error?.message || 'invalid version response'}`);
  } catch (error) {
    console.warn(`[SILA] Live WhatsApp Web version lookup failed: ${error.message || error}`);
  }

  try {
    const maintained = await fetchLatestBaileysVersion();
    if (Array.isArray(maintained?.version) && maintained.version.length === 3) {
      console.log(`[SILA] Using Baileys-maintained WA v${maintained.version.join('.')}; isLatest=${maintained.isLatest}`);
      return maintained.version;
    }
    console.warn('[SILA] Baileys-maintained version lookup returned an invalid version.');
  } catch (error) {
    console.warn(`[SILA] Baileys-maintained version lookup failed: ${error.message || error}`);
  }

  const fallback = [2, 3000, 1040735178];
  console.warn(`[SILA] Using last-resort WhatsApp version ${fallback.join('.')}`);
  return fallback;
}

const silaRuntime = {
  activeClient: null,
  connectionOpen: false,
  processingPaused: false,
  starting: false,
  reconnectTimer: null,
  reconnectInFlight: false,
  reconnectAttempt: 0,
  generation: 0,
  badMacTimes: [],
  lastBadMacNotice: 0,
  lastMemoryNotice: 0,
  memoryRestartedAt: 0,
  memoryTimer: null,
  pruneTimer: null,
  autobioTimer: null,
  credentialSaveQueue: Promise.resolve()
};

function isBadMac(error) {
  return /bad\s*mac|mac\s*(?:error|mismatch|invalid)|message.*authentication.*failed/i.test(String(error?.stack || error?.message || error || ''));
}

function serializeCredentialSave(saveCreds) {
  silaRuntime.credentialSaveQueue = silaRuntime.credentialSaveQueue
    .catch(() => {})
    .then(() => saveCreds())
    .catch(error => console.error('[SILA AUTH] serialized credential save failed:', error.message || error));
  return silaRuntime.credentialSaveQueue;
}

function createOutgoingQueue(rawSendMessage, concurrency = 3, maxQueue = 100) {
  const queue = [];
  let active = 0;
  const drain = () => {
    while (active < concurrency && queue.length) {
      queue.sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);
      const item = queue.shift();
      active += 1;
      Promise.resolve(rawSendMessage(item.jid, item.content, item.options))
        .then(item.resolve, item.reject)
        .finally(() => { active -= 1; drain(); });
    }
  };
  const enqueue = (jid, content, options, priority = 0) => {
    if (queue.length >= maxQueue) {
      if (priority > 0 && queue.length) {
        const dropped = queue.shift();
        dropped.resolve(null);
      } else {
        return Promise.resolve(null);
      }
    }
    return new Promise((resolve, reject) => {
    queue.push({ jid, content, options, priority, resolve, reject, createdAt: Date.now() });
    drain();
    });
  };
  return { enqueue, size: () => queue.length, active: () => active };
}

function createTaskLimiter(concurrency = 2, maxQueue = 100) {
  const queue = [];
  let active = 0;
  const drain = () => {
    while (active < concurrency && queue.length) {
      const task = queue.shift();
      active += 1;
      Promise.resolve().then(task.run).then(task.resolve, task.reject).finally(() => { active -= 1; drain(); });
    }
  };
  return {
    run: fn => {
      if (queue.length >= maxQueue) return Promise.resolve(false);
      return new Promise((resolve, reject) => { queue.push({ run: fn, resolve, reject }); drain(); });
    },
    size: () => queue.length,
    active: () => active
  };
}

function scheduleReconnect(reason, currentClient) {
  if (silaRuntime.reconnectTimer || silaRuntime.reconnectInFlight || silaRuntime.starting) return;
  silaRuntime.processingPaused = true;
  silaRuntime.connectionOpen = false;
  silaRuntime.reconnectInFlight = true;
  silaRuntime.reconnectAttempt = Math.min(silaRuntime.reconnectAttempt + 1, 6);
  const delay = Math.min(30000, 1000 * (2 ** (silaRuntime.reconnectAttempt - 1)));
  console.log(`[SILA RECOVERY] reconnect scheduled in ${delay}ms: ${reason}`);
  try { currentClient?.end?.(new Error(`SILA reconnect: ${reason}`)); } catch (error) {
    console.error('[SILA RECOVERY] socket close failed:', error.message || error);
  }
  silaRuntime.reconnectTimer = setTimeout(async () => {
    silaRuntime.reconnectTimer = null;
    silaRuntime.reconnectInFlight = false;
    await startRavenWithRecovery('reconnect');
  }, delay);
}

async function startRavenWithRecovery(source) {
  try {
    return await startRaven();
  } catch (error) {
    silaRuntime.starting = false;
    silaRuntime.connectionOpen = false;
    console.error(`[SILA RECOVERY] ${source} startup failed:`, error.stack || error);
    scheduleReconnect(`${source} startup failure`, silaRuntime.activeClient);
    return null;
  }
}

async function handleBadMacError(client, error, source) {
  if (!isBadMac(error)) return false;
  const now = Date.now();
  silaRuntime.badMacTimes = silaRuntime.badMacTimes.filter(time => now - time < 120000);
  silaRuntime.badMacTimes.push(now);
  if (now - silaRuntime.lastBadMacNotice > 30000) {
    silaRuntime.lastBadMacNotice = now;
    try { await reportBadMac(client, owner?.[0], silaRuntime.badMacTimes.length, source); } catch (reportError) {
      console.error('[SILA RECOVERY] Bad MAC notice failed:', reportError.message || reportError);
    }
  }
  if (source === 'message processing') {
    console.warn('[SILA RECOVERY] Bad MAC during message processing; keeping the WhatsApp socket open and relying on Baileys retry handling.');
    return true;
  }
  if (silaRuntime.badMacTimes.length >= 2) {
    try { await reportBadMac(client, owner?.[0], silaRuntime.badMacTimes.length, 'trying a guarded session restart'); } catch (reportError) {
      console.error('[SILA RECOVERY] Bad MAC restart notice failed:', reportError.message || reportError);
    }
    scheduleReconnect('repeated Bad MAC errors', client);
  } else {
    scheduleReconnect('Bad MAC detected', client);
  }
  return true;
}

async function authentication() {
  try {
    const sessionDir = path.join(__dirname, 'session');
    const credPath = path.join(sessionDir, 'creds.json');

    if (!session || typeof session !== 'string' || session.trim() === '') {
      throw new Error('SESSION env variable is missing or empty. Set it in your environment.');
    }

    const delimiterIndex = session.indexOf(':~');
    if (delimiterIndex === -1) {
      throw new Error('Invalid session format. Expected: OTHUOMA BOT:~<key>');
    }

    const header = session.slice(0, delimiterIndex);
    const payload = session.slice(delimiterIndex + 2).trim();

    if (header !== 'OTHUOMA BOT') {
      throw new Error(`Invalid session header "${header}". Expected "OTHUOMA BOT".`);
    }

    if (!payload) {
      throw new Error(`Session payload is empty after the ${header}:~ prefix.`);
    }

    let credsJson;

    if (/^[0-9A-F]{8}$/.test(payload)) {
      console.log('🔑 Short key detected — fetching from central DB...');
      if (!SESSION_DB_URL) {
        throw new Error('SESSION_DB_URL is required when using an 8-character session key.');
      }
      const { Pool } = require('pg');
      const pool = new Pool({
        connectionString: SESSION_DB_URL,
        ssl: { rejectUnauthorized: false }
      });
      try {
        const result = await pool.query(
          'SELECT creds FROM sessions WHERE session_key = $1',
          [payload]
        );
        if (!result.rows.length) {
          throw new Error(`Session key "${payload}" not found. Re-generate your session at the session generator.`);
        }
        credsJson = result.rows[0].creds;
        console.log('✅ Session successfully fetched from central DB.');
      } finally {
        await pool.end();
      }
    } else {
      console.log('🔑 Legacy base64 session — decoding...');
      credsJson = Buffer.from(payload, 'base64').toString('utf8');
      try {
        JSON.parse(credsJson);
      } catch (_) {
        throw new Error('Session data is not valid JSON after decoding. Re-generate your session.');
      }
    }

    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }

    fs.writeFileSync(
      credPath,
      typeof credsJson === 'string' ? credsJson : JSON.stringify(credsJson),
      'utf8'
    );
    console.log('✅ Session decoded and loaded successfully');

  } catch (error) {
    console.error('❌ Session Error:', error.message);
    process.exit(1);
  }
}

async function startRaven() {
  if (silaRuntime.starting || (silaRuntime.activeClient && silaRuntime.connectionOpen)) {
    console.log('[SILA RUNTIME] start skipped: an active socket already exists.');
    return silaRuntime.activeClient;
  }
  silaRuntime.starting = true;
  const Events                   = require('./action/events');
  const { smsg }                 = require('./lib/ravenfunc');
  const { initializeDatabase }   = require('./database/config');
  const fetchSettings            = require('./database/fetchSettings');
  const { startPeriodicCleanup } = require('./lib/antidelete');

  try {
        await initializeDatabase();
        console.log("✅ Database initialized successfully.");
      } catch (err) {
        console.error("❌ Failed to initialize database:", err.message || err);
  }
  
  let autobio, autolike, autoview, mode, prefix, anticall;

  try {
    const settings = await fetchSettings();
    console.log("😴 settings object:", settings);
    ({ autobio, autolike, autoview, mode, prefix, anticall } = settings);
    console.log("✅ Settings loaded successfully.... indexfile");
  } catch (error) {
    console.error("❌ Failed to load settings:...indexfile", error.message || error);
    throw error;
  }

  const { state, saveCreds } = await useMultiFileAuthState('session');
  const version = await resolveWhatsAppVersion();
  console.log(
    color(
      figlet.textSync(botname, {
        font: "Standard",
        horizontalLayout: "default",
        verticalLayout: "default",
        whitespaceBreak: false,
      }),
      "green"
    )
  );

  const client = ravenConnect({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: Browsers.windows("Chrome"),
    auth: state,
    syncFullHistory: false,
    // Match SUKUNA's bounded retry cadence without deleting any peer session.
    keepAliveIntervalMs: 25_000,
    retryRequestDelayMs: 1000,
    maxMsgRetryCount: 2,
    enableAutoSessionRecreation: false,
  });

  const generation = ++silaRuntime.generation;
  const rawSendMessage = client.sendMessage.bind(client);
  const outgoingQueue = createOutgoingQueue(async (jid, content, options) => {
    const sent = await rawSendMessage(jid, content, options);
    setImmediate(() => {
      debugDashboard.captureOutgoing(jid, content, sent, { client, store }).catch(error =>
        console.warn('[DEBUG DASHBOARD] outgoing capture failed:', error.message || error)
      );
    });
    return sent;
  }, 3);
  const backgroundTasks = createTaskLimiter(2);
  client.sendMessageFast = (jid, content, options) => outgoingQueue.enqueue(jid, content, options, 100);
  client.sendMessage = (jid, content, options) => outgoingQueue.enqueue(jid, content, options, 0);
  client.__silaGeneration = generation;
  client.__silaQueue = outgoingQueue;
  client.runSilaBackground = task => backgroundTasks.run(task);
  silaRuntime.activeClient = client;
  silaRuntime.starting = false;

  if (!silaRuntime.memoryTimer) {
    silaRuntime.memoryTimer = setInterval(async () => {
      const memory = process.memoryUsage();
      const limitMb = Number(process.env.SILA_MEMORY_LIMIT_MB || 512);
      const usedMb = Math.round(memory.rss / 1024 / 1024);
      const now = Date.now();
      if (usedMb >= Math.round(limitMb * 0.85) && now - silaRuntime.lastMemoryNotice > 10 * 60 * 1000) {
        silaRuntime.lastMemoryNotice = now;
        console.warn(`[SILA RUNTIME] memory pressure: ${usedMb}MB RSS (limit ${limitMb}MB)`);
        try {
          await client.sendMessageFast(`${owner?.[0]}@s.whatsapp.net`, {
            text: `✦ SILA system monitor: memory usage is high (${usedMb}MB RSS). Background work is being controlled while I keep command replies prioritized.`
          });
        } catch (error) {
          console.error('[SILA RUNTIME] memory notice failed:', error.message || error);
        }
      }
      if (usedMb >= Math.round(limitMb * 0.95) && now - silaRuntime.memoryRestartedAt > 10 * 60 * 1000) {
        silaRuntime.memoryRestartedAt = now;
        if (typeof global.gc === 'function') global.gc();
        scheduleReconnect('memory pressure graceful recovery', client);
      }
    }, 30000);
    silaRuntime.memoryTimer.unref?.();
  }

  store.bind(client.ev);
  
  if (silaRuntime.pruneTimer) clearInterval(silaRuntime.pruneTimer);
  silaRuntime.pruneTimer = setInterval(() => {
  try {
    store.pruneAll(50);
  } catch (e) {
    console.error('store prune error:', e.message);
  }
}, 10 * 60 * 1000);
  
  client.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection) debugDashboard.setSocketState(connection);
    if (connection === 'close') {
      let reason = new Boom(lastDisconnect?.error)?.output.statusCode;
      if (reason === 405) {
        const disconnectError = lastDisconnect?.error;
        const disconnectData = disconnectError?.data || disconnectError?.output?.payload;
        const protocolReason = typeof disconnectData === 'object' && disconnectData
          ? disconnectData.reason || disconnectData.code || 'n/a'
          : 'n/a';
        const protocolLocation = typeof disconnectData === 'object' && disconnectData
          ? disconnectData.location || 'n/a'
          : 'n/a';
        console.error(`[SILA RECOVERY] 405 details: message=${disconnectError?.message || 'Connection Failure'}; protocolReason=${protocolReason}; location=${protocolLocation}; waVersion=${version.join('.')} (isLatest=${isLatest})`);
      }
      if (await handleBadMacError(client, lastDisconnect?.error, 'connection close')) return;
      if (silaRuntime.activeClient !== client || silaRuntime.generation !== generation) return;
      silaRuntime.connectionOpen = false;
      if (reason === DisconnectReason.badSession) {
        console.log(`Bad Session File, Please Delete Session and Scan Again`);
        scheduleReconnect('bad session state', client);
      } else if (reason === DisconnectReason.connectionClosed) {
        console.log("Connection closed, reconnecting....");
        scheduleReconnect('connection closed', client);
      } else if (reason === DisconnectReason.connectionLost) {
        console.log("Connection Lost from Server, reconnecting...");
        scheduleReconnect('connection lost', client);
      } else if (reason === DisconnectReason.connectionReplaced) {
        console.log("Connection Replaced, Another New Session Opened, Please Restart Bot");
        process.exit();
      } else if (reason === DisconnectReason.loggedOut) {
        console.log(`Device Logged Out, Please Delete Session_id and Scan Again.`);
        process.exit();
      } else if (reason === DisconnectReason.restartRequired) {
        console.log("Restart Required, Restarting...");
        scheduleReconnect('WhatsApp requested restart', client);
      } else if (reason === DisconnectReason.timedOut) {
        console.log("Connection TimedOut, Reconnecting...");
        scheduleReconnect('connection timeout', client);
      } else {
        console.log(`Unknown DisconnectReason: ${reason}|${connection}`);
        scheduleReconnect(`unknown disconnect ${reason}`, client);
      }
    } else if (connection === 'open') {
      if (silaRuntime.activeClient !== client || silaRuntime.generation !== generation) return;
      silaRuntime.connectionOpen = true;
      silaRuntime.processingPaused = false;
      silaRuntime.reconnectAttempt = 0;
      startPeriodicCleanup();
      console.log(color(`Congrats, ${botname} has successfully connected to this server`, "green"));
      console.log(color("Follow me on github as ilovekego", "red"));
      console.log(color("Text the bot number with menu to check my command list"));
      const Texxt = `✅ 𝗖𝗼𝗻𝗻𝗲𝗰𝘁𝗲𝗱 » »【${botname}】\n` +
                    `👥 𝗠𝗼𝗱𝗲 »» ${mode}\n` +
                    `👤 𝗣𝗿𝗲𝗳𝗶𝘅 »» ${prefix}\n` +
                    `👥 WhatsApp Group »» https://chat.whatsapp.com/F5GfuQCYkwUFWHU73cDxCn?s=cl&p=a&iam=2`;
      client.sendMessage(client.user.id, { text: Texxt });
    }
  });
  
  client.ev.on("creds.update", () => serializeCredentialSave(saveCreds));
  
  if (silaRuntime.autobioTimer) clearInterval(silaRuntime.autobioTimer);
  silaRuntime.autobioTimer = setInterval(async () => {
    try {
      const liveSettings = await fetchSettings();
      if (liveSettings.autobio === 'on') {
        const date = new Date();
        client.updateProfileStatus(
          `${date.toLocaleString('en-US', { timeZone: 'Africa/Nairobi' })} It's a ${date.toLocaleString('en-US', { weekday: 'long', timeZone: 'Africa/Nairobi' })}.`
        );
      }
    } catch (e) {
      console.error('autobio interval error:', e.message);
    }
  }, 10 * 1000);

  const queueStatusFallbacks = async (mek, statusMessage) => {
    if (!mek?.key || mek.key.remoteJid !== "status@broadcast") return false;
    const statusId = mek.key.id || 'unknown';
    const sender = mek.key.participant || mek.key.participantPn || mek.key.participantAlt || mek.key.remoteJidAlt || 'unknown';
    if (mek.key.fromMe) {
      console.log(`[SILA STATUS] id=${statusId} skipped: own status.`);
      return false;
    }
    console.log(`[SILA STATUS] received id=${statusId} sender=${sender} decrypted=${Boolean(statusMessage)}`);
    try {
      const statusAddressing = await import('./fallback/lib/status-addressing.js');
      const statusParticipant = await statusAddressing.resolveStatusParticipant(mek.key, client);
      if (!statusParticipant) {
        console.warn(`[SILA STATUS] id=${statusId} skipped: publisher PN could not be resolved for LID-safe status receipts/reactions.`);
        return false;
      }
      const [viewFallback, reactFallback] = await Promise.all([
        import('./fallback/commands/automation/autoviewstatus.js'),
        import('./fallback/commands/automation/autoreactstatus.js')
      ]);
      const statusKey = {
        id: mek.key.id,
        remoteJid: mek.key.remoteJid,
        participant: statusParticipant,
        participantPn: statusParticipant,
        remoteJidAlt: statusParticipant,
        fromMe: false
      };
      const shouldViewStatus = autoview === 'on' &&
        viewFallback.autoViewManager.enabled &&
        viewFallback.autoViewManager.config.settings?.markAsSeen !== false;
      const shouldReactStatus = autolike === 'on' && reactFallback.autoReactManager.enabled;
      const viewQueued = shouldViewStatus
        ? await viewFallback.handleAutoView(client, statusKey, statusMessage)
        : false;
      const reactQueued = shouldReactStatus
        ? await reactFallback.handleAutoReact(client, statusKey, { skipView: true })
        : false;
      console.log(`[SILA STATUS] id=${statusId} outcome view=${shouldViewStatus ? (viewQueued ? 'queued' : 'not-queued') : `off(global=${autoview},manager=${viewFallback.autoViewManager.enabled},markAsSeen=${viewFallback.autoViewManager.config.settings?.markAsSeen})`} react=${shouldReactStatus ? (reactQueued ? 'queued' : 'not-queued') : `off(global=${autolike},manager=${reactFallback.autoReactManager.enabled})`}`);
      return shouldViewStatus || shouldReactStatus;
    } catch (error) {
      console.error('[fallback status] automation error:', error?.stack || error);
      return false;
    }
  };

  let lastUndecryptedStubLogAt = 0;
  let suppressedUndecryptedStubCount = 0;
  client.ev.on("messages.upsert", async (chatUpdate) => {
    if (!Array.isArray(chatUpdate.messages)) return;
    for (const upsertMessage of chatUpdate.messages) {
      await (async () => {
        try {
          if (!upsertMessage) return;

          let mek = upsertMessage;
          if (!mek.message) {
            if (chatUpdate.type !== 'append' || mek.key?.remoteJid === 'status@broadcast') {
              setImmediate(() => {
                debugDashboard.captureMessage(mek, { client, store, upsertType: chatUpdate.type })
                  .catch(error => console.warn('[DEBUG DASHBOARD] inbound capture failed:', error.message || error));
              });
            }
            const statusStub = mek.key?.remoteJid === "status@broadcast" && !mek.key.fromMe;
            if (statusStub) {
              if (shouldProcessStatusUpsert(chatUpdate.type, mek) && !silaRuntime.processingPaused) {
                await queueStatusFallbacks(mek, undefined);
              } else {
                console.log(`[SILA STATUS] id=${mek.key.id || 'unknown'} skipped: undecrypted stub upsert=${chatUpdate.type || 'unknown'} recent=${shouldProcessStatusUpsert(chatUpdate.type, mek)} paused=${silaRuntime.processingPaused}.`);
              }
            }
            if (mek.messageStubType != null && mek.messageStubParameters?.length) {
              const now = Date.now();
              if (now - lastUndecryptedStubLogAt >= 60_000) {
                const reason = String(mek.messageStubParameters[0]).replace(/\s+/g, ' ').slice(0, 100);
                console.warn(`[SILA RECEIVE] Undecrypted messages are being skipped: sampleId=${mek.key?.id || 'unknown'} chat=${mek.key?.remoteJid || 'unknown'} timestamp=${mek.messageTimestamp || 'unknown'} upsert=${chatUpdate.type || 'unknown'} reason=${JSON.stringify(reason)} suppressedSinceLast=${suppressedUndecryptedStubCount}`);
                lastUndecryptedStubLogAt = now;
                suppressedUndecryptedStubCount = 0;
              } else {
                suppressedUndecryptedStubCount += 1;
              }
            }
            return;
          }

          if (chatUpdate.type === 'append' && !mek.key.fromMe) {
            if (mek.key.remoteJid === "status@broadcast") {
              setImmediate(() => {
                debugDashboard.captureMessage(mek, { client, store, upsertType: chatUpdate.type })
                  .catch(error => console.warn('[DEBUG DASHBOARD] status capture failed:', error.message || error));
              });
              if (shouldProcessStatusUpsert(chatUpdate.type, mek) && !silaRuntime.processingPaused) {
                console.log(`[SILA STATUS] id=${mek.key.id || 'unknown'} replaying recent offline-delivered append.`);
                await queueStatusFallbacks(mek, mek.message);
              } else {
                console.log(`[SILA STATUS] id=${mek.key.id || 'unknown'} skipped: stale or paused historical append.`);
              }
            }
            console.log(`[SILA RECEIVE] Ignoring historical inbound append: id=${mek.key.id || 'unknown'} timestamp=${mek.messageTimestamp || 'unknown'}`);
            return;
          }

          const isStatus = mek.key.remoteJid === "status@broadcast";
          setImmediate(() => {
            debugDashboard.captureMessage(mek, { client, store, upsertType: chatUpdate.type })
              .catch(error => console.warn('[DEBUG DASHBOARD] inbound capture failed:', error.message || error));
          });
          if (silaRuntime.processingPaused && !mek.key.fromMe) {
            if (isStatus) {
              console.log(`[SILA STATUS] id=${mek.key.id || 'unknown'} skipped: session processing is paused.`);
            }
            console.log('[SILA RUNTIME] message paused while the WhatsApp session recovers.');
            return;
          }

          mek.message = getContentType(mek.message) === "ephemeralMessage"
            ? mek.message.ephemeralMessage.message
            : mek.message;

          if (!isStatus && !mek.key.fromMe) {
            try {
              const { autoCaptureViewOnce } = require('./plugins/media');
              if (typeof autoCaptureViewOnce === 'function') {
                // Do not put view-once capture behind the shared background queue:
                // a busy queue can drop it before the owner-DM archive runs.
                setImmediate(() => {
                  autoCaptureViewOnce(client, mek).catch(error =>
                    console.error('[VIEW-ONCE] automatic capture failed:', error?.message || error)
                  );
                });
              }
            } catch (error) {
              console.error('[VIEW-ONCE] automatic listener error:', error?.message || error);
            }
          }

          // Status automation is delegated to its bounded fallback queues. These
          // outgoing actions use only the status key and do not mutate Signal sessions.
          if (isStatus && !mek.key.fromMe) {
            if (shouldProcessStatusUpsert(chatUpdate.type, mek)) {
              await queueStatusFallbacks(mek, mek.message);
            } else {
              console.log(`[SILA STATUS] id=${mek.key.id || 'unknown'} skipped: stale historical upsert type=${chatUpdate.type || 'unknown'}.`);
            }
          }

          if (!client.public && !mek.key.fromMe && chatUpdate.type === "notify") return;

          let m = smsg(client, mek, store);
          const raven = require("./blacks");
          raven(client, m, chatUpdate, store);

        } catch (err) {
          await handleBadMacError(client, err, 'message processing');
          console.log("Error in messages.upsert:", err);
        }
      })();
    }
  });
  
  const unhandledRejections = new Map();
  process.on("unhandledRejection", (reason, promise) => {
    unhandledRejections.set(promise, reason);
    console.log("Unhandled Rejection at:", promise, "reason:", reason);
  });
  process.on("rejectionHandled", (promise) => {
    unhandledRejections.delete(promise);
  });
  process.on("uncaughtException", function (err) {
    console.log("Caught exception: ", err);
  });

  client.ev.on("contacts.update", (update) => {
    for (let contact of update) {
      let id = jidNormalizedUser(contact.id);
      if (store && store.contacts) store.contacts[id] = { id, name: contact.notify };
    }
  });
  
  client.ev.on("contacts.upsert", (contacts) => {
    for (let contact of contacts) {
      const id = jidNormalizedUser(contact.id);
      if (store && store.contacts) store.contacts[id] = { id, name: contact.notify || contact.name || "" };
    }
  });

  client.ev.on("group-participants.update", async (update) => {
    await client.runSilaBackground(() => Events(client, update));
  });
  
  let lastTextTime = 0;
  const messageDelay = 5000;
  
  client.ev.on('call', async (callData) => {
    try {
      const liveSettings = await fetchSettings();
      if (liveSettings.anticall === 'on') {
        const callId = callData[0].id;
        const callerId = callData[0].from;
        const isGroup = callData[0].isGroup;
        if (isGroup) return;
        await client.rejectCall(callId, callerId);
        const currentTime = Date.now();
        if (currentTime - lastTextTime >= messageDelay) {
          await client.sendMessage(callerId, {
            text: "🚫 Anticall is active! Only text messages are allowed"
          });
          lastTextTime = currentTime;
        } else {
          console.log('Message skipped to prevent overflow');
        }
      }
    } catch (e) {
      console.error('anticall handler error:', e.message);
    }
  });
      
  client.getName = (jid, withoutContact = false) => {
    let id = jidNormalizedUser(jid);
    withoutContact = client.withoutContact || withoutContact;
    let v;
    if (id.endsWith("@g.us"))
      return new Promise(async (resolve) => {
        v = store.contacts[id] || {};
        if (!(v.name || v.subject)) v = client.groupMetadata(id) || {};
        resolve(v.name || v.subject || PhoneNumber("+" + id.replace("@s.whatsapp.net", "")).getNumber("international"));
      });
    else
      v = id === "0@s.whatsapp.net"
        ? { id, name: "WhatsApp" }
        : id === jidNormalizedUser(client.user.id)
          ? client.user
          : store.contacts[id] || {};
    return (withoutContact ? "" : v.name) || v.subject || v.verifiedName ||
      PhoneNumber("+" + jid.replace("@s.whatsapp.net", "")).getNumber("international");
  };

  client.public = true;
  client.serializeM = (m) => smsg(client, m, store);

  client.downloadMediaMessage = async (message) => {
    let mime = (message.msg || message).mimetype || '';
    let messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0];
    const stream = await downloadContentFromMessage(message, messageType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
    return buffer;
  };

  client.downloadAndSaveMediaMessage = async (message, filename, attachExtension = true) => {
    let quoted = message.msg ? message.msg : message;
    let mime = (message.msg || message).mimetype || '';
    let messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0];
    const stream = await downloadContentFromMessage(quoted, messageType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
    let type = await FileType.fromBuffer(buffer);
    if (!type) throw new Error(`Could not detect file type for: ${messageType}`);
    let baseName = filename || `media_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    let trueFileName = attachExtension ? (baseName + '.' + type.ext) : baseName;
    fs.writeFileSync(trueFileName, buffer);
    return trueFileName;
  };

  for (const method of ['downloadMediaMessage', 'downloadAndSaveMediaMessage']) {
    if (typeof client[method] === 'function' && !client[method].__silaBackgroundLimited) {
      const rawMethod = client[method].bind(client);
      const limitedMethod = (...args) => backgroundTasks.run(() => rawMethod(...args));
      limitedMethod.__silaBackgroundLimited = true;
      client[method] = limitedMethod;
    }
  }

  client.sendText = (jid, text, quoted = "", options) =>
    client.sendMessage(jid, { text: text, ...options }, { quoted });

  return client;
}

debugDashboard.mount(app, path.join(__dirname, 'pixel'));
app.get("/settings", async (req, res) => {
 try {
    const { botname, dev } = require('./set.js');
    const fetchSettings = require('./database/fetchSettings');
    const db = await fetchSettings();
    res.json({
      botname,
      dev,
      wapresence: db.wapresence || 'recording',
      menutype: db.menutype || 'video',
      mode:   db.mode   || 'public',
      prefix: db.prefix || '.'
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
      }
  });
app.get("/uptime", (req, res) => {
  res.json({ uptime: Math.floor(process.uptime()) });
});
app.listen(port, () => console.log(`Server listening on port http://localhost:${port}`));

authentication()
  .then(() => startRavenWithRecovery('initial'))
  .catch(error => {
    silaRuntime.starting = false;
    console.error('[SILA RUNTIME] startup failed:', error.stack || error);
  });

let file = require.resolve(__filename);
fs.watchFile(file, () => {
  fs.unwatchFile(file);
  console.log(chalk.redBright(`Update ${__filename}`));
  delete require.cache[file];
  require(file);
});
