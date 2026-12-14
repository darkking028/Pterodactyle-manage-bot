require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  MessageFlags,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  SectionBuilder,
  ThumbnailBuilder,
  ChannelType,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const axios = require('axios');
const WebSocket = require('ws');
const CATALOG = require('./catalog');

let PREFIX = process.env.PREFIX || '!';
const { DISCORD_TOKEN, OWNER_ID, PANEL_URL, PANEL_API_KEY, PANEL_CLIENT_KEY, LOCATION_ID, PANEL_ADMIN_EMAIL, PANEL_ADMIN_PASSWORD, LOG_CHANNEL_ID } = process.env;
// How many panel accounts one Discord user may create (owner is unlimited). 0 = unlimited.
const ACCOUNT_LIMIT = Number(process.env.ACCOUNT_LIMIT ?? 1);
// Default max servers per panel user (0 = unlimited). Override per user with the limit command.
const SERVER_LIMIT = Number(process.env.SERVER_LIMIT ?? 2);
const PAGE = 10; // servers per page in the list

for (const [k, v] of Object.entries({ DISCORD_TOKEN, OWNER_ID, PANEL_URL, PANEL_API_KEY })) {
  if (!v) { console.error(`Missing ${k} in .env`); process.exit(1); }
}

const PANEL = PANEL_URL.replace(/\/$/, '');
const headers = (key) => ({
  Authorization: `Bearer ${key}`,
  Accept: 'Application/vnd.pterodactyl.v1+json',
  'Content-Type': 'application/json',
});

// ---------- settings (config.json) ----------
// The client key can come from .env or be added from Discord with the setkey command
const CONFIG = path.join(__dirname, 'config.json');
const loadConfig = () => { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; } };
const config = loadConfig();
const saveConfig = () => { try { fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2)); } catch (e) { console.error('Could not save config.json:', e.message); } };
const getClientKey = () => config.clientKey || PANEL_CLIENT_KEY;

// Everything below is set from Discord with the settings command (.env values are only fallbacks)
config.settings = config.settings || {};
const S = config.settings;
if (S.prefix) PREFIX = S.prefix;
const getServerLimit = () => S.serverLimit ?? SERVER_LIMIT;
const getAccountLimit = () => S.accountLimit ?? ACCOUNT_LIMIT;
const getLogChannel = () => S.logChannelId ?? LOG_CHANNEL_ID;
// panel admin login: saved from Discord with the eggs command, or PANEL_ADMIN_EMAIL / PANEL_ADMIN_PASSWORD
const getCreds = () => ({ email: S.adminEmail || PANEL_ADMIN_EMAIL, password: S.adminPassword || PANEL_ADMIN_PASSWORD });

// Application API (admin key, ptla_): users, servers, suspend
const api = axios.create({ baseURL: PANEL + '/api/application', headers: headers(PANEL_API_KEY) });
// Client API (admin account key, ptlc_): power, live stats, console
const capi = axios.create({ baseURL: PANEL + '/api/client', headers: headers('missing') });
capi.interceptors.request.use((cfg) => {
  cfg.headers.Authorization = `Bearer ${getClientKey() || 'missing'}`;
  return cfg;
});

// ---------- automatic client key ----------
// If PANEL_ADMIN_EMAIL + PANEL_ADMIN_PASSWORD are in .env, the bot logs in once, creates its own
// client API key, stores it in config.json and re-creates it if it ever stops working.
async function createClientKey() {
  const cookies = {};
  const absorb = (res) => {
    for (const c of res.headers['set-cookie'] || []) {
      const kv = c.split(';')[0];
      const at = kv.indexOf('=');
      if (at > 0) cookies[kv.slice(0, at).trim()] = kv.slice(at + 1).trim();
    }
  };
  const cookieHeader = () => Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = (method, url, data) =>
    axios({
      method,
      url,
      data,
      baseURL: PANEL,
      validateStatus: () => true,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: PANEL,
        Referer: PANEL + '/auth/login',
        Cookie: cookieHeader(),
        'X-XSRF-TOKEN': decodeURIComponent(cookies['XSRF-TOKEN'] || ''),
      },
    }).then((r) => { absorb(r); return r; });

  await req('get', '/sanctum/csrf-cookie');
  const login = await req('post', '/auth/login', { user: getCreds().email, password: getCreds().password });
  if (login.status !== 200) {
    const why = login.data?.errors?.[0]?.detail || `HTTP ${login.status}`;
    throw new Error(`Panel login failed: ${why}`);
  }
  if (login.data?.data?.complete === false) {
    throw new Error(`That panel account uses 2FA, so the bot cannot log in. Add the key once with ${PREFIX}setkey instead.`);
  }
  const made = await req('post', '/api/client/account/api-keys', { description: 'CC Bot', allowed_ips: [] });
  const key = made.data?.meta?.secret_token;
  if (made.status !== 200 || !key) {
    const why = made.data?.errors?.[0]?.detail || `HTTP ${made.status}`;
    throw new Error(`Could not create the client key: ${why}`);
  }
  return key;
}

let keyJob = null;
function ensureClientKey({ force = false } = {}) {
  if (!force && getClientKey()) return Promise.resolve(true);
  if (!getCreds().email || !getCreds().password) return Promise.resolve(false);
  if (!keyJob) {
    keyJob = createClientKey()
      .then((key) => { config.clientKey = key; saveConfig(); console.log('Client API key created and saved.'); return true; })
      .finally(() => { keyJob = null; });
  }
  return keyJob;
}

// if the stored key stops working (deleted/expired), make a new one and retry once
capi.interceptors.response.use(undefined, async (err) => {
  const cfg = err.config;
  if (err.response?.status === 401 && cfg && !cfg._retried && getCreds().email && getCreds().password) {
    cfg._retried = true;
    try {
      await ensureClientKey({ force: true });
      return capi(cfg);
    } catch (e) {
      console.error('Auto client key refresh failed:', e.message);
    }
  }
  throw err;
});

// ---------- config: server types ----------
const TYPES = {
  vanilla: { env: 'EGG_VANILLA', ram: 2048, disk: 5120, label: 'Vanilla', emoji: '⛏️', desc: 'Minecraft · official server' },
  paper:   { env: 'EGG_PAPER',   ram: 2048, disk: 5120, label: 'Paper',   emoji: '📄', desc: 'Minecraft · plugins, fast' },
  fabric:  { env: 'EGG_FABRIC',  ram: 2048, disk: 5120, label: 'Fabric',  emoji: '🧵', desc: 'Minecraft · lightweight mods' },
  forge:   { env: 'EGG_FORGE',   ram: 3072, disk: 6144, label: 'Forge',   emoji: '🔨', desc: 'Minecraft · classic mods' },
  python:  { env: 'EGG_PYTHON',  ram: 512,  disk: 2048, label: 'Python',  emoji: '🐍', desc: 'Bot hosting · Python' },
  nodejs:  { env: 'EGG_NODEJS',  ram: 512,  disk: 2048, label: 'Node.js', emoji: '🟢', desc: 'Bot hosting · Node.js' },
};

const COLORS = { blue: 0x5865f2, yellow: 0xfee75c, green: 0x57f287, red: 0xed4245, orange: 0xf0a232 };
const V2 = MessageFlags.IsComponentsV2;
const EPHEMERAL = MessageFlags.Ephemeral;

// ---------- Components V2 helpers ----------
const text = (s) => new TextDisplayBuilder().setContent(s);
const divider = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

// opts: { subtitle: small grey line under the title, thumb: image URL shown at the right of the header, footer: small grey line }
function card(color, title, body, rows = [], opts = {}) {
  const c = new ContainerBuilder().setAccentColor(color);
  const head = opts.subtitle ? `## ${title}\n-# ${opts.subtitle}` : `## ${title}`;
  if (opts.thumb) {
    c.addSectionComponents(new SectionBuilder().addTextDisplayComponents(text(head)).setThumbnailAccessory(new ThumbnailBuilder().setURL(opts.thumb)));
  } else {
    c.addTextDisplayComponents(text(head));
  }
  if (body) c.addSeparatorComponents(divider()).addTextDisplayComponents(text(body));
  if (opts.footer) c.addTextDisplayComponents(text(`-# ${opts.footer}`));
  for (const r of rows) c.addActionRowComponents(r);
  return c;
}
const botAvatar = () => client.user?.displayAvatarURL?.({ size: 128 });
const v2 = (c, extra = 0) => ({ components: [c], flags: V2 | extra }); // new messages
const upd = (c) => ({ components: [c] });                              // edits

const rowOf = (...components) => new ActionRowBuilder().addComponents(...components);
const btn = (cid, label, style, disabled = false) =>
  new ButtonBuilder().setCustomId(cid).setLabel(label).setStyle(style).setDisabled(disabled);
const linkRow = (label, url) => rowOf(new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url));

// Turn any panel/network error into something readable
function errText(e) {
  const detail = e.response?.data?.errors?.map((x) => x.detail).join('\n');
  const s = e.response?.status;
  if (detail) return detail;
  if (s === 401 || s === 403) return `The panel rejected the API key (HTTP ${s}). Check the key and its permissions.`;
  if (s === 404) return 'Not found on the panel (HTTP 404). Check the ID and PANEL_URL.';
  if (s) return `The panel returned HTTP ${s}.`;
  return e.message;
}
const failCard = (e) => card(COLORS.red, '❌ Failed', errText(e));
const denyCard = (what) => card(COLORS.red, '❌ No permission', `Only the bot owner can ${what}.`);

