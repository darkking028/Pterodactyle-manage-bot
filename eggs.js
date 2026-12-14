// Egg and nest manager.
// Pterodactyl's public API cannot create nests or import eggs, so this signs in to the panel's admin area
// (the same way a browser does) with an admin account and uses the admin pages' own forms.
// The admin login is saved from Discord (!eggs -> Admin login) or read from PANEL_ADMIN_EMAIL / PANEL_ADMIN_PASSWORD.
const { ButtonStyle, ModalBuilder, StringSelectMenuBuilder } = require('discord.js');

const MAX_BYTES = 2 * 1024 * 1024;

module.exports = function initEggs(client, deps) {
  const {
    api, PANEL, OWNER_ID, getPrefix, S, saveConfig, getCreds, card, v2, upd, rowOf, btn, field,
    COLORS, EPHEMERAL, denyCard, failCard, errText, TYPES, invalidateEggs, ensureClientKey,
  } = deps;

  // ---------------------------------------------------------- panel admin session
  let sess = null; // { cookies, at }
  const cookieHeader = () => Object.entries(sess.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const absorb = (res) => {
    for (const c of res.headers.getSetCookie?.() || []) {
      const kv = c.split(';')[0];
      const at = kv.indexOf('=');
      if (at > 0) sess.cookies[kv.slice(0, at).trim()] = kv.slice(at + 1).trim();
    }
  };
  async function raw(method, url, { json, form, referer = '/admin/nests' } = {}) {
    const h = {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: PANEL,
      Referer: PANEL + referer,
      Cookie: cookieHeader(),
      'X-XSRF-TOKEN': decodeURIComponent(sess.cookies['XSRF-TOKEN'] || ''),
    };
    let body;
    if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form; // multipart sets its own content type
    const r = await fetch(PANEL + url, { method, headers: h, body, redirect: 'manual' });
    absorb(r);
    return r;
  }
  async function login(email, password) {
    sess = { cookies: {}, at: Date.now() };
    await raw('GET', '/sanctum/csrf-cookie', { referer: '/auth/login' });
    const r = await raw('POST', '/auth/login', { json: { user: email, password }, referer: '/auth/login' });
    const j = await r.json().catch(() => null);
    if (r.status !== 200) throw new Error(`Panel login failed: ${j?.errors?.[0]?.detail || `HTTP ${r.status}`}`);
    if (j?.data?.complete === false) throw new Error('That panel account uses 2FA, so the bot cannot sign in. Use an admin account without 2FA.');
    return true;
  }
  async function admin(method, url, opts) {
    const { email, password } = getCreds();
    if (!email || !password) { const e = new Error('The panel admin login is not set.'); e.noLogin = true; throw e; }
    if (!sess || Date.now() - sess.at > 10 * 60 * 1000) await login(email, password);
    let r = await raw(method, url, opts);
    const expired = r.status === 419 || r.status === 401 || (r.status >= 300 && r.status < 400 && /\/auth\/login/.test(r.headers.get('location') || ''));
    if (expired) { await login(email, password); r = await raw(method, url, opts); }
    return r;
  }
  async function failure(r) {
    let msg = `The panel answered HTTP ${r.status}.`;
    try {
      const j = await r.json();
      const errs = j.errors;
      if (Array.isArray(errs)) msg = errs.map((e) => e.detail || e.message).filter(Boolean).join('\n') || msg;
      else if (errs && typeof errs === 'object') msg = Object.values(errs).flat().join('\n') || msg;
      else if (j.message) msg = j.message;
    } catch {
      if (r.status === 403) msg = 'That panel account is not an administrator.';
      else if (r.status >= 300 && r.status < 400) msg = `The panel refused the request and sent the browser back to ${r.headers.get('location') || 'another page'}. Check the admin account and the file.`;
    }
    return new Error(msg);
  }

  // ------------------------------------------------------------ panel actions
  async function createNest(name, description) {
    const r = await admin('POST', '/admin/nests/new', { json: { name, description: description || '' }, referer: '/admin/nests/new' });
    const m = /\/admin\/nests\/view\/(\d+)/.exec(r.headers.get('location') || '');
    if (r.status >= 300 && r.status < 400 && m) return Number(m[1]);
    throw await failure(r);
  }
  async function importEgg(buf, filename, nestId) {
    const fd = new FormData();
    fd.append('import_file', new Blob([buf], { type: 'application/json' }), filename);
    fd.append('import_to_nest', String(nestId));
    const r = await admin('POST', '/admin/nests/egg/import', { form: fd, referer: '/admin/nests' });
    const m = /\/admin\/nests\/egg\/(\d+)/.exec(r.headers.get('location') || '');
    if (r.status >= 300 && r.status < 400 && m) return Number(m[1]);
    throw await failure(r);
  }

  // ------------------------------------------------------------ files
  const rawUrl = (u) => u.replace(/^https?:\/\/github\.com\/(.+?)\/blob\/(.+)$/i, 'https://raw.githubusercontent.com/$1/$2');
  async function download(url) {
    const r = await fetch(rawUrl(url), { redirect: 'follow' });
    if (!r.ok) throw new Error(`Download failed (HTTP ${r.status}).`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('That file is too big for an egg (2 MB max).');
    return buf;
  }
  function checkEgg(buf) {
    let j;
    try { j = JSON.parse(buf.toString('utf8')); } catch { throw new Error('That is not valid JSON. Use the raw egg file.'); }
    if (!j || typeof j !== 'object' || !j.name || !(j.meta || j.startup)) throw new Error('That does not look like a Pterodactyl egg file.');
    return { name: String(j.name) };
  }

  async function runImport(sources, nestId) {
    const lines = [];
    let last = null;
    let okCount = 0;
    for (const s of sources) {
      try {
        const buf = await download(s.url);
        const info = checkEgg(buf);
        const file = /\.json$/i.test(s.name) ? s.name : `${s.name}.json`;
        const eggId = await importEgg(buf, file, nestId);
        lines.push(`✅ **${info.name}** (egg ID ${eggId})`);
        last = { nestId, eggId, name: info.name };
        okCount++;
      } catch (e) {
        if (e.noLogin) throw e;
        lines.push(`❌ **${s.name}** - ${e.message}`);
      }
    }
    invalidateEggs();
    return { lines, last, okCount };
  }

  // ------------------------------------------------------------ cards
  const loginCard = (extra = '') => card(
    COLORS.red,
    '🔑 Panel admin login needed',
    `Pterodactyl's API cannot create nests or import eggs, so the bot signs in to the admin area like a browser.\nUse an administrator account **without 2FA**.${extra ? `\n\n${extra}` : ''}`,
    [rowOf(btn('eg_login', 'Set admin login', ButtonStyle.Primary).setEmoji('🔑'))]
  );
  const errCard = (e) => (e.noLogin ? loginCard() : failCard(e));

  async function overviewCard() {
    const r = await api.get('/nests', { params: { include: 'eggs', per_page: 50 } });
    const blocks = r.data.data.map((n) => {
      const a = n.attributes;
      const eggs = (a.relationships?.eggs?.data || []).map((e) => e.attributes.name);
      const list = eggs.length ? eggs.slice(0, 8).join(', ') + (eggs.length > 8 ? `, +${eggs.length - 8} more` : '') : '*no eggs yet*';
      return `**${a.name}** · nest ${a.id} · ${eggs.length} egg${eggs.length === 1 ? '' : 's'}\n${list}`;
    });
    const { email } = getCreds();
    const body = `${(blocks.join('\n\n') || 'No nests yet.').slice(0, 3200)}\n\n**Admin login:** ${email ? `✅ ${email}` : '❌ not set'}\n-# Import a file: send ${getPrefix()}importegg with the egg .json attached, or paste a link.`;
    return card(COLORS.blue, '🥚 Eggs & nests', body, [rowOf(
      btn('eg_link', 'Import from link', ButtonStyle.Primary).setEmoji('🔗'),
      btn('eg_newnest', 'Create nest', ButtonStyle.Secondary).setEmoji('📁'),
      btn('eg_login', 'Admin login', ButtonStyle.Secondary).setEmoji('🔑'))]);
  }

  async function nestPickerCard(sources) {
    const r = await api.get('/nests', { params: { per_page: 50 } });
    const nests = r.data.data.map((x) => x.attributes);
    const options = [{ label: 'Create a new nest...', value: 'new', emoji: '➕', description: 'Make a new nest and import into it' }].concat(
      nests.slice(0, 24).map((n) => ({ label: String(n.name).slice(0, 100), value: String(n.id), description: String(n.description || `Nest ${n.id}`).slice(0, 100) })));
    return card(
      COLORS.blue,
      '🥚 Import egg',
      `Importing **${sources.length}** file${sources.length === 1 ? '' : 's'}:\n${sources.map((s) => `➤ ${s.name}`).join('\n')}\n\nChoose the nest to put ${sources.length === 1 ? 'it' : 'them'} in.`,
      [rowOf(new StringSelectMenuBuilder().setCustomId('eg_nest').setPlaceholder('Choose a nest').addOptions(options))]
    );
  }

  function resultCard(res) {
    const body = res.lines.join('\n');
    const rows = [];
    if (res.okCount === 1 && res.last) {
      rows.push(rowOf(new StringSelectMenuBuilder().setCustomId(`eg_use:${res.last.nestId}:${res.last.eggId}`).setPlaceholder('Use this egg for a server type...').addOptions(
        Object.entries(TYPES).map(([value, t]) => ({ label: t.label, value, emoji: t.emoji, description: `Deploy ${t.label} servers with this egg` })))));
    }
    return card(res.okCount ? COLORS.green : COLORS.red, res.okCount ? '✅ Egg import finished' : '❌ Egg import failed', body, rows, {
      subtitle: res.okCount ? 'It is now available in the panel' : 'Nothing was imported',
    });
  }

  // pending imports: private/public picker message id -> sources
  const pending = new Map();
  const remember = (id, sources) => { pending.set(id, sources); if (pending.size > 100) pending.delete(pending.keys().next().value); };

  const sourcesFrom = (attachments, texts) => {
    const out = [];
    for (const a of attachments ? [...attachments.values()] : []) {
      if (/\.json$/i.test(a.name || '') || /json/i.test(a.contentType || '')) out.push({ name: a.name || 'egg.json', url: a.url });
    }
    for (const t of texts) {
      if (/^https?:\/\//i.test(t)) out.push({ name: decodeURIComponent(t.split('?')[0].split('/').pop() || 'egg.json'), url: t });
    }
    return out.slice(0, 10);
  };

  // ------------------------------------------------------------ commands
  client.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    const prefix = getPrefix();
    if (!msg.content.startsWith(prefix)) return;
    const args = msg.content.slice(prefix.length).trim().split(/\s+/);
    const cmd = (args.shift() || '').toLowerCase();
    if (!['eggs', 'importegg', 'createnest'].includes(cmd)) return;
    const reply = (c) => msg.reply(v2(c));
    if (msg.author.id !== OWNER_ID) return reply(denyCard('manage eggs and nests'));

    try {
      if (cmd === 'eggs') return await reply(await overviewCard());

      if (cmd === 'importegg') {
        const sources = sourcesFrom(msg.attachments, args);
        if (!sources.length) {
          return await reply(card(COLORS.blue, '🥚 Import egg', `Send \`${prefix}importegg\` with the egg's **.json file attached**, or paste a link to it:\n\`${prefix}importegg https://raw.githubusercontent.com/.../egg-paper.json\`\n-# GitHub page links work too. Egg files come from the Pterodactyl eggs repositories.`));
        }
        const m = await reply(await nestPickerCard(sources));
        remember(m.id, sources);
        return;
      }

      if (cmd === 'createnest') {
        const [name, ...d] = args.join(' ').split('|');
        if (!name.trim()) return await reply(card(COLORS.blue, 'Usage', `\`${prefix}createnest <name> | <description>\`\nThe description is optional.`));
        const id = await createNest(name.trim().slice(0, 100), d.join('|').trim().slice(0, 250));
        return await reply(card(COLORS.green, '📁 Nest created', `**${name.trim()}** is nest **${id}**.\nImport eggs into it with \`${prefix}importegg\`.`));
      }
    } catch (e) {
      console.error('[eggs]', e);
      reply(errCard(e)).catch(() => {});
    }
  });

  // ------------------------------------------------------------ interactions
  client.on('interactionCreate', async (i) => {
    const cid = i.customId;
    if (!cid || !cid.startsWith('eg_')) return;
    if (i.user.id !== OWNER_ID) return i.reply(v2(denyCard('manage eggs and nests'), EPHEMERAL)).catch(() => {});
    try {
      // ---- admin login
      if (cid === 'eg_login' && i.isButton()) {
        const { email } = getCreds();
        return await i.showModal(new ModalBuilder().setCustomId('eg_loginm').setTitle('Panel admin login').addComponents(
          field('email', 'Admin email or username', { value: email || undefined }),
          field('password', 'Password', { placeholder: 'Saved in the bot, never shown again' })));
      }
      if (cid === 'eg_loginm' && i.isModalSubmit()) {
        const email = i.fields.getTextInputValue('email').trim();
        const password = i.fields.getTextInputValue('password');
        await i.reply(v2(card(COLORS.yellow, '⏳ Checking the login...'), EPHEMERAL));
        try {
          await login(email, password);
          const t = await raw('GET', '/admin/nests');
          if (t.status !== 200) throw new Error('That account can sign in but is not an administrator.');
        } catch (e) { return await i.editReply(upd(card(COLORS.red, '❌ Login failed', e.message))); }
        S.adminEmail = email;
        S.adminPassword = password;
        saveConfig();
        ensureClientKey().catch(() => {});
        return await i.editReply(upd(card(COLORS.green, '✅ Admin login saved', 'The bot can now import eggs and create nests. It will also use this login to make its own client key if it needs one.')));
      }

      // ---- create a nest
      if (cid === 'eg_newnest' && i.isButton()) {
        return await i.showModal(new ModalBuilder().setCustomId('eg_newnestm').setTitle('Create nest').addComponents(
          field('name', 'Nest name', { placeholder: 'Minecraft' }),
          field('description', 'Description (optional)', { required: false })));
      }
      if (cid === 'eg_newnestm' && i.isModalSubmit()) {
        await i.reply(v2(card(COLORS.yellow, '⏳ Creating the nest...'), EPHEMERAL));
        try {
          const name = i.fields.getTextInputValue('name').trim();
          const id = await createNest(name.slice(0, 100), i.fields.getTextInputValue('description').trim().slice(0, 250));
          return await i.editReply(upd(card(COLORS.green, '📁 Nest created', `**${name}** is nest **${id}**.\nImport eggs into it with \`${getPrefix()}importegg\`.`)));
        } catch (e) { return await i.editReply(upd(errCard(e))); }
      }

      // ---- import from a link
      if (cid === 'eg_link' && i.isButton()) {
        return await i.showModal(new ModalBuilder().setCustomId('eg_linkm').setTitle('Import egg from link').addComponents(
          field('url', 'Link(s) to egg .json files', { placeholder: 'https://raw.githubusercontent.com/...', paragraph: true })));
      }
      if (cid === 'eg_linkm' && i.isModalSubmit()) {
        const sources = sourcesFrom(null, i.fields.getTextInputValue('url').split(/\s+/).filter(Boolean));
        if (!sources.length) return await i.reply(v2(card(COLORS.red, '❌ No links found', 'Paste one or more links that start with https://.'), EPHEMERAL));
        await i.reply(v2(card(COLORS.yellow, '⏳ Loading nests...'), EPHEMERAL));
        try {
          const m = await i.editReply(upd(await nestPickerCard(sources)));
          remember(m.id, sources);
        } catch (e) { await i.editReply(upd(failCard(e))); }
        return;
      }

      // ---- pick the nest (or create one) and import
      if (cid === 'eg_nest' && i.isStringSelectMenu()) {
        const sources = pending.get(i.message.id);
        if (!sources) return await i.reply(v2(card(COLORS.red, '⌛ Session expired', `Run \`${getPrefix()}importegg\` again.`), EPHEMERAL));
        if (i.values[0] === 'new') {
          return await i.showModal(new ModalBuilder().setCustomId('eg_nestimpm').setTitle('New nest for these eggs').addComponents(
            field('name', 'Nest name', { placeholder: 'Minecraft' }),
            field('description', 'Description (optional)', { required: false })));
        }
        await i.deferUpdate();
        await i.editReply(upd(card(COLORS.yellow, '⏳ Importing...', `Sending ${sources.length} file${sources.length === 1 ? '' : 's'} to the panel.`)));
        try {
          const res = await runImport(sources, Number(i.values[0]));
          pending.delete(i.message.id);
          return await i.editReply(upd(resultCard(res)));
        } catch (e) { return await i.editReply(upd(errCard(e))); }
      }
      if (cid === 'eg_nestimpm' && i.isModalSubmit()) {
        const sources = pending.get(i.message?.id);
        if (!sources) return await i.reply(v2(card(COLORS.red, '⌛ Session expired', `Run \`${getPrefix()}importegg\` again.`), EPHEMERAL));
        await i.deferUpdate();
        await i.editReply(upd(card(COLORS.yellow, '⏳ Creating the nest and importing...')));
        try {
          const name = i.fields.getTextInputValue('name').trim();
          const nestId = await createNest(name.slice(0, 100), i.fields.getTextInputValue('description').trim().slice(0, 250));
          const res = await runImport(sources, nestId);
          pending.delete(i.message.id);
          res.lines.unshift(`📁 Created nest **${name}** (ID ${nestId})`);
          return await i.editReply(upd(resultCard(res)));
        } catch (e) { return await i.editReply(upd(errCard(e))); }
      }

      // ---- use the imported egg for a server type
      if (cid.startsWith('eg_use:') && i.isStringSelectMenu()) {
        const [, nest, egg] = cid.split(':');
        const type = i.values[0];
        S.eggs = S.eggs || {};
        S.eggs[type] = `${nest}:${egg}`;
        saveConfig();
        invalidateEggs();
        return await i.update(upd(card(COLORS.green, '✅ Saved', `${TYPES[type].emoji} **${TYPES[type].label}** servers will now use egg **${egg}** (nest ${nest}).`)));
      }
    } catch (e) {
      console.error('[eggs]', e);
      const c = errCard(e);
      if (i.deferred || i.replied) i.editReply(upd(c)).catch(() => {}); else i.reply(v2(c, EPHEMERAL)).catch(() => {});
    }
  });
};