const field = (id, label, { value, placeholder, required = true, paragraph = false } = {}) => {
  const input = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(required);
  if (paragraph) input.setMaxLength(4000);
  if (value !== undefined) input.setValue(String(value));
  if (placeholder) input.setPlaceholder(placeholder);
  return rowOf(input);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unix = (ms) => Math.floor(ms / 1000);

// Optional audit log: set LOG_CHANNEL_ID in .env and every important action is posted there
async function audit(title, body, color = COLORS.blue) {
  const logId = getLogChannel();
  if (!logId) return;
  try {
    const ch = await client.channels.fetch(logId);
    await ch.send(v2(card(color, title, body)));
  } catch (e) { console.error('Audit log failed:', e.message); }
}
async function dmUser(discordId, payload) {
  try { const u = await client.users.fetch(discordId); await u.send(payload); return true; } catch { return false; }
}

// ---------- account store (accounts.json) ----------
// { [discordId]: [ { id, username } ] }  - links a Discord user to the panel accounts they made
const STORE = path.join(__dirname, 'accounts.json');
const loadStore = () => { try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { return {}; } };
const saveStore = (d) => { try { fs.writeFileSync(STORE, JSON.stringify(d, null, 2)); } catch (e) { console.error('Could not save accounts.json:', e.message); } };

// ---------- panel API (application) ----------
async function findUser(ref) {
  if (/^\d+$/.test(ref)) {
    const r = await api.get(`/users/${ref}`);
    return r.data.attributes;
  }
  const r = await api.get('/users', { params: { 'filter[email]': ref } });
  if (!r.data.data.length) throw new Error(`No panel user with email ${ref}`);
  return r.data.data[0].attributes;
}

async function createAccount({ first, last, username, email, password }) {
  const r = await api.post('/users', { email, username, first_name: first, last_name: last, password });
  return r.data.attributes;
}

async function setUserPassword(panelUserId, password) {
  const r = await api.get(`/users/${panelUserId}`);
  const a = r.data.attributes;
  await api.patch(`/users/${panelUserId}`, {
    email: a.email,
    username: a.username,
    first_name: a.first_name,
    last_name: a.last_name,
    language: a.language || 'en',
    password,
  });
  return a;
}

async function userServers(panelUserId) {
  const r = await api.get(`/users/${panelUserId}`, { params: { include: 'servers' } });
  return (r.data.attributes.relationships?.servers?.data || []).map((x) => x.attributes);
}

// Eggs are found by name on the panel (Vanilla, Paper, Fabric, Forge, Python, Node). Override them in settings.
const EGG_MATCH = { vanilla: /vanilla/i, paper: /paper/i, fabric: /fabric/i, forge: /forge/i, python: /python/i, nodejs: /node/i };
let eggCache = { at: 0, list: [] };
async function allEggs() {
  if (Date.now() - eggCache.at < 60000 && eggCache.list.length) return eggCache.list;
  const r = await api.get('/nests', { params: { include: 'eggs', per_page: 50 } });
  const list = [];
  for (const n of r.data.data) {
    for (const e of n.attributes.relationships?.eggs?.data || []) {
      list.push({ nest: n.attributes.id, nestName: n.attributes.name, id: e.attributes.id, name: e.attributes.name });
    }
  }
  eggCache = { at: Date.now(), list };
  return list;
}
async function eggFor(type) {
  const set = (S.eggs || {})[type] || process.env[TYPES[type].env];
  if (set) return set;
  const hit = (await allEggs()).find((e) => EGG_MATCH[type].test(e.name));
  if (!hit) throw new Error(`No ${TYPES[type].label} egg found on the panel. Pick one in ${PREFIX}settings → Eggs.`);
  return `${hit.nest}:${hit.id}`;
}
async function getLocation() {
  const set = S.locationId ?? LOCATION_ID;
  if (set) return Number(set);
  const r = await api.get('/locations');
  const list = r.data.data.map((x) => x.attributes);
  if (list.length === 1) { S.locationId = list[0].id; saveConfig(); return list[0].id; }
  throw new Error(`Choose the deploy location in ${PREFIX}settings first.`);
}

async function loadEgg(type) {
  const [nest, egg] = (await eggFor(type)).split(':').map(Number);
  if (!nest || !egg) throw new Error(`Invalid egg setting for ${TYPES[type].label}. Pick one in ${PREFIX}settings → Eggs.`);
  const e = await api.get(`/nests/${nest}/eggs/${egg}`, { params: { include: 'variables' } });
  const a = e.data.attributes;
  const environment = {};
  for (const v of a.relationships?.variables?.data || []) {
    environment[v.attributes.env_variable] = v.attributes.default_value;
  }
  return {
    egg,
    image: a.docker_image || Object.values(a.docker_images || {})[0],
    startup: a.startup,
    environment,
  };
}

async function getAddress(serverId) {
  try {
    const r = await api.get(`/servers/${serverId}`, { params: { include: 'allocations' } });
    const a = r.data.attributes.relationships?.allocations?.data?.[0]?.attributes;
    return a ? `${a.alias || a.ip}:${a.port}` : null;
  } catch { return null; }
}

// Full deploy: find user -> load egg -> create server. onStep(n) reports progress.
async function deployServer({ type, name, userRef, ram, cpu, disk, backups = 1, databases = 1, allocations = 1 }, onStep = async () => {}) {
  await onStep(0);
  const user = await findUser(userRef);
  await checkServerLimit(user.id);
  await onStep(1);
  const egg = await loadEgg(type);
  await onStep(2);
  const locationId = await getLocation();
  const r = await api.post('/servers', {
    name,
    user: user.id,
    egg: egg.egg,
    docker_image: egg.image,
    startup: egg.startup,
    environment: egg.environment,
    limits: { memory: ram, swap: 0, disk, io: 500, cpu },
    feature_limits: { databases, backups, allocations },
    deploy: { locations: [locationId], dedicated_ip: false, port_range: [] },
    start_on_completion: true,
  });
  const server = r.data.attributes;
  const address = await getAddress(server.id);
  return { type, name, user, server, address, ram, cpu, disk, backups, databases, allocations, url: `${PANEL}/server/${server.identifier}` };
}

// ---------- suspend / unsuspend ----------
async function suspendUserServers(panelUserId) {
  let n = 0;
  for (const s of await userServers(panelUserId)) {
    if (!s.suspended) { await api.post(`/servers/${s.id}/suspend`); n++; }
  }
  return n;
}
async function unsuspendUserServers(panelUserId) {
  let n = 0;
  for (const s of await userServers(panelUserId)) {
    if (s.suspended) { await api.post(`/servers/${s.id}/unsuspend`); n++; }
  }
  return n;
}

// ---------- server creation limit ----------
const serverLimitFor = (panelId) => {
  const custom = (config.serverLimits || {})[panelId];
  return custom !== undefined ? custom : getServerLimit();
};
async function checkServerLimit(panelId) {
  const limit = serverLimitFor(panelId);
  if (!limit) return;
  const used = (await userServers(panelId)).length;
  if (used >= limit) {
    throw new Error(`Server limit reached (${used}/${limit}). Raise it with ${PREFIX}limit <user> <number>.`);
  }
}

// Change a server's RAM / CPU / disk (blank values keep the current limit)
async function resizeServer(nid, { ram, cpu, disk }) {
  const r = await api.get(`/servers/${nid}`);
  const a = r.data.attributes;
  const l = a.limits || {};
  await api.patch(`/servers/${nid}/build`, {
    allocation: a.allocation,
    memory: ram ?? l.memory,
    swap: l.swap ?? 0,
    disk: disk ?? l.disk,
    io: l.io ?? 500,
    cpu: cpu ?? l.cpu,
    threads: l.threads ?? null,
    ...(l.oom_disabled !== undefined && { oom_disabled: l.oom_disabled }),
    feature_limits: a.feature_limits || { databases: 1, allocations: 1, backups: 1 },
  });
  return { ram: ram ?? l.memory, cpu: cpu ?? l.cpu, disk: disk ?? l.disk };
}

// Resolve "@mention", a Discord ID, a panel email or a panel user ID to panel user IDs
async function resolveTarget(arg) {
  const m = /^<@!?(\d+)>$/.exec(arg) || (/^\d{15,}$/.test(arg) ? [null, arg] : null);
  if (m) {
    const list = loadStore()[m[1]] || [];
    if (!list.length) throw new Error(`<@${m[1]}> has no panel account made through the bot. Use their panel email or ID instead.`);
    return { ids: list.map((a) => a.id), label: `<@${m[1]}>` };
  }
  const u = await findUser(arg);
  return { ids: [u.id], label: `**${u.username}**` };
}

// ---------- server lists ----------
// identifier -> { id (numeric), name, suspended }  (filled whenever servers are listed)
const known = new Map();
const remember = (list) => { for (const s of list) known.set(s.identifier, { id: s.id, name: s.name, suspended: s.suspended }); };

async function fetchAllServers() {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await api.get('/servers', { params: { per_page: 100, page, include: 'allocations,user' } });
    for (const x of r.data.data) {
      const a = x.attributes;
      const allocs = (a.relationships?.allocations?.data || []).map((y) => y.attributes);
      const al = allocs.find((y) => y.id === a.allocation) || allocs[0];
      out.push({
        id: a.id,
        identifier: a.identifier,
        name: a.name,
        suspended: !!a.suspended,
        userId: a.user,
        cpuLimit: a.limits?.cpu,
        memory: a.limits?.memory,
        disk: a.limits?.disk,
        username: a.relationships?.user?.attributes?.username,
        address: al ? `${al.alias || al.ip}:${al.port}` : null,
      });
    }
    if (page >= (r.data.meta?.pagination?.total_pages || 1)) break;
  }
  remember(out);
  return out;
}

// filterKey: 'all' | 'me' | 'u:<panelId>[,<panelId>]'
async function getList(discordId, filterKey) {
  if (discordId !== OWNER_ID) {
    const out = [];
    for (const acc of loadStore()[discordId] || []) {
      for (const s of await userServers(acc.id)) {
        out.push({ id: s.id, identifier: s.identifier, name: s.name, suspended: !!s.suspended, userId: acc.id, username: acc.username, address: null });
      }
    }
    remember(out);
    return out;
  }
  const all = await fetchAllServers();
  if (filterKey.startsWith('u:')) {
    const ids = filterKey.slice(2).split(',').map(Number);
    return all.filter((s) => ids.includes(s.userId));
  }
  return all;
}

async function canAccess(discordId, identifier) {
  if (discordId === OWNER_ID) return true;
  return (await getList(discordId, 'me')).some((s) => s.identifier === identifier);
}

async function numericId(identifier) {
  const k = known.get(identifier);
  if (k?.id) return k.id;
  const r = await capi.get(`/servers/${identifier}`);
  return r.data.attributes.internal_id;
}

// remembers which page/filter each manager message is showing
const view = new Map();
const defaultView = (isOwner) => ({ page: 0, filterKey: isOwner ? 'all' : 'me' });

// ---------- formatting ----------
const specsLine = (s) => `${s.ram} MB RAM · ${s.cpu}% CPU · ${s.disk} MB disk`;
const limitsLine = (s) => `💾 ${s.backups} backup(s) · 🗄️ ${s.databases} database(s) · 🔌 ${s.allocations} allocation(s)`;
const bar = (pct) => {
  const n = Math.max(0, Math.min(10, Math.round((pct || 0) / 10)));
  return '█'.repeat(n) + '░'.repeat(10 - n);
};
const fmt = (b) =>
  b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB`
  : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB`
  : b >= 1024 ? `${Math.round(b / 1024)} KB`
  : `${b} B`;
const dur = (ms) => {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
};

// ---------- customers: role + getting-started DM ----------
const discordOfPanelUser = (panelUserId) =>
  Object.entries(loadStore()).find(([, list]) => list.some((a) => a.id === panelUserId))?.[0];

async function rewardCustomer(guild, panelUserId, r) {
  try {
    const did = discordOfPanelUser(panelUserId);
    if (!did) return;
    if (S.customerRoleId && guild) {
      const member = await guild.members.fetch(did).catch(() => null);
      if (member) await member.roles.add(S.customerRoleId, 'Server deployed').catch(() => {});
    }
    const lines = [
      `**${r.server.name}** is live.`,
      r.address ? `**Address:** \`${r.address}\`` : null,
      '',
      `➤ Start, stop, restart, read the console and take backups with \`${PREFIX}manage\`.`,
      '➤ Or use the panel with the button below.',
      '➤ Need help? Open a ticket in the server.',
    ].filter((x) => x !== null).join('\n');
    await dmUser(did, v2(card(COLORS.green, '🎉 Your server is ready', lines, [linkRow('Open server', r.url)])));
  } catch (e) { console.error('rewardCustomer failed:', e.message); }
}

// ---------- auto maintenance: suspend servers that sit at max CPU (mining / abuse) ----------
const AM_SAMPLE_MS = 120000; // one CPU sample per server every 2 minutes
function amCfg() {
  const d = { enabled: true, cpu: 95, minutes: 30, exempt: [] };
  S.autoMaint = S.autoMaint || {};
  for (const [k, v] of Object.entries(d)) if (S.autoMaint[k] === undefined) S.autoMaint[k] = v;
  return S.autoMaint;
}
const heat = new Map(); // identifier -> consecutive hot samples
let maintRunning = false;

async function autoSuspend(s, pct, cfg) {
  await api.post(`/servers/${s.id}/suspend`);
  known.set(s.identifier, { id: s.id, name: s.name, suspended: true });
  expectedStop.set(s.identifier, Date.now() + 120000);
  const why = `**${s.name}** (\`${s.identifier}\`)${s.username ? ` of **${s.username}**` : ''} stayed at about ${Math.round(pct)}% of its CPU limit for ${cfg.minutes}+ minutes in a row. That pattern looks like mining or abuse.`;
  await dmUser(OWNER_ID, v2(card(COLORS.red, '⛔ Server auto-suspended', why, [
    rowOf(
      btn(`cc_am_un:${s.identifier}`, 'Unsuspend', ButtonStyle.Success),
      btn(`cc_am_ex:${s.identifier}`, 'Unsuspend & exempt', ButtonStyle.Secondary)
    ),
  ])));
  audit('⛔ Auto-suspended', why, COLORS.red);
  const did = discordOfPanelUser(s.userId);
  if (did) {
    await dmUser(did, v2(card(COLORS.orange, '⏸️ Your server was suspended', `**${s.name}** was suspended automatically because it kept the CPU at its limit for a long time, which can mean mining or abuse.\nIf this is a mistake, open a ticket and staff will check it.`)));
  }
}

async function maintenanceTick() {
  const cfg = amCfg();
  if (!cfg.enabled || maintRunning || !getClientKey()) return;
  maintRunning = true;
  try {
    const servers = await fetchAllServers();
    const need = Math.max(2, Math.ceil((cfg.minutes * 60000) / AM_SAMPLE_MS));
    for (const s of servers) {
      if (s.suspended || cfg.exempt.includes(s.identifier)) { heat.delete(s.identifier); continue; }
      try {
        const r = await capi.get(`/servers/${s.identifier}/resources`);
        const st = r.data.attributes;
        if (st.current_state !== 'running') { heat.delete(s.identifier); continue; }
        const pct = (st.resources.cpu_absolute / (s.cpuLimit || 100)) * 100;
        if (pct >= cfg.cpu) {
          const n = (heat.get(s.identifier) || 0) + 1;
          heat.set(s.identifier, n);
          if (n >= need) { await autoSuspend(s, pct, cfg); heat.delete(s.identifier); }
        } else {
          heat.delete(s.identifier);
        }
      } catch { /* skip this server this round */ }
      await sleep(250);
    }
  } catch (e) {
    console.error('Maintenance sweep failed:', errText(e));
  } finally { maintRunning = false; }
}

function maintCard() {
  const cfg = amCfg();
  const body = [
    `**Status:** ${cfg.enabled ? '✅ On' : '⏸️ Off'}`,
    `**Rule:** suspend a running server that stays at **${cfg.cpu}%** of its CPU limit for **${cfg.minutes} minutes** in a row`,
    '**Checks:** every 2 minutes, running servers only. Suspended, never deleted.',
    `**Exempt servers:** ${cfg.exempt.length}`,
  ].join('\n');
  return card(COLORS.blue, '🛠️ Auto maintenance', body, [
    rowOf(
      btn('cc_st_am_tog', cfg.enabled ? 'Turn off' : 'Turn on', cfg.enabled ? ButtonStyle.Danger : ButtonStyle.Success),
      btn('cc_st_am_edit', 'Change limits', ButtonStyle.Primary),
      btn('cc_st_am_clear', 'Clear exemptions', ButtonStyle.Secondary),
      btn('cc_st_back', 'Back', ButtonStyle.Secondary)
    ),
  ]);
}

// ---------- cards: deploy ----------
function deployMenuCard(target) {
  const row = rowOf(
    new StringSelectMenuBuilder()
      .setCustomId(target ? `cc_tt:${target.panelId}` : 'cc_type')
      .setPlaceholder('Choose what to deploy')
      .addOptions(Object.entries(TYPES).map(([value, t]) => ({ label: t.label, description: t.desc, value, emoji: t.emoji })))
  );
  return target
    ? card(COLORS.blue, `🚀 Deploy for ${target.label}`, 'Pick a type, fill in the name and resources, and the server is created straight away.', [row])
    : card(
        COLORS.blue,
        '🚀 Deploy a server',
        `Pick a type below and fill in the details. You get a review screen where you can change everything, including backups, databases and allocations.\n-# Tip: \`${PREFIX}deploy @user\` skips the user field and creates the server straight away.`,
        [row]
      );
}

function deployingCard(info, step) {
  const t = TYPES[info.type];
  const steps = ['Checking panel user', 'Loading egg settings', 'Creating server & port'];
  const lines = steps.map((s, n) => `${n < step ? '✅' : n === step ? '⏳' : '▫️'} ${s}`).join('\n');
  return card(COLORS.yellow, '⏳ Deploying...', `**${info.name}** · ${t.emoji} ${t.label}\n${specsLine(info)}\n${limitsLine(info)}\n\n${lines}`);
}

const drafts = new Map(); // review message id -> draft being edited
const targetLabels = new Map(); // panel user id -> how to show them (set by !deploy @user)
const saveDraft = (id, d) => { drafts.set(id, d); if (drafts.size > 200) drafts.delete(drafts.keys().next().value); };

function checkDraft(d) {
  if (!d.name) return 'Enter a server name.';
  if (!d.userRef) return 'Enter the panel user (email or ID).';
  if (![d.ram, d.cpu, d.disk].every((n) => Number.isFinite(n) && n >= 0)) return 'RAM, CPU and disk must be valid numbers.';
  if (![d.backups, d.databases, d.allocations].every((n) => Number.isInteger(n) && n >= 0)) {
    return 'Backups, databases and allocations must be whole numbers (0 or more).';
  }
  return '';
}

function reviewCard(d, note) {
  const t = TYPES[d.type];
  const body = [
    note || null,
    note ? '' : null,
    `**Name:** ${d.name}`,
    `**Panel user:** ${d.locked ? (targetLabels.get(String(d.userRef)) || `panel user ${d.userRef}`) : d.userRef}`,
    `**Type:** ${t.emoji} ${t.label}`,
    '',
    `**Resources:** ${specsLine(d)}`,
    `**Extras:** ${limitsLine(d)}`,
    '',
    '-# Backups, databases and allocations are the limits the user gets. With 0 backups the user cannot make backups. Allocations is the total number of ports (1 = just the main port).',
  ].filter((x) => x !== null).join('\n');
  const rows = [
    rowOf(
      btn('cc_dp_edit', 'Edit basics', ButtonStyle.Secondary).setEmoji('✏️'),
      btn('cc_dp_lim', 'Backups / DB / Ports', ButtonStyle.Secondary).setEmoji('📦'),
      btn('cc_dp_go', 'Deploy', ButtonStyle.Success).setEmoji('🚀'),
      btn('cc_dp_cancel', 'Cancel', ButtonStyle.Danger)
    ),
  ];
  return card(note ? COLORS.red : COLORS.blue, '📝 Review & deploy', body, rows, { subtitle: 'Check everything, then press Deploy' });
}

function doneCard(r, note) {
  const t = TYPES[r.type];
  const body = [
    `**Name:** ${r.server.name}`,
    `**Type:** ${t.emoji} ${t.label}`,
    `**Owner:** ${r.user.username}`,
    `**Resources:** ${specsLine(r)}`,
    `**Extras:** ${limitsLine(r)}`,
    r.address ? `**Address:** \`${r.address}\`` : null,
  ].filter(Boolean).join('\n');
  const c = card(COLORS.green, '✅ Server deployed', body, [linkRow('Open server', r.url)], { subtitle: `${t.emoji} ${t.label} server is starting` });
  if (note) c.addTextDisplayComponents(text(`-# ${note}`));
  return c;
}

// ---------- cards: accounts ----------
function accountMenuCard() {
  const row = rowOf(btn('cc_acc_open', 'Create account', ButtonStyle.Primary).setEmoji('👤'));
  return card(
    COLORS.blue,
    '👤 New user',
    `Press the button and fill in your first name, last name, username, email and password.\nYour login details are sent to you in a DM.\n\nPanel: ${PANEL}`,
    [row]
  );
}

function accountDmCard(a, password) {
  const lines = [
    `**Name:** ${a.first} ${a.last}`,
    `**Username:** ${a.username}`,
    `**Email:** ${a.email}`,
    `**Password:** ||${password}||`,
    '',
    'Log in with your email or username and change your password after your first login.',
  ];
  return card(COLORS.green, '✅ Your panel account is ready', lines.join('\n'), [linkRow('Open panel', PANEL)], { thumb: botAvatar(), subtitle: 'Welcome aboard', footer: 'Keep this message private. It contains your password.' });
}

// ---------- cards: server list + manager ----------
function listOpenCard(filterKey, desc) {
  const row = rowOf(btn(`cc_sv_open:${filterKey}`, 'Open list', ButtonStyle.Primary).setEmoji('🖥️'));
  return card(
    COLORS.blue,
    '🖥️ Server list',
    `${desc}\nPress the button. Only you will see the list. Pick a server to manage it directly.`,
    [row]
  );
}

function noKeyCard(isOwner, why = '') {
  const reason = "The panel's admin API can create servers but can't press Start/Stop or read live stats and the console. Only a client API key can.";
  if (!isOwner) return card(COLORS.red, '❌ Manager not ready', `The owner still needs to finish setup. Ask them to run \`${PREFIX}setkey\`.`);
  return card(
    COLORS.red,
    '❌ Client key needed',
    `${reason}\n\n**Option 1 (automatic):** save the panel admin login with \`${PREFIX}eggs\` (Admin login button). The bot then creates and stores its own key.\n**Option 2 (once):** create a key in the panel under Account → API Credentials, press the button and paste it. It is saved permanently.${why ? `\n\n⚠️ Auto setup failed: ${why}` : ''}`,
    [rowOf(btn('cc_key_open', 'Add client key', ButtonStyle.Primary).setEmoji('🔑'))]
  );
}

function listCard(servers, page, filterKey) {
  const names = [...new Set(servers.map((s) => s.username).filter(Boolean))];
  const title =
    filterKey === 'all' ? '🖥️ All servers'
    : filterKey === 'me' ? '🖥️ Your servers'
    : `🖥️ Servers · ${names.join(', ') || 'user'}`;
  if (!servers.length) return card(COLORS.blue, title, 'No servers found.');

  const pages = Math.max(1, Math.ceil(servers.length / PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const slice = servers.slice(p * PAGE, p * PAGE + PAGE);
  const lines = slice
    .map((s) => `${s.suspended ? '⏸️' : '🖥️'} **${s.name}** · \`${s.identifier}\`${s.username ? ` · ${s.username}` : ''}${s.address ? ` · \`${s.address}\`` : ''}`)
    .join('\n');

  const select = new StringSelectMenuBuilder()
    .setCustomId('cc_mng_sel')
    .setPlaceholder('Select a server to manage')
    .addOptions(
      slice.map((s) => ({
        label: String(s.name).slice(0, 100),
        description: `${s.suspended ? 'Suspended · ' : ''}${s.username ? s.username + ' · ' : ''}ID ${s.identifier}`.slice(0, 100),
        value: s.identifier,
        emoji: s.suspended ? '⏸️' : '🖥️',
      }))
    );
  const rows = [rowOf(select)];
  if (pages > 1) {
    rows.push(rowOf(
      btn(`cc_pg:${p - 1}:${filterKey}`, '◀ Prev', ButtonStyle.Secondary, p === 0),
      btn(`cc_pg:${p + 1}:${filterKey}`, 'Next ▶', ButtonStyle.Secondary, p >= pages - 1)
    ));
  }
  return card(COLORS.blue, title, `${lines}\n-# ${servers.length} server(s) · page ${p + 1}/${pages}`, rows);
}

const STATES = {
  running: ['🟢', 'Running', COLORS.green],
  starting: ['🟡', 'Starting', COLORS.yellow],
  stopping: ['🟠', 'Stopping', COLORS.orange],
  offline: ['🔴', 'Offline', COLORS.red],
};

function suspendedCard(id, name, isOwner) {
  const row = rowOf(...[
    isOwner ? btn(`cc_su:unsuspend:${id}`, 'Unsuspend', ButtonStyle.Success) : null,
    btn('cc_back', 'Back', ButtonStyle.Secondary),
  ].filter(Boolean));
  return card(COLORS.orange, `⏸️ ${name} · Suspended`, 'This server is suspended, so it cannot be started or managed until the owner unsuspends it.', [row]);
}

async function serverCard(id, isOwner) {
  let d, rs;
  try {
    [d, rs] = await Promise.all([capi.get(`/servers/${id}`), capi.get(`/servers/${id}/resources`)]);
  } catch (e) {
    const k = known.get(id);
    if (e.response?.status === 403 && (k?.suspended || /suspended/i.test(JSON.stringify(e.response.data || '')))) {
      return suspendedCard(id, k?.name || id, isOwner);
    }
    throw e;
  }
  const a = d.data.attributes;
  const state = rs.data.attributes.current_state;
  const r = rs.data.attributes.resources;
  const lim = a.limits || {};
  const suspended = !!a.is_suspended;
  known.set(id, { id: a.internal_id, name: a.name, suspended });
  const [emoji, label, color] = suspended ? ['⏸️', 'Suspended', COLORS.orange] : STATES[state] || ['⚪', state, COLORS.blue];

  const memLimit = (lim.memory || 0) * 1048576;
  const diskLimit = (lim.disk || 0) * 1048576;
  const cpuPct = lim.cpu ? (r.cpu_absolute / lim.cpu) * 100 : r.cpu_absolute;
  const stats = [
    `CPU  ${bar(cpuPct)} ${r.cpu_absolute.toFixed(1)}%${lim.cpu ? ` / ${lim.cpu}%` : ''}`,
    `RAM  ${bar(memLimit ? (r.memory_bytes / memLimit) * 100 : 0)} ${fmt(r.memory_bytes)} / ${memLimit ? fmt(memLimit) : '∞'}`,
    `Disk ${bar(diskLimit ? (r.disk_bytes / diskLimit) * 100 : 0)} ${fmt(r.disk_bytes)} / ${diskLimit ? fmt(diskLimit) : '∞'}`,
    `Net  ↓ ${fmt(r.network_rx_bytes)}  ↑ ${fmt(r.network_tx_bytes)} (total)`,
  ].join('\n');

  const alloc = (a.relationships?.allocations?.data || []).map((x) => x.attributes).find((x) => x.is_default);
  const address = alloc ? `${alloc.ip_alias || alloc.ip}:${alloc.port}` : null;

  const body = [
    address ? `**Address:** \`${address}\`` : null,
    '```\n' + stats + '\n```',
    `**Uptime:** ${r.uptime ? dur(r.uptime) : '-'} · updated <t:${unix(Date.now())}:T>`,
  ].filter(Boolean).join('\n');

  const off = state === 'offline' || suspended;
  const rows = [
    rowOf(
      btn(`cc_pw:start:${id}`, 'Start', ButtonStyle.Success, suspended || state === 'running' || state === 'starting'),
      btn(`cc_pw:stop:${id}`, 'Stop', ButtonStyle.Secondary, off),
      btn(`cc_pw:restart:${id}`, 'Restart', ButtonStyle.Primary, off),
      btn(`cc_pw:kill:${id}`, 'Kill', ButtonStyle.Danger, off)
    ),
    rowOf(
      btn(`cc_rf:${id}`, 'Refresh', ButtonStyle.Secondary),
      btn(`cc_con:${id}`, 'Console', ButtonStyle.Primary),
      btn(`cc_cmd:${id}`, 'Command', ButtonStyle.Secondary, off),
      btn(`cc_bk:${id}`, 'Backups', ButtonStyle.Secondary),
      btn('cc_back', 'Back', ButtonStyle.Secondary)
    ),
  ];
  const wm = watchMode(id);
  const third = [
    btn(
      `cc_wd:${id}`,
      wm === 'off' ? '👁 Watch: off' : wm === 'alerts' ? '👁 Watch: alerts' : '🔁 Watch: auto-restart',
      wm === 'off' ? ButtonStyle.Secondary : wm === 'alerts' ? ButtonStyle.Primary : ButtonStyle.Success
    ),
  ];
  if (isOwner) {
    third.push(
      suspended ? btn(`cc_su:unsuspend:${id}`, 'Unsuspend', ButtonStyle.Success) : btn(`cc_su:suspend:${id}`, 'Suspend', ButtonStyle.Danger),
      btn(`cc_rs:${id}`, 'Resize', ButtonStyle.Secondary)
    );
  }
  rows.push(rowOf(...third));
  rows.push(rowOf(
    btn(`cc_fl:${id}`, 'Files', ButtonStyle.Primary).setEmoji('📁'),
    btn(`cc_db:${id}`, 'Databases', ButtonStyle.Secondary).setEmoji('🗄️'),
    btn(`cc_al:${id}`, 'Ports', ButtonStyle.Secondary).setEmoji('🔌')
  ));
  return card(color, `${emoji} ${a.name}`, body, rows, { subtitle: `${label} · ID ${id}` });
}

// ---------- watchdog: offline alerts + optional auto-restart ----------
// per server: off -> alerts (DM when it goes offline) -> auto (alerts + restarts it, max 3 per 15 min)
const watchMode = (id) => { const w = (config.watch || {})[id]; return w ? (w.auto ? 'auto' : 'alerts') : 'off'; };
const lastState = new Map();
const expectedStop = new Map(); // id -> timestamp until which an offline state is expected (we stopped it)
const restarts = new Map();
function cycleWatch(id, discordId) {
  config.watch = config.watch || {};
  const mode = watchMode(id);
  if (mode === 'off') config.watch[id] = { discordId, auto: false };
  else if (mode === 'alerts') config.watch[id] = { discordId, auto: true };
  else delete config.watch[id];
  saveConfig();
  lastState.delete(id);
  return watchMode(id);
}
let watching = false;
async function watchTick() {
  if (watching || !getClientKey()) return;
  watching = true;
  try {
    for (const [id, w] of Object.entries(config.watch || {})) {
      try {
        const r = await capi.get(`/servers/${id}/resources`);
        const state = r.data.attributes.current_state;
        const prev = lastState.get(id);
        lastState.set(id, state);
        if (prev === 'running' && state === 'offline' && (expectedStop.get(id) || 0) < Date.now()) {
          const name = known.get(id)?.name || id;
          let note = `It stopped. Open \`${PREFIX}manage\` to start it again.`;
          if (w.auto) {
            const now = Date.now();
            const recent = (restarts.get(id) || []).filter((t) => now - t < 15 * 60000);
            if (recent.length >= 3) {
              note = 'Auto-restart paused: it went offline 3 times in 15 minutes. Check the console.';
            } else {
              await capi.post(`/servers/${id}/power`, { signal: 'start' });
              recent.push(now);
              restarts.set(id, recent);
              note = '🔁 Auto-restarting it now.';
            }
          }
          await dmUser(w.discordId, v2(card(COLORS.orange, `⚠️ ${name} went offline`, note)));
        }
      } catch (e) {
        if (e.response?.status === 404) { delete config.watch[id]; saveConfig(); }
      }
      await sleep(300);
    }
  } finally { watching = false; }
}

// ---------- backups (one-click rotating backup) ----------
async function rotatingBackup(id) {
  const [d, l] = await Promise.all([capi.get(`/servers/${id}`), capi.get(`/servers/${id}/backups`)]);
  const limit = d.data.attributes.feature_limits?.backups ?? 0;
  if (!limit) throw new Error('Backups are disabled for this server (backup limit is 0).');
  const list = l.data.data.map((x) => x.attributes).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  let removed = null;
  if (list.length >= limit) {
    const old = list.find((b) => !b.is_locked);
    if (!old) throw new Error('Backup limit reached and every backup is locked. Unlock one in the panel first.');
    await capi.delete(`/servers/${id}/backups/${old.uuid}`);
    removed = old.name;
  }
  const r = await capi.post(`/servers/${id}/backups`, {});
  return { backup: r.data.attributes, removed };
}

async function backupCard(id, note) {
  const [d, l] = await Promise.all([capi.get(`/servers/${id}`), capi.get(`/servers/${id}/backups`)]);
  const limit = d.data.attributes.feature_limits?.backups ?? 0;
  const list = l.data.data.map((x) => x.attributes).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const lines = list.length
    ? list.map((b) => `${b.completed_at ? '✅' : '⏳'} **${String(b.name).slice(0, 40)}** · ${b.bytes ? fmt(b.bytes) : '-'} · <t:${unix(new Date(b.created_at).getTime())}:R>${b.is_locked ? ' 🔒' : ''}`).join('\n')
    : 'No backups yet.';
  const full = limit > 0 && list.length >= limit;
  const body = `${lines}\n\n-# ${list.length}/${limit} backup slots used. Restore from the panel's Backups tab.${note ? `\n${note}` : ''}`;
  const rows = [];
  if (list.length) {
    rows.push(rowOf(new StringSelectMenuBuilder().setCustomId(`cc_bkd:${id}`).setPlaceholder('Open a backup: details, download, lock, delete').addOptions(
      list.slice(0, 25).map((b) => ({
        label: String(b.name).slice(0, 100),
        value: b.uuid,
        description: `${b.bytes ? fmt(b.bytes) : 'in progress'}${b.is_locked ? ' · locked' : ''}`.slice(0, 100),
        emoji: '💾',
      })))));
  }
  rows.push(rowOf(
    btn(`cc_bkn:${id}`, full ? 'New backup (replaces oldest)' : 'New backup', ButtonStyle.Primary, limit === 0),
    btn(`cc_bkf:${id}`, 'Refresh', ButtonStyle.Secondary)
  ));
  return card(COLORS.blue, `💾 Backups · ${known.get(id)?.name || id}`, body, rows);
}

// auto-refresh of the manager card (one timer per message)
const live = new Map();
function clearLive(key) { const t = live.get(key); if (t) { clearInterval(t); live.delete(key); } }
function startLive(i, id) {
  const key = i.message.id;
  const isOwner = i.user.id === OWNER_ID;
  clearLive(key);
  let n = 0;
  live.set(key, setInterval(async () => {
    if (++n > 18) return clearLive(key); // ~3 minutes, press Refresh to continue
    try { await i.editReply(upd(await serverCard(id, isOwner))); } catch { clearLive(key); }
  }, 10000));
}

// console over the panel websocket
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
async function getConsoleLines(identifier) {
  const r = await capi.get(`/servers/${identifier}/websocket`);
  const { token, socket } = r.data.data;
  return new Promise((resolve) => {
    const lines = [];
    let settle;
    const ws = new WebSocket(socket, { headers: { Origin: PANEL } });
    const finish = () => { clearTimeout(hard); clearTimeout(settle); try { ws.close(); } catch {} resolve(lines); };
    const hard = setTimeout(finish, 6000);
    ws.on('open', () => ws.send(JSON.stringify({ event: 'auth', args: [token] })));
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.event === 'auth success') {
        ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
        settle = setTimeout(finish, 1500);
      } else if (m.event === 'console output') {
        lines.push(String(m.args[0]).replace(ANSI, '').replace(/\r/g, ''));
      }
    });
    ws.on('error', finish);
  });
}
function consoleCard(title, lines) {
  let out = lines.slice(-15).join('\n').replace(/```/g, "'''");
  if (out.length > 1800) out = out.slice(-1800);
  return card(COLORS.blue, title, '```\n' + (out || '(no output)') + '\n```');
}

async function settingsCard() {
  let locs = [];
  let locName = 'not set';
  try {
    const r = await api.get('/locations');
    locs = r.data.data.map((x) => x.attributes);
    const cur = S.locationId ?? LOCATION_ID;
    const hit = locs.find((l) => String(l.id) === String(cur));
    locName = hit ? `${hit.short} (ID ${hit.id})` : cur ? `ID ${cur}` : locs.length === 1 ? `${locs[0].short} (automatic)` : 'not set';
  } catch { /* panel unreachable: show what we have */ }
  const logId = getLogChannel();
  const lines = [
    `**Server limit per user:** ${getServerLimit() || 'unlimited'}`,
    `**Accounts per Discord user:** ${getAccountLimit() || 'unlimited'}`,
    `**Audit log channel:** ${logId ? `<#${logId}>` : 'off'}`,
    `**Deploy location:** ${locName}`,
    `**Prefix:** \`${PREFIX}\``,
    `**Customer role:** ${S.customerRoleId ? `<@&${S.customerRoleId}>` : 'not set'}`,
    `**Auto maintenance:** ${amCfg().enabled ? `on (${amCfg().cpu}% for ${amCfg().minutes} min)` : 'off'}`,
    `**Client key:** ${getClientKey() ? '✅ set' : '❌ missing'}`,
  ].join('\n');
  const rows = [
    rowOf(
      btn('cc_st_sl', 'Server limit', ButtonStyle.Secondary),
      btn('cc_st_al', 'Account limit', ButtonStyle.Secondary),
      btn('cc_st_px', 'Prefix', ButtonStyle.Secondary),
      btn('cc_st_eggs', 'Eggs', ButtonStyle.Primary).setEmoji('🥚'),
      btn('cc_st_am', 'Maintenance', ButtonStyle.Secondary).setEmoji('🛠️')
    ),
    rowOf(new ChannelSelectMenuBuilder().setCustomId('cc_st_log').setPlaceholder('Pick the audit log channel').setChannelTypes(ChannelType.GuildText)),
  ];
  if (locs.length) {
    rows.push(rowOf(
      new StringSelectMenuBuilder()
        .setCustomId('cc_st_loc')
        .setPlaceholder('Pick the deploy location')
        .addOptions(locs.slice(0, 25).map((l) => {
          const o = { label: String(l.short).slice(0, 100), value: String(l.id) };
          if (l.long) o.description = String(l.long).slice(0, 100);
          return o;
        }))
    ));
  }
  rows.push(rowOf(new RoleSelectMenuBuilder().setCustomId('cc_st_role').setPlaceholder('Customer role (given after a deploy)').setMinValues(0).setMaxValues(1)));
  rows.push(rowOf(
    btn('cc_st_logoff', 'Turn off log', ButtonStyle.Secondary),
    btn('cc_key_open', 'Client key', ButtonStyle.Secondary).setEmoji('🔑')
  ));
  return card(COLORS.blue, '⚙️ Settings', `${lines}\n-# Saved in the bot. Nothing here needs .env.`, rows);
}

async function eggsCard() {
  const eggs = await allEggs();
  const lines = [];
  for (const type of Object.keys(TYPES)) {
    let label = 'not found';
    try {
      const [n, e] = (await eggFor(type)).split(':').map(Number);
      const hit = eggs.find((x) => x.nest === n && x.id === e);
      label = hit ? `${hit.name} (${n}:${e})` : `${n}:${e}`;
    } catch { /* leave as not found */ }
    const src = (S.eggs || {})[type] ? 'custom' : process.env[TYPES[type].env] ? '.env' : 'automatic';
    lines.push(`${TYPES[type].emoji} **${TYPES[type].label}** → ${label} · ${src}`);
  }
  return card(COLORS.blue, '🥚 Eggs', `${lines.join('\n')}\n-# Eggs are found by name. Pick a type below to choose a different one.`, [
    rowOf(
      new StringSelectMenuBuilder()
        .setCustomId('cc_st_eggtype')
        .setPlaceholder('Change the egg for...')
        .addOptions(Object.entries(TYPES).map(([value, t]) => ({ label: t.label, value, emoji: t.emoji })))
    ),
    rowOf(btn('cc_st_back', 'Back', ButtonStyle.Secondary)),
  ]);
}

function resetPassCard() {
  return card(
    COLORS.blue,
    '🔑 Reset panel password',
    'Press the button and choose a new password for your panel account.',
    [rowOf(btn('cc_rp_open', 'Reset password', ButtonStyle.Primary).setEmoji('🔑'))]
  );
}

async function nodesCard() {
  const r = await api.get('/nodes', { params: { include: 'servers', per_page: 50 } });
  const mb = (n) => fmt((n || 0) * 1048576);
  const blocks = r.data.data.map((x) => {
    const a = x.attributes;
    const used = a.allocated_resources || {};
    const memCap = a.memory_overallocate >= 0 ? a.memory * (1 + a.memory_overallocate / 100) : 0;
    const diskCap = a.disk_overallocate >= 0 ? a.disk * (1 + a.disk_overallocate / 100) : 0;
    const memPct = memCap ? ((used.memory || 0) / memCap) * 100 : 0;
    const diskPct = diskCap ? ((used.disk || 0) / diskCap) * 100 : 0;
    const count = a.relationships?.servers?.data?.length;
    const warn = memPct >= 90 || diskPct >= 90 ? ' ⚠️ almost full' : '';
    return `**${a.name}**${a.maintenance_mode ? ' 🛠️ maintenance' : ''}${warn}${count !== undefined ? ` · ${count} server(s)` : ''}\n` +
      '```\n' +
      `RAM  ${bar(memPct)} ${mb(used.memory)} / ${memCap ? mb(memCap) : '∞'}\n` +
      `Disk ${bar(diskPct)} ${mb(used.disk)} / ${diskCap ? mb(diskCap) : '∞'}\n` +
      '```';
  });
  return card(COLORS.blue, '🧮 Node capacity', blocks.length ? blocks.join('\n') + '\n-# Allocated resources vs what the node can hand out (overallocation included).' : 'No nodes found.');
}

const HELP_PAGES = {
  general: { title: 'General', emoji: '📖', label: 'General commands', blurb: 'Everyday commands for every member.' },
  invites: { title: 'Invites', emoji: '📨', label: 'Invite commands', blurb: 'See who invited who and how many people each member brought in.' },
  tickets: { title: 'Tickets', emoji: '🎫', label: 'Ticket commands', blurb: 'Open a ticket from the panel. Staff manage it with these inside the ticket.' },
  owner: { title: 'Owner', emoji: '👑', label: 'Owner commands', blurb: 'Only the bot owner can use these.' },
};
const WHO = { everyone: 'Everyone', staff: 'Ticket staff, inside a ticket', admin: 'Members with Manage Server', owner: 'The bot owner only' };
const WHO_BADGE = { everyone: '🌐 Everyone', staff: '🎫 Ticket staff', admin: '🛠️ Manage Server', owner: '👑 Owner only' };
const firstSentence = (t) => t.split(/(?<=[.!?])\s/)[0];
function usageOf(c) {
  if (c.usage) return `${PREFIX}${c.usage}`;
  return `${PREFIX}${c.name}${c.args.map((a) => (a.required ? ` <${a.name}>` : ` [${a.name}]`)).join('')}`;
}

function helpCard(page = 'general', userId = '', cmdName = null) {
  const cmd = cmdName ? CATALOG.find((c) => c.name === cmdName || (c.aliases || []).includes(cmdName)) : null;
  const cur = cmd ? cmd.page : HELP_PAGES[page] ? page : 'general';
  const list = CATALOG.filter((c) => c.page === cur);
  const pageMeta = HELP_PAGES[cur];
  const rows = [];

  if (cmd) {
    const shortcuts = [...(cmd.aliases || []).map((x) => `\`${PREFIX}${x}\``), ...(cmd.shortcuts || []).map((x) => `\`${x}\``)];
    const opts = cmd.args.length
      ? cmd.args.map((a) => `› **${a.name}** ${a.required ? '*(required)*' : '*(optional)*'} — ${a.desc}`).join('\n')
      : '*No options.*';
    const body = [
      cmd.desc,
      '',
      `**Usage**\n\`\`\`\n${usageOf(cmd)}\n\`\`\``,
      `**Options**\n${opts}`,
      cmd.example ? `**Example**\n\`${PREFIX}${cmd.example}\`` : null,
      shortcuts.length ? `**Shortcuts** ${shortcuts.join('  ')}` : null,
      `**Slash** \`/${cmd.name}\``,
      cmd.note ? `-# ${cmd.note}` : null,
    ].filter((x) => x !== null).join('\n');
    rows.push(rowOf(new StringSelectMenuBuilder()
      .setCustomId(`cc_helpc:${userId}`)
      .setPlaceholder('Back to the list of commands')
      .addOptions([{ label: `${HELP_PAGES[cmd.page].label}`, value: `__page:${cmd.page}`, emoji: HELP_PAGES[cmd.page].emoji, description: 'Return to this page' }, ...list.slice(0, 24).map((c) => ({
        label: `${PREFIX}${c.name}`.slice(0, 100), value: c.name, description: firstSentence(c.desc).slice(0, 100), default: c.name === cmd.name,
      }))])));
    rows.push(rowOf(new StringSelectMenuBuilder()
      .setCustomId(`cc_help:${userId}`)
      .setPlaceholder('Switch help page')
      .addOptions(Object.entries(HELP_PAGES).map(([value, h]) => ({ label: h.label, value, emoji: h.emoji, default: value === cmd.page })))));
    return card(COLORS.blue, `${cmd.name ? PREFIX + cmd.name : ''}`, body, rows, {
      thumb: botAvatar(),
      subtitle: `${WHO_BADGE[cmd.who]} · ${HELP_PAGES[cmd.page].label}`,
      footer: 'Use the menus below to explore other commands.',
    });
  }

  const sections = [];
  let lastGroup = null;
  for (const c of list) {
    sections.push(`» \`${usageOf(c)}\`\n-# ${firstSentence(c.desc)}`);
  }
  const body = [
    pageMeta.blurb,
    '',
    cur === 'owner' ? '> Only the owner can run these commands.' : null,
    sections.join('\n\n'),
  ].filter((x) => x !== null).join('\n');

  rows.push(rowOf(new StringSelectMenuBuilder()
    .setCustomId(`cc_help:${userId}`)
    .setPlaceholder('Switch help page')
    .addOptions(Object.entries(HELP_PAGES).map(([value, h]) => ({ label: h.label, value, emoji: h.emoji, default: value === cur })))));
  if (list.length) {
    rows.push(rowOf(new StringSelectMenuBuilder()
      .setCustomId(`cc_helpc:${userId}`)
      .setPlaceholder('Show details for a command')
      .addOptions(list.slice(0, 25).map((c) => ({
        label: `${PREFIX}${c.name}`.slice(0, 100), value: c.name, description: firstSentence(c.desc).slice(0, 100),
      })))));
  }
  return card(COLORS.blue, `${pageMeta.emoji} ${pageMeta.title} help`, body, rows, {
    thumb: botAvatar(),
    subtitle: `Prefix \`${PREFIX}\` · also works as \`/\` · ${list.length} command${list.length === 1 ? '' : 's'}`,
    footer: 'Pick a command below to see its usage, options and an example.',
  });
}

// ---------- client ----------
// The invite tracker needs the privileged "Server Members Intent". Set INVITES=off in .env to run without it.
const INVITES_ON = (process.env.INVITES || 'on').toLowerCase() !== 'off';

const client = new Client({
  allowedMentions: { parse: [], repliedUser: false },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
    ...(INVITES_ON ? [GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildInvites] : []),
  ],
});

require('./tickets')(client, { OWNER_ID, getPrefix: () => PREFIX });
if (INVITES_ON) require('./invites')(client, { OWNER_ID, getPrefix: () => PREFIX });
require('./eggs')(client, {
  api, PANEL, OWNER_ID, getPrefix: () => PREFIX, S, saveConfig, getCreds, card, v2, upd, rowOf, btn, field,
  COLORS, EPHEMERAL, denyCard, failCard, errText, TYPES, ensureClientKey,
  invalidateEggs: () => { eggCache = { at: 0, list: [] }; },
});

const EXTRA = require('./extras')({
  client, api, OWNER_ID, PANEL, getPrefix: () => PREFIX, S, config, saveConfig, loadStore, saveStore,
  card, v2, upd, rowOf, btn, COLORS, EPHEMERAL, denyCard, failCard, errText,
  findUser, userServers, fetchAllServers, resolveTarget, serverLimitFor, unix, audit, dmUser, known,
});
const TOOLS = require('./serverTools')({
  capi, canAccess, card, v2, upd, rowOf, btn, field, linkRow, backupCard,
  COLORS, EPHEMERAL, errText, failCard, denyCard, known, fmt, unix,
});
require('./slash')(client, { catalog: CATALOG, getPrefix: () => PREFIX });

client.once('ready', () => {
  console.log(`Logged in as ${client.user.tag}`);
  if (!getClientKey()) ensureClientKey().catch((e) => console.error('Auto client key failed:', e.message));
  setInterval(watchTick, 60 * 1000);
  setTimeout(maintenanceTick, 60 * 1000);
  setInterval(maintenanceTick, AM_SAMPLE_MS);
});

// ---------- prefix commands ----------
client.on('messageCreate', async (msg) => {
  if (msg.author.bot || !msg.content.startsWith(PREFIX)) return;
  const args = msg.content.slice(PREFIX.length).trim().split(/\s+/);
  let cmd = (args.shift() || '').toLowerCase();
  if (cmd === 'new' && (args[0] || '').toLowerCase() === 'user') { args.shift(); cmd = 'newuser'; }
  const reply = (c) => msg.reply(v2(c));
  const isOwner = msg.author.id === OWNER_ID;

  // banned users can only use these (they can still reach support)
  const BAN_OK = ['help', 'ping', 'invite', 'rules', 'new', 'ticket', 'tclose', 'tdelete', 'tadd', 'tremove'];
  if (!isOwner && EXTRA.isBanned(msg.author.id) && CATALOG.some((c) => c.name === cmd) && !BAN_OK.includes(cmd)) {
    return reply(card(COLORS.red, '🚫 You are banned', 'You cannot use this command. Open a support ticket to appeal.'));
  }

  try {
    if (cmd === 'help') {
      const q = (args[0] || '').toLowerCase().replace(/^[!/]/, '');
      const found = CATALOG.find((c) => c.name === q || (c.aliases || []).includes(q));
      return reply(helpCard('general', msg.author.id, found ? found.name : null));
    }
    const extra = EXTRA.commands[cmd];
    if (extra) return await extra({ msg, args, reply, isOwner });

    // open to everyone
    if (cmd === 'newuser') return reply(accountMenuCard());
    if (cmd === 'resetpass') {
      if (!args[0]) return reply(resetPassCard());
      if (!isOwner) return reply(denyCard("reset another user's password"));
      const t = await resolveTarget(args[0]);
      const pw = crypto.randomBytes(9).toString('base64url');
      const a = await setUserPassword(t.ids[0], pw);
      const dmOk = await msg.author
        .send(v2(card(COLORS.green, '🔑 Password reset', `**User:** ${a.username}\n**New password:** ||${pw}||`, [linkRow('Open panel', PANEL)])))
        .then(() => true).catch(() => false);
      audit('🔑 Password reset', `Owner reset the password of **${a.username}**.`, COLORS.orange);
      return reply(card(COLORS.green, '🔑 Password reset', dmOk ? `The new password for **${a.username}** was sent to your DMs.` : '⚠️ Done, but I could not DM you the password. Run the command again after enabling DMs.'));
    }
    if (cmd === 'manage') {
      return reply(listOpenCard(isOwner ? 'all' : 'me', isOwner ? 'All servers on the panel.' : 'Your servers.'));
    }
    if (cmd === 'types') {
      return reply(card(COLORS.blue, '📦 Server types', Object.values(TYPES).map((t) => `${t.emoji} **${t.label}** - ${t.desc}`).join('\n')));
    }

    // owner only
    if (cmd === 'deploy') {
      if (!isOwner) return reply(denyCard('deploy servers'));
      if (args[0]) {
        const t = await resolveTarget(args[0]);
        targetLabels.set(String(t.ids[0]), t.label);
        return reply(deployMenuCard({ panelId: t.ids[0], label: t.label }));
      }
      return reply(deployMenuCard());
    }

    if (cmd === 'nodes') {
      if (!isOwner) return reply(denyCard('view node capacity'));
      return reply(await nodesCard());
    }

    if (cmd === 'limit') {
      if (!isOwner) return reply(denyCard('change server limits'));
      if (!args[0]) {
        return reply(card(COLORS.blue, 'Usage', `\`${PREFIX}limit <@user | email | id> [number | default]\`\nDefault: ${getServerLimit() || 'unlimited'} server(s) per user. 0 means unlimited.`));
      }
      const t = await resolveTarget(args[0]);
      const pid = t.ids[0];
      if (args[1] !== undefined) {
        if (args[1].toLowerCase() === 'default') {
          if (config.serverLimits) delete config.serverLimits[pid];
        } else {
          const n = Number(args[1]);
          if (!Number.isInteger(n) || n < 0) return reply(card(COLORS.red, '❌ Invalid number', 'Use a whole number. 0 means unlimited.'));
          config.serverLimits = config.serverLimits || {};
          config.serverLimits[pid] = n;
        }
        saveConfig();
        audit('📊 Server limit changed', `${t.label} now has ${serverLimitFor(pid) || 'unlimited'} server slot(s).`, COLORS.blue);
      }
      const used = (await userServers(pid)).length;
      const lim = serverLimitFor(pid);
      const custom = (config.serverLimits || {})[pid] !== undefined;
      return reply(card(COLORS.green, '📊 Server limit', `${t.label} has **${used}** of **${lim || '∞'}** servers${custom ? ' (custom limit)' : ' (default limit)'}.`));
    }

    if (cmd === 'settings') {
      if (!isOwner) return reply(denyCard('open settings'));
      return reply(card(
        COLORS.blue,
        '⚙️ Settings',
        'Server limit, account limit, audit log channel, deploy location, prefix and eggs. Press the button. Only you will see the panel.',
        [rowOf(btn('cc_st_open', 'Open settings', ButtonStyle.Primary).setEmoji('⚙️'))]
      ));
    }

    if (cmd === 'setkey') {
      if (!isOwner) return reply(denyCard('set the client key'));
      return reply(noKeyCard(true));
    }

    if (cmd === 'servers') {
      if (!isOwner) return reply(denyCard('list all servers'));
      let filterKey = 'all';
      let desc = 'All servers on the panel.';
      if (args[0]) {
        const t = await resolveTarget(args[0]);
        filterKey = `u:${t.ids.join(',')}`;
        desc = `Servers of ${t.label}.`;
      }
      return reply(listOpenCard(filterKey, desc));
    }

    if (cmd === 'suspend' || cmd === 'unsuspend') {
      if (!isOwner) return reply(denyCard(`${cmd} servers`));
      if (!args[0]) return reply(card(COLORS.blue, 'Usage', `\`${PREFIX}${cmd} <@user | email | panel id>\``));
      const t = await resolveTarget(args[0]);
      let n = 0;
      for (const pid of t.ids) n += cmd === 'suspend' ? await suspendUserServers(pid) : await unsuspendUserServers(pid);
      const verb = cmd === 'suspend' ? 'suspended' : 'unsuspended';
      audit(cmd === 'suspend' ? '⏸️ Suspended' : '✅ Unsuspended', `${n} server(s) ${verb} for ${t.label}.`, cmd === 'suspend' ? COLORS.orange : COLORS.green);
      return reply(card(cmd === 'suspend' ? COLORS.orange : COLORS.green, cmd === 'suspend' ? '⏸️ Suspended' : '✅ Unsuspended', `${n} server(s) ${verb} for ${t.label}.${cmd === 'suspend' ? '\nNothing was deleted.' : ''}`));
    }

    if (cmd === 'createserver') {
      if (!isOwner) return reply(denyCard('create servers'));
      const [type, name, userRef, ram, disk, cpu, backups, databases, allocs] = args;
      const t = (type || '').toLowerCase();
      if (!TYPES[t] || !name || !userRef) {
        return reply(card(COLORS.blue, 'Usage', `\`${PREFIX}createserver <type> <name> <user email or id> [ramMB] [diskMB] [cpu%] [backups] [databases] [allocations]\`\nTypes: ` + Object.keys(TYPES).join(', ')));
      }
      const info = {
        type: t,
        name,
        userRef,
        ram: ram ? Number(ram) : TYPES[t].ram,
        cpu: cpu ? Number(cpu) : 100,
        disk: disk ? Number(disk) : TYPES[t].disk,
        backups: backups !== undefined ? Number(backups) : 1,
        databases: databases !== undefined ? Number(databases) : 1,
        allocations: allocs !== undefined ? Number(allocs) : 1,
      };
      const bad = checkDraft(info);
      if (bad) return reply(card(COLORS.red, '❌ Check your input', bad));
      const wait = await reply(deployingCard(info, 0));
      try {
        const r = await deployServer(info, (n) => wait.edit(upd(deployingCard(info, n))));
        await wait.edit(upd(doneCard(r)));
        audit('🚀 Server deployed', `**${r.server.name}** (${TYPES[r.type].label}) for ${r.user.username} · ${specsLine(r)}`, COLORS.green);
        rewardCustomer(msg.guild, r.user.id, r);
      } catch (e) {
        console.error(e.response?.data || e);
        await wait.edit(upd(failCard(e)));
      }
    }
  } catch (e) {
    console.error(e.response?.data || e);
    msg.reply(v2(failCard(e))).catch(() => {});
  }
});

// ---------- interactions (menus, buttons, forms) ----------
client.on('interactionCreate', async (i) => {
  try {
    if (!i.customId || !i.customId.startsWith('cc_')) return;
    const isOwner = i.user.id === OWNER_ID;

    if (!isOwner && EXTRA.isBanned(i.user.id) && !i.customId.startsWith('cc_help')) {
      return i.reply(v2(card(COLORS.red, '🚫 You are banned', 'You cannot use this bot. Open a support ticket to appeal.'), EPHEMERAL));
    }
    if (await TOOLS.interaction(i)) return;   // files, databases, ports, backup details
    if (await EXTRA.interaction(i)) return;   // account tools

    // ===== Account (everyone) =====
    if (i.isButton() && i.customId === 'cc_acc_open') {
      const modal = new ModalBuilder()
        .setCustomId('cc_acc')
        .setTitle('Create panel account')
        .addComponents(
          field('first', 'First name', { placeholder: 'John' }),
          field('last', 'Last name', { placeholder: 'Doe' }),
          field('username', 'Username', { placeholder: 'johndoe' }),
          field('email', 'Email', { placeholder: 'john@mail.com' }),
          field('password', 'Password (min 8 characters)', { placeholder: 'Choose a strong password' })
        );
      return i.showModal(modal);
    }

    if (i.isModalSubmit() && i.customId === 'cc_acc') {
      const a = {
        first: i.fields.getTextInputValue('first').trim(),
        last: i.fields.getTextInputValue('last').trim(),
        // panel usernames must be lowercase letters, numbers, . _ -
        username: i.fields.getTextInputValue('username').trim().toLowerCase().replace(/[^a-z0-9._-]/g, ''),
        email: i.fields.getTextInputValue('email').trim(),
      };
      const password = i.fields.getTextInputValue('password');

      if (!a.username) return i.reply(v2(card(COLORS.red, '❌ Invalid username', 'Use letters, numbers, dots, dashes or underscores.'), EPHEMERAL));
      if (password.length < 8) return i.reply(v2(card(COLORS.red, '❌ Password too short', 'Use at least 8 characters.'), EPHEMERAL));

      const store = loadStore();
      const mine = store[i.user.id] || [];
      if (!isOwner && getAccountLimit() > 0 && mine.length >= getAccountLimit()) {
        return i.reply(v2(card(COLORS.red, '❌ Limit reached', `You already created an account (**${mine[0].username}**). Ask the owner if you need help.`), EPHEMERAL));
      }

      await i.reply(v2(card(COLORS.yellow, '⏳ Creating account...', `Setting up **${a.username}**...`), EPHEMERAL));
      try {
        const u = await createAccount({ ...a, password });
        store[i.user.id] = [...mine, { id: u.id, username: u.username }];
        saveStore(store);
        audit('👤 New user', `**${u.username}** (panel ID ${u.id}) created by <@${i.user.id}>.`, COLORS.green);

        const dmOk = await i.user.send(v2(accountDmCard({ ...a, username: u.username }, password))).then(() => true).catch(() => false);
        const done = card(
          COLORS.green,
          '✅ Account created',
          `**Username:** ${u.username}\n**Email:** ${u.email}\n\n${dmOk ? '📩 Your login details were sent to your DMs.' : '⚠️ I could not DM you. Enable DMs from server members and ask the owner to reset your password.'}`,
          [linkRow('Open panel', PANEL)]
        );
        return i.editReply(upd(done));
      } catch (e) {
        console.error('createAccount failed:', e.response?.status, JSON.stringify(e.response?.data) || e.message);
        return i.editReply(upd(failCard(e)));
      }
    }

    // ===== Client key (owner) =====
    if (i.customId === 'cc_key_open' || i.customId === 'cc_key') {
      if (!isOwner) return i.reply(v2(denyCard('set the client key'), EPHEMERAL));

      if (i.isButton()) {
        const modal = new ModalBuilder()
          .setCustomId('cc_key')
          .setTitle('Panel client API key')
          .addComponents(field('key', 'Client API key (ptlc_...)', { placeholder: 'ptlc_xxxxxxxx' }));
        return i.showModal(modal);
      }

      if (i.isModalSubmit()) {
        const key = i.fields.getTextInputValue('key').trim();
        await i.reply(v2(card(COLORS.yellow, '⏳ Checking key...'), EPHEMERAL));
        try {
          await axios.get(PANEL + '/api/client', { headers: headers(key), params: { per_page: 1 } });
        } catch (e) {
          return i.editReply(upd(card(COLORS.red, '❌ Key rejected', errText(e))));
        }
        config.clientKey = key;
        saveConfig();
        return i.editReply(upd(card(COLORS.green, '✅ Client key saved', `The server manager is ready. Use \`${PREFIX}manage\`.`)));
      }
    }

    // ===== Server list + manager (owner: all servers, others: their own) =====
    if (i.isButton() && i.customId.startsWith('cc_sv_open:')) {
      const filterKey = i.customId.slice('cc_sv_open:'.length);
      if (filterKey !== 'me' && !isOwner) return i.reply(v2(denyCard('view this list'), EPHEMERAL));
      await i.reply(v2(card(COLORS.yellow, '⏳ Loading servers...'), EPHEMERAL));
      try {
        if (!getClientKey()) {
          let ok = false;
          let why = '';
          try { ok = await ensureClientKey(); } catch (e) { why = e.message; }
          if (!ok) return i.editReply(upd(noKeyCard(isOwner, why)));
        }
        const servers = await getList(i.user.id, filterKey);
        const m = await i.editReply(upd(listCard(servers, 0, filterKey)));
        view.set(m.id, { page: 0, filterKey });
      } catch (e) {
        console.error(e.response?.data || e);
        await i.editReply(upd(failCard(e)));
      }
      return;
    }

    if (i.isButton() && i.customId.startsWith('cc_pg:')) {
      await i.deferUpdate();
      const [, pg, ...rest] = i.customId.split(':');
      const filterKey = rest.join(':');
      if (filterKey !== 'me' && !isOwner) return i.followUp(v2(denyCard('view this list'), EPHEMERAL));
      try {
        const servers = await getList(i.user.id, filterKey);
        view.set(i.message.id, { page: Number(pg), filterKey });
        await i.editReply(upd(listCard(servers, Number(pg), filterKey)));
      } catch (e) {
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    if (i.isStringSelectMenu() && i.customId === 'cc_mng_sel') {
      await i.deferUpdate();
      const id = i.values[0];
      try {
        if (!(await canAccess(i.user.id, id))) return i.followUp(v2(denyCard('manage this server'), EPHEMERAL));
        await i.editReply(upd(await serverCard(id, isOwner)));
        startLive(i, id);
      } catch (e) {
        console.error(e.response?.data || e);
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    if (i.isButton() && (i.customId.startsWith('cc_pw:') || i.customId.startsWith('cc_rf:'))) {
      await i.deferUpdate();
      const parts = i.customId.split(':');
      const id = parts[parts.length - 1];
      clearLive(i.message.id);
      try {
        if (!(await canAccess(i.user.id, id))) return i.followUp(v2(denyCard('manage this server'), EPHEMERAL));
        if (i.customId.startsWith('cc_pw:')) {
          if (['stop', 'kill', 'restart'].includes(parts[1])) expectedStop.set(id, Date.now() + 120000);
          await capi.post(`/servers/${id}/power`, { signal: parts[1] });
          await sleep(1500);
        }
        await i.editReply(upd(await serverCard(id, isOwner)));
        startLive(i, id);
      } catch (e) {
        console.error(e.response?.data || e);
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    if (i.isButton() && i.customId.startsWith('cc_su:')) {
      if (!isOwner) return i.reply(v2(denyCard('suspend or unsuspend servers'), EPHEMERAL));
      await i.deferUpdate();
      const [, action, id] = i.customId.split(':');
      clearLive(i.message.id);
      try {
        const nid = await numericId(id);
        if (action === 'suspend') expectedStop.set(id, Date.now() + 120000);
        await api.post(`/servers/${nid}/${action}`);
        audit(action === 'suspend' ? '⏸️ Server suspended' : '✅ Server unsuspended', `**${known.get(id)?.name || id}** by <@${i.user.id}>.`, action === 'suspend' ? COLORS.orange : COLORS.green);
        known.set(id, { ...(known.get(id) || { id: nid, name: id }), suspended: action === 'suspend' });
        await sleep(800);
        await i.editReply(upd(await serverCard(id, true)));
        startLive(i, id);
      } catch (e) {
        console.error(e.response?.data || e);
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    // ----- watchdog toggle -----
    if (i.isButton() && i.customId.startsWith('cc_wd:')) {
      await i.deferUpdate();
      const id = i.customId.split(':')[1];
      clearLive(i.message.id);
      try {
        if (!(await canAccess(i.user.id, id))) return i.followUp(v2(denyCard('manage this server'), EPHEMERAL));
        cycleWatch(id, i.user.id);
        await i.editReply(upd(await serverCard(id, isOwner)));
        startLive(i, id);
      } catch (e) {
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    // ----- backups -----
    if (i.isButton() && i.customId.startsWith('cc_bk:')) {
      const id = i.customId.split(':')[1];
      await i.reply(v2(card(COLORS.yellow, '⏳ Loading backups...'), EPHEMERAL));
      try {
        if (!(await canAccess(i.user.id, id))) return i.editReply(upd(denyCard('view these backups')));
        return i.editReply(upd(await backupCard(id)));
      } catch (e) {
        console.error(e.response?.data || e);
        return i.editReply(upd(failCard(e)));
      }
    }

    if (i.isButton() && (i.customId.startsWith('cc_bkn:') || i.customId.startsWith('cc_bkf:'))) {
      await i.deferUpdate();
      const id = i.customId.split(':')[1];
      try {
        if (!(await canAccess(i.user.id, id))) return i.followUp(v2(denyCard('manage this server'), EPHEMERAL));
        let note = '';
        if (i.customId.startsWith('cc_bkn:')) {
          const r = await rotatingBackup(id);
          note = `✅ Backup **${r.backup.name}** started${r.removed ? ` (removed the oldest: ${r.removed})` : ''}. It can take a moment to finish.`;
        }
        await i.editReply(upd(await backupCard(id, note)));
      } catch (e) {
        console.error(e.response?.data || e);
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    // ----- resize (owner) -----
    if (i.isButton() && i.customId.startsWith('cc_rs:')) {
      if (!isOwner) return i.reply(v2(denyCard('resize servers'), EPHEMERAL));
      const id = i.customId.split(':')[1];
      const modal = new ModalBuilder()
        .setCustomId(`cc_rsm:${id}`)
        .setTitle('Resize server')
        .addComponents(
          field('ram', 'RAM (MB) - blank keeps current', { placeholder: '4096', required: false }),
          field('cpu', 'CPU (%) - blank keeps current', { placeholder: '200', required: false }),
          field('disk', 'Disk (MB) - blank keeps current', { placeholder: '10240', required: false })
        );
      return i.showModal(modal);
    }

    if (i.isModalSubmit() && i.customId.startsWith('cc_rsm:')) {
      if (!isOwner) return i.reply(v2(denyCard('resize servers'), EPHEMERAL));
      const id = i.customId.split(':')[1];
      const num = (k) => { const v = i.fields.getTextInputValue(k).trim(); return v === '' ? undefined : Number(v); };
      const ram = num('ram'), cpu = num('cpu'), disk = num('disk');
      const vals = [ram, cpu, disk];
      if (vals.every((v) => v === undefined) || vals.some((v) => v !== undefined && !(Number.isFinite(v) && v >= 0))) {
        return i.reply(v2(card(COLORS.red, '❌ Invalid numbers', 'Enter at least one valid number.'), EPHEMERAL));
      }
      await i.reply(v2(card(COLORS.yellow, '⏳ Resizing...'), EPHEMERAL));
      try {
        const nid = await numericId(id);
        const res = await resizeServer(nid, { ram, cpu, disk });
        audit('📐 Server resized', `**${known.get(id)?.name || id}** is now ${res.ram} MB RAM · ${res.cpu}% CPU · ${res.disk} MB disk.`, COLORS.blue);
        return i.editReply(upd(card(COLORS.green, '✅ Resized', `RAM ${res.ram} MB · CPU ${res.cpu}% · Disk ${res.disk} MB\nRestart the server so RAM and CPU changes apply.`)));
      } catch (e) {
        console.error(e.response?.data || e);
        return i.editReply(upd(failCard(e)));
      }
    }

    // ----- reset own panel password (everyone) -----
    if (i.isButton() && i.customId === 'cc_rp_open') {
      const modal = new ModalBuilder()
        .setCustomId('cc_rp')
        .setTitle('Reset panel password')
        .addComponents(field('password', 'New password (min 8 characters)', { placeholder: 'Choose a strong password' }));
      return i.showModal(modal);
    }

    if (i.isModalSubmit() && i.customId === 'cc_rp') {
      const password = i.fields.getTextInputValue('password');
      if (password.length < 8) return i.reply(v2(card(COLORS.red, '❌ Password too short', 'Use at least 8 characters.'), EPHEMERAL));
      const mine = loadStore()[i.user.id] || [];
      if (!mine.length) {
        return i.reply(v2(card(COLORS.red, '❌ No account found', 'You have no panel account made through the bot. Ask the owner to reset it.'), EPHEMERAL));
      }
      await i.reply(v2(card(COLORS.yellow, '⏳ Updating password...'), EPHEMERAL));
      try {
        for (const acc of mine) await setUserPassword(acc.id, password);
        return i.editReply(upd(card(COLORS.green, '✅ Password changed', `The panel password for **${mine.map((a) => a.username).join(', ')}** was updated.`, [linkRow('Open panel', PANEL)])));
      } catch (e) {
        console.error(e.response?.data || e);
        return i.editReply(upd(failCard(e)));
      }
    }

    if (i.isButton() && i.customId === 'cc_back') {
      await i.deferUpdate();
      clearLive(i.message.id);
      const ctx = view.get(i.message.id) || defaultView(isOwner);
      try {
        const servers = await getList(i.user.id, ctx.filterKey);
        await i.editReply(upd(listCard(servers, ctx.page, ctx.filterKey)));
      } catch (e) {
        await i.followUp(v2(failCard(e), EPHEMERAL));
      }
      return;
    }

    if (i.isButton() && i.customId.startsWith('cc_con:')) {
      const id = i.customId.split(':')[1];
      await i.reply(v2(card(COLORS.yellow, '⏳ Reading console...'), EPHEMERAL));
      try {
        if (!(await canAccess(i.user.id, id))) return i.editReply(upd(denyCard('read this console')));
        return i.editReply(upd(consoleCard('🖥️ Console (last lines)', await getConsoleLines(id))));
      } catch (e) {
        console.error(e.response?.data || e);
        return i.editReply(upd(failCard(e)));
      }
    }

    if (i.isButton() && i.customId.startsWith('cc_cmd:')) {
      const id = i.customId.split(':')[1];
      const modal = new ModalBuilder()
        .setCustomId(`cc_cmdm:${id}`)
        .setTitle('Send console command')
        .addComponents(field('command', 'Command', { placeholder: 'say Hello' }));
      return i.showModal(modal);
    }

    if (i.isModalSubmit() && i.customId.startsWith('cc_cmdm:')) {
      const id = i.customId.split(':')[1];
      const command = i.fields.getTextInputValue('command').trim();
      await i.reply(v2(card(COLORS.yellow, '⏳ Sending command...'), EPHEMERAL));
      try {
        if (!(await canAccess(i.user.id, id))) return i.editReply(upd(denyCard('use this console')));
        await capi.post(`/servers/${id}/command`, { command });
        await sleep(1500);
        return i.editReply(upd(consoleCard(`✅ Sent: ${command.slice(0, 80)}`, await getConsoleLines(id))));
      } catch (e) {
        console.error(e.response?.data || e);
        return i.editReply(upd(failCard(e)));
      }
    }

    // ===== Help menu =====
    if (i.isStringSelectMenu() && i.customId.startsWith('cc_help:')) {
      const owner = i.customId.split(':')[1];
      if (owner && owner !== i.user.id) {
        return i.reply(v2(card(COLORS.blue, 'Help', `Run \`${PREFIX}help\` to get your own menu.`), EPHEMERAL));
      }
      return i.update(upd(helpCard(i.values[0], i.user.id)));
    }
    if (i.isStringSelectMenu() && i.customId.startsWith('cc_helpc:')) {
      const owner = i.customId.split(':')[1];
      if (owner && owner !== i.user.id) {
        return i.reply(v2(card(COLORS.blue, 'Help', `Run \`${PREFIX}help\` to get your own menu.`), EPHEMERAL));
      }
      const v = i.values[0];
      if (v.startsWith('__page:')) return i.update(upd(helpCard(v.slice(7), i.user.id)));
      return i.update(upd(helpCard('general', i.user.id, v)));
    }

    // ===== Auto maintenance alert buttons (owner) =====
    if (i.isButton() && (i.customId.startsWith('cc_am_un:') || i.customId.startsWith('cc_am_ex:'))) {
      if (!isOwner) return i.reply(v2(denyCard('do this'), EPHEMERAL));
      await i.deferUpdate();
      const id = i.customId.split(':')[1];
      try {
        const nid = await numericId(id);
        await api.post(`/servers/${nid}/unsuspend`);
        known.set(id, { ...(known.get(id) || { id: nid, name: id }), suspended: false });
        heat.delete(id);
        const exempt = i.customId.startsWith('cc_am_ex:');
        if (exempt) { const cfg = amCfg(); if (!cfg.exempt.includes(id)) cfg.exempt.push(id); saveConfig(); }
        audit('✅ Auto-suspend reversed', `**${known.get(id)?.name || id}** was unsuspended by <@${i.user.id}>${exempt ? ' and exempted from auto maintenance' : ''}.`, COLORS.green);
        return i.editReply(upd(card(COLORS.green, '✅ Unsuspended', `**${known.get(id)?.name || id}** is active again${exempt ? ' and will not be checked by auto maintenance' : ''}.`)));
      } catch (e) {
        console.error(e.response?.data || e);
        return i.followUp(v2(failCard(e), EPHEMERAL));
      }
    }

    // ===== Settings (owner only) =====
    if (i.customId.startsWith('cc_st')) {
      if (!isOwner) return i.reply(v2(denyCard('change settings'), EPHEMERAL));
      const refresh = async () => { await i.deferUpdate(); return i.editReply(upd(await settingsCard())); };
      const badNum = () => i.reply(v2(card(COLORS.red, '❌ Invalid number', 'Use a whole number. 0 means unlimited.'), EPHEMERAL));

      if (i.isButton() && i.customId === 'cc_st_open') {
        await i.reply(v2(card(COLORS.yellow, '⏳ Loading settings...'), EPHEMERAL));
        try { return i.editReply(upd(await settingsCard())); } catch (e) { return i.editReply(upd(failCard(e))); }
      }

      if (i.isButton() && (i.customId === 'cc_st_sl' || i.customId === 'cc_st_al')) {
        const server = i.customId === 'cc_st_sl';
        const modal = new ModalBuilder()
          .setCustomId(server ? 'cc_st_slm' : 'cc_st_alm')
          .setTitle(server ? 'Server limit per user' : 'Accounts per Discord user')
          .addComponents(field('n', 'Number (0 = unlimited)', { value: server ? getServerLimit() : getAccountLimit() }));
        return i.showModal(modal);
      }

      if (i.isModalSubmit() && (i.customId === 'cc_st_slm' || i.customId === 'cc_st_alm')) {
        const n = Number(i.fields.getTextInputValue('n'));
        if (!Number.isInteger(n) || n < 0) return badNum();
        const server = i.customId === 'cc_st_slm';
        if (server) S.serverLimit = n; else S.accountLimit = n;
        saveConfig();
        audit('⚙️ Setting changed', `${server ? 'Server limit per user' : 'Accounts per Discord user'} is now ${n || 'unlimited'}.`, COLORS.blue);
        return refresh();
      }

      if (i.isButton() && i.customId === 'cc_st_px') {
        const modal = new ModalBuilder()
          .setCustomId('cc_st_pxm')
          .setTitle('Command prefix')
          .addComponents(field('prefix', 'Prefix (1 to 3 characters)', { value: PREFIX }));
        return i.showModal(modal);
      }

      if (i.isModalSubmit() && i.customId === 'cc_st_pxm') {
        const v = i.fields.getTextInputValue('prefix').trim();
        if (!/^\S{1,3}$/.test(v)) return i.reply(v2(card(COLORS.red, '❌ Invalid prefix', 'Use 1 to 3 characters with no spaces.'), EPHEMERAL));
        S.prefix = v;
        PREFIX = v;
        saveConfig();
        return refresh();
      }

      if (i.isChannelSelectMenu() && i.customId === 'cc_st_log') {
        S.logChannelId = i.values[0];
        saveConfig();
        audit('⚙️ Audit log enabled', 'This channel now receives the audit log.', COLORS.green);
        return refresh();
      }

      if (i.isButton() && i.customId === 'cc_st_logoff') {
        S.logChannelId = '';
        saveConfig();
        return refresh();
      }

      if (i.isStringSelectMenu() && i.customId === 'cc_st_loc') {
        S.locationId = Number(i.values[0]);
        saveConfig();
        return refresh();
      }

      if (i.isButton() && i.customId === 'cc_st_eggs') {
        await i.deferUpdate();
        try { return await i.editReply(upd(await eggsCard())); } catch (e) { return i.followUp(v2(failCard(e), EPHEMERAL)); }
      }

      if (i.isRoleSelectMenu() && i.customId === 'cc_st_role') {
        S.customerRoleId = i.values[0] || '';
        saveConfig();
        return refresh();
      }

      if (i.isButton() && i.customId === 'cc_st_am') {
        await i.deferUpdate();
        return i.editReply(upd(maintCard()));
      }
      if (i.isButton() && (i.customId === 'cc_st_am_tog' || i.customId === 'cc_st_am_clear')) {
        const cfg = amCfg();
        if (i.customId === 'cc_st_am_tog') cfg.enabled = !cfg.enabled; else cfg.exempt = [];
        saveConfig();
        await i.deferUpdate();
        return i.editReply(upd(maintCard()));
      }
      if (i.isButton() && i.customId === 'cc_st_am_edit') {
        const cfg = amCfg();
        const modal = new ModalBuilder()
          .setCustomId('cc_st_am_m')
          .setTitle('Auto maintenance limits')
          .addComponents(
            field('cpu', 'CPU % of the limit (50-100)', { value: cfg.cpu }),
            field('minutes', 'Minutes in a row (5-720)', { value: cfg.minutes })
          );
        return i.showModal(modal);
      }
      if (i.isModalSubmit() && i.customId === 'cc_st_am_m') {
        const cpu = Number(i.fields.getTextInputValue('cpu'));
        const minutes = Number(i.fields.getTextInputValue('minutes'));
        if (!Number.isInteger(cpu) || cpu < 50 || cpu > 100 || !Number.isInteger(minutes) || minutes < 5 || minutes > 720) {
          return i.reply(v2(card(COLORS.red, '❌ Invalid values', 'CPU must be 50 to 100 and minutes 5 to 720 (whole numbers).'), EPHEMERAL));
        }
        const cfg = amCfg();
        cfg.cpu = cpu;
        cfg.minutes = minutes;
        saveConfig();
        await i.deferUpdate();
        return i.editReply(upd(maintCard()));
      }

      if (i.isButton() && i.customId === 'cc_st_back') return refresh();

      if (i.isStringSelectMenu() && i.customId === 'cc_st_eggtype') {
        await i.deferUpdate();
        const type = i.values[0];
        try {
          const eggs = (await allEggs()).slice().sort((a, b) => Number(EGG_MATCH[type].test(b.name)) - Number(EGG_MATCH[type].test(a.name)));
          const options = [{ label: 'Automatic (find by name)', value: 'auto' }].concat(
            eggs.slice(0, 24).map((e) => ({ label: String(e.name).slice(0, 100), description: `Nest: ${e.nestName}`.slice(0, 100), value: `${e.nest}:${e.id}` }))
          );
          return await i.editReply(upd(card(
            COLORS.blue,
            `${TYPES[type].emoji} Egg for ${TYPES[type].label}`,
            'Pick the egg to use. Likely matches are listed first.',
            [
              rowOf(new StringSelectMenuBuilder().setCustomId(`cc_st_eggpick:${type}`).setPlaceholder('Choose an egg').addOptions(options)),
              rowOf(btn('cc_st_eggs', 'Back', ButtonStyle.Secondary)),
            ]
          )));
        } catch (e) {
          return i.followUp(v2(failCard(e), EPHEMERAL));
        }
      }

      if (i.isStringSelectMenu() && i.customId.startsWith('cc_st_eggpick:')) {
        const type = i.customId.split(':')[1];
        const v = i.values[0];
        S.eggs = S.eggs || {};
        if (v === 'auto') delete S.eggs[type]; else S.eggs[type] = v;
        saveConfig();
        await i.deferUpdate();
        try { return await i.editReply(upd(await eggsCard())); } catch (e) { return i.followUp(v2(failCard(e), EPHEMERAL)); }
      }
      return;
    }

    // ===== Deploy (owner only): type -> basics form -> review screen -> deploy =====
    if (i.customId === 'cc_type' || i.customId.startsWith('cc_deploy:') || i.customId.startsWith('cc_dp') || i.customId.startsWith('cc_tt:') || i.customId.startsWith('cc_dt:')) {
      if (!isOwner) return i.reply(v2(denyCard('use this'), EPHEMERAL));
      const expired = () => i.reply(v2(card(COLORS.red, '⌛ Session expired', `Run \`${PREFIX}deploy\` again.`), EPHEMERAL));
      const bad = (msgText) => i.reply(v2(card(COLORS.red, '❌ Check your input', msgText), EPHEMERAL));

      // !deploy @user: type -> basics form (no user field) -> review screen with separate backup/database/port fields
      if (i.isStringSelectMenu() && i.customId.startsWith('cc_tt:')) {
        const panelId = i.customId.split(':')[1];
        const type = i.values[0];
        const t = TYPES[type];
        const modal = new ModalBuilder()
          .setCustomId(`cc_dt:${type}:${panelId}`)
          .setTitle(`Deploy ${t.label}`)
          .addComponents(
            field('name', 'Server name', { placeholder: 'MyServer' }),
            field('ram', 'RAM (MB)', { value: t.ram }),
            field('cpu', 'CPU (%)', { value: 100 }),
            field('disk', 'Disk (MB)', { value: t.disk })
          );
        return i.showModal(modal);
      }

      if (i.isModalSubmit() && i.customId.startsWith('cc_dt:')) {
        const [, type, panelId] = i.customId.split(':');
        const d = {
          type,
          name: i.fields.getTextInputValue('name').trim(),
          userRef: String(panelId),
          locked: true,
          ram: Number(i.fields.getTextInputValue('ram')),
          cpu: Number(i.fields.getTextInputValue('cpu')),
          disk: Number(i.fields.getTextInputValue('disk')),
          backups: 1,
          databases: 1,
          allocations: 1,
        };
        const err = checkDraft(d);
        if (err) return bad(err);
        await i.reply(v2(reviewCard(d)));
        const m = await i.fetchReply();
        saveDraft(m.id, d);
        return;
      }

      // 1) type chosen -> basics form
      if (i.isStringSelectMenu() && i.customId === 'cc_type') {
        const type = i.values[0];
        const t = TYPES[type];
        const modal = new ModalBuilder()
          .setCustomId(`cc_deploy:${type}`)
          .setTitle(`Deploy ${t.label}`)
          .addComponents(
            field('name', 'Server name', { placeholder: 'MyServer' }),
            field('user', 'Panel user (email or ID)', { placeholder: 'user@mail.com or 5' }),
            field('ram', 'RAM (MB)', { value: t.ram }),
            field('cpu', 'CPU (%)', { value: 100 }),
            field('disk', 'Disk (MB)', { value: t.disk })
          );
        return i.showModal(modal);
      }

      // 2) basics submitted -> review screen
      if (i.isModalSubmit() && i.customId.startsWith('cc_deploy:')) {
        const d = {
          type: i.customId.split(':')[1],
          name: i.fields.getTextInputValue('name').trim(),
          userRef: i.fields.getTextInputValue('user').trim(),
          ram: Number(i.fields.getTextInputValue('ram')),
          cpu: Number(i.fields.getTextInputValue('cpu')),
          disk: Number(i.fields.getTextInputValue('disk')),
          backups: 1,
          databases: 1,
          allocations: 1,
        };
        const err = checkDraft(d);
        if (err) return bad(err);
        await i.reply(v2(reviewCard(d)));
        const m = await i.fetchReply();
        saveDraft(m.id, d);
        return;
      }

      // edit basics (prefilled)
      if (i.isButton() && i.customId === 'cc_dp_edit') {
        const d = drafts.get(i.message.id);
        if (!d) return expired();
        const fields = [field('name', 'Server name', { value: d.name })];
        if (!d.locked) fields.push(field('user', 'Panel user (email or ID)', { value: d.userRef }));
        fields.push(
          field('ram', 'RAM (MB)', { value: d.ram }),
          field('cpu', 'CPU (%)', { value: d.cpu }),
          field('disk', 'Disk (MB)', { value: d.disk })
        );
        const modal = new ModalBuilder().setCustomId('cc_dpe').setTitle('Edit basics').addComponents(...fields);
        return i.showModal(modal);
      }

      if (i.isModalSubmit() && i.customId === 'cc_dpe') {
        const d = i.message && drafts.get(i.message.id);
        if (!d) return expired();
        const next = {
          ...d,
          name: i.fields.getTextInputValue('name').trim(),
          userRef: d.locked ? d.userRef : i.fields.getTextInputValue('user').trim(),
          ram: Number(i.fields.getTextInputValue('ram')),
          cpu: Number(i.fields.getTextInputValue('cpu')),
          disk: Number(i.fields.getTextInputValue('disk')),
        };
        const err = checkDraft(next);
        if (err) return bad(err);
        saveDraft(i.message.id, next);
        return i.update(upd(reviewCard(next)));
      }

      // edit backups / databases / allocations (prefilled)
      if (i.isButton() && i.customId === 'cc_dp_lim') {
        const d = drafts.get(i.message.id);
        if (!d) return expired();
        const modal = new ModalBuilder()
          .setCustomId('cc_dpl')
          .setTitle('Backups, databases, ports')
          .addComponents(
            field('backups', 'Backups (0 = none allowed)', { value: d.backups }),
            field('databases', 'Databases (0 = none allowed)', { value: d.databases }),
            field('allocations', 'Allocations / ports (1 = main port)', { value: d.allocations })
          );
        return i.showModal(modal);
      }

      if (i.isModalSubmit() && i.customId === 'cc_dpl') {
        const d = i.message && drafts.get(i.message.id);
        if (!d) return expired();
        const next = {
          ...d,
          backups: Number(i.fields.getTextInputValue('backups')),
          databases: Number(i.fields.getTextInputValue('databases')),
          allocations: Number(i.fields.getTextInputValue('allocations')),
        };
        const err = checkDraft(next);
        if (err) return bad(err);
        saveDraft(i.message.id, next);
        return i.update(upd(reviewCard(next)));
      }

      if (i.isButton() && i.customId === 'cc_dp_cancel') {
        drafts.delete(i.message.id);
        return i.update(upd(card(COLORS.blue, 'Deployment cancelled', 'Nothing was created.')));
      }

      // 3) deploy
      if (i.isButton() && i.customId === 'cc_dp_go') {
        const d = drafts.get(i.message.id);
        if (!d) return expired();
        drafts.delete(i.message.id);
        await i.update(upd(deployingCard(d, 0)));
        try {
          const r = await deployServer(d, (n) => i.editReply(upd(deployingCard(d, n))));
          audit('🚀 Server deployed', `**${r.server.name}** (${TYPES[r.type].label}) for ${r.user.username} · ${specsLine(r)} · ${limitsLine(r)}`, COLORS.green);
          rewardCustomer(i.guild, r.user.id, r);
          const dmOk = await i.user.send(v2(doneCard(r, 'Server details'))).then(() => true).catch(() => false);
          await i.editReply(upd(doneCard(r, dmOk ? '📩 Details sent to your DMs.' : '⚠️ Could not DM you (DMs closed).')));
        } catch (e) {
          console.error(e.response?.data || e);
          saveDraft(i.message.id, d); // keep the settings so you can fix and retry
          await i.editReply(upd(reviewCard(d, `❌ Deploy failed: ${errText(e)}`)));
        }
        return;
      }
    }
  } catch (e) {
    console.error(e);
  }
});

client.login(DISCORD_TOKEN).catch((e) => {
  if (/disallowed intents/i.test(String(e.message))) {
    console.error('Login failed: turn on "Server Members Intent" and "Message Content Intent" in the Discord developer portal (Bot > Privileged Gateway Intents), or set INVITES=off in .env to run without the invite tracker.');
  } else {
    console.error('Login failed:', e.message);
  }
  process.exit(1);
});
