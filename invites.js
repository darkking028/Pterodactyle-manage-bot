// Invite tracker.
// Works out which invite a new member used (by comparing invite use counts before and after the join) and keeps,
// per inviter:  joins, fake, left, bonus.
//   fake  = the account was younger than the configured age, or the member had joined before (a rejoin)
//   left  = a real member who later left
//   real  = joins - fake - left          total = real + bonus
// Needs the "Server Members Intent" (Discord developer portal) and the Manage Server permission to read invites.
const fs = require('fs');
const path = require('path');
const {
  MessageFlags,
  ChannelType,
  PermissionFlagsBits: P,
  ButtonStyle,
  TextInputStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SectionBuilder,
  ThumbnailBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ChannelSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
} = require('discord.js');

const FILE = path.join(__dirname, 'invites.json');
const V2 = MessageFlags.IsComponentsV2;
const BLUE = 0x5865f2;
const GREEN = 0x57f287;
const RED = 0xed4245;
const NOPING = { parse: [] };
const COMMANDS = ['invites', 'topinvites', 'inviter', 'bonusinvites', 'resetinvites', 'inviteconfig'];

// ------------------------------------------------------------------ data
let data = null;
let timer = null;
const load = () => {
  if (data) return data;
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { data = {}; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  return data;
};
function flush() {
  if (!data) return;
  try {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error('[invites] could not save invites.json:', e.message); }
}
const save = () => { if (!timer) timer = setTimeout(() => { timer = null; flush(); }, 1500); };
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { flush(); process.exit(0); });
process.once('beforeExit', flush);

function guildData(gid) {
  const d = load();
  if (!d[gid]) d[gid] = { cfg: { enabled: true, fakeDays: 7, announceChannel: null }, stats: {}, members: {} };
  const g = d[gid];
  g.cfg = { enabled: true, fakeDays: 7, announceChannel: null, ...(g.cfg || {}) };
  g.stats = g.stats || {};
  g.members = g.members || {};
  return g;
}
const stat = (g, uid) => (g.stats[uid] = g.stats[uid] || { joins: 0, fake: 0, left: 0, bonus: 0 });
function calc(s = {}) {
  const joins = s.joins || 0, fake = s.fake || 0, left = s.left || 0, bonus = s.bonus || 0;
  const real = Math.max(0, joins - fake - left);
  return { joins, fake, left, bonus, real, total: real + bonus };
}

// ------------------------------------------------------------------ ui
const txt = (s) => new TextDisplayBuilder().setContent(s);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
const rowOf = (...c) => new ActionRowBuilder().addComponents(...c);
function card(color, title, body, rows = [], opts = {}) {
  const c = new ContainerBuilder().setAccentColor(color);
  const head = opts.subtitle ? `## ${title}\n-# ${opts.subtitle}` : `## ${title}`;
  if (opts.thumb) c.addSectionComponents(new SectionBuilder().addTextDisplayComponents(txt(head)).setThumbnailAccessory(new ThumbnailBuilder().setURL(opts.thumb)));
  else c.addTextDisplayComponents(txt(head));
  if (body) c.addSeparatorComponents(sep()).addTextDisplayComponents(txt(body));
  for (const r of rows) c.addActionRowComponents(r);
  return c;
}
const out = (c) => ({ components: [c], flags: V2, allowedMentions: NOPING });
const btn = (id, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const idOf = (s) => { const m = /^<@!?(\d+)>$/.exec(s || '') || (/^\d{15,}$/.test(s || '') ? [null, s] : null); return m ? m[1] : null; };
const who = (id) => (id ? `<@${id}>` : 'unknown');

// ------------------------------------------------- finding the inviter
module.exports = function initInvites(client, { OWNER_ID, getPrefix }) {
  const cache = new Map();  // guildId -> Map(code -> { uses, inviterId, maxUses })
  const vanity = new Map(); // guildId -> vanity url uses
  const queues = new Map(); // guildId -> promise chain, so simultaneous joins are handled one by one
  const warned = new Set();

  async function snapshot(guild) {
    const invs = await guild.invites.fetch();
    const m = new Map();
    for (const inv of invs.values()) m.set(inv.code, { uses: inv.uses ?? 0, inviterId: inv.inviterId ?? inv.inviter?.id ?? null, maxUses: inv.maxUses ?? 0 });
    cache.set(guild.id, m);
    if (guild.vanityURLCode) {
      try { vanity.set(guild.id, (await guild.fetchVanityData()).uses); } catch { /* ignore */ }
    }
    return m;
  }
  async function safeSnapshot(guild) {
    try { return await snapshot(guild); } catch (e) {
      if (!warned.has(guild.id)) { warned.add(guild.id); console.error(`[invites] cannot read invites in "${guild.name}" (the bot needs Manage Server):`, e.message); }
      return null;
    }
  }

  async function findInviter(guild) {
    const before = cache.get(guild.id) || new Map();
    const prevVanity = vanity.get(guild.id);
    const now = await safeSnapshot(guild);
    if (!now) return { inviterId: null, code: null, how: 'unknown' };

    const used = [];
    for (const [code, v] of now) {
      const old = before.get(code);
      if (old ? v.uses > old.uses : v.uses > 0) used.push({ code, inviterId: v.inviterId });
    }
    if (used.length === 1) return { inviterId: used[0].inviterId, code: used[0].code, how: 'invite' };
    if (used.length > 1) return { inviterId: null, code: null, how: 'unknown' }; // cannot tell which one

    // nothing went up: a limited-use invite may have just been used up and deleted
    const gone = [...before.entries()].filter(([code, v]) => !now.has(code) && v.maxUses && v.uses + 1 >= v.maxUses);
    if (gone.length === 1) return { inviterId: gone[0][1].inviterId, code: gone[0][0], how: 'invite' };

    if (guild.vanityURLCode && prevVanity !== undefined && (vanity.get(guild.id) ?? 0) > prevVanity) return { inviterId: null, code: guild.vanityURLCode, how: 'vanity' };
    return { inviterId: null, code: null, how: 'unknown' };
  }

  const enqueue = (gid, fn) => {
    const next = (queues.get(gid) || Promise.resolve()).then(fn).catch((e) => console.error('[invites]', e));
    queues.set(gid, next);
    return next;
  };

  async function announce(guild, g, color, text) {
    const id = g.cfg.announceChannel;
    if (!id) return;
    const ch = guild.channels.cache.get(id);
    if (!ch || !ch.isTextBased()) return;
    await ch.send(out(new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(txt(text)))).catch(() => {});
  }

  // ------------------------------------------------------------- events
  client.once('ready', async () => {
    for (const guild of client.guilds.cache.values()) await safeSnapshot(guild);
    console.log('[invites] tracking started.');
  });
  client.on('guildCreate', (guild) => { safeSnapshot(guild); });
  client.on('guildDelete', (guild) => { cache.delete(guild.id); vanity.delete(guild.id); });
  client.on('inviteCreate', (inv) => {
    if (!inv.guild) return;
    const m = cache.get(inv.guild.id) || new Map();
    m.set(inv.code, { uses: inv.uses ?? 0, inviterId: inv.inviterId ?? inv.inviter?.id ?? null, maxUses: inv.maxUses ?? 0 });
    cache.set(inv.guild.id, m);
  });
  client.on('inviteDelete', (inv) => {
    // keep it in the cache for a moment: it may have been deleted because its last use just happened
    const gid = inv.guild?.id;
    if (!gid) return;
    setTimeout(() => cache.get(gid)?.delete(inv.code), 5000);
  });

  client.on('guildMemberAdd', (member) => enqueue(member.guild.id, async () => {
    const guild = member.guild;
    const g = guildData(guild.id);
    if (!g.cfg.enabled) { await safeSnapshot(guild); return; }
    const found = await findInviter(guild);
    if (member.user.bot) return;

    const prev = g.members[member.id];
    const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
    const young = ageDays < g.cfg.fakeDays;
    const fake = young || !!prev;
    const reason = young ? `account younger than ${g.cfg.fakeDays} day(s)` : prev ? 'rejoined the server' : null;
    g.members[member.id] = { inviterId: found.inviterId, code: found.code, how: found.how, fake, reason, joinedAt: Date.now(), left: false };
    if (found.inviterId) {
      const s = stat(g, found.inviterId);
      s.joins++;
      if (fake) s.fake++;
    }
    save();

    let line;
    if (found.how === 'vanity') line = `👋 <@${member.id}> joined with the server's custom invite link.`;
    else if (found.inviterId) line = `👋 <@${member.id}> joined, invited by <@${found.inviterId}> (**${calc(g.stats[found.inviterId]).total}** invites).`;
    else line = `👋 <@${member.id}> joined. I could not tell who invited them.`;
    if (fake) line += `\n-# Counted as a fake invite: ${reason}.`;
    await announce(guild, g, GREEN, line);
  }));

  client.on('guildMemberRemove', (member) => enqueue(member.guild.id, async () => {
    const guild = member.guild;
    const g = guildData(guild.id);
    const rec = g.members[member.id];
    if (!g.cfg.enabled || !rec || rec.left) return;
    rec.left = true;
    rec.leftAt = Date.now();
    if (rec.inviterId && !rec.fake) stat(g, rec.inviterId).left++;
    save();
    await announce(guild, g, RED, `👋 <@${member.id}> left.${rec.inviterId ? ` They were invited by <@${rec.inviterId}>.` : ''}`);
  }));

  // ------------------------------------------------------------ commands
  const canManage = (msg) => msg.author.id === OWNER_ID || !!msg.member?.permissions?.has(P.ManageGuild);

  function configView(g) {
    const c = g.cfg;
    const sel = new ChannelSelectMenuBuilder().setCustomId('iv_ch').setPlaceholder('Channel for join / leave messages').setChannelTypes([ChannelType.GuildText, ChannelType.GuildAnnouncement]).setMinValues(0).setMaxValues(1);
    return card(BLUE, '📨 Invite tracker settings', [
      `**Tracking:** ${c.enabled ? '✅ on' : '⏸️ off'}`,
      `**Fake if the account is younger than:** ${c.fakeDays} day(s)`,
      `**Join / leave messages:** ${c.announceChannel ? `<#${c.announceChannel}>` : 'off'}`,
      '',
      '-# A join is fake when the account is too young or the member joined before. Left counts real members who later left.',
    ].join('\n'), [
      rowOf(btn('iv_tog', c.enabled ? 'Turn off' : 'Turn on', c.enabled ? ButtonStyle.Danger : ButtonStyle.Success), btn('iv_fake', 'Fake account age', ButtonStyle.Primary), btn('iv_chclear', 'Turn off messages')),
      rowOf(sel),
    ]);
  }

  client.on('messageCreate', async (msg) => {
    if (msg.author.bot || !msg.guild) return;
    const prefix = getPrefix();
    const raw = msg.content.trim();
    let args;
    let cmd;
    if (/^-i(\s|$)/i.test(raw)) {
      // shortcut: -i  or  -i @user
      cmd = 'invites';
      args = raw.slice(2).trim().split(/\s+/).filter(Boolean);
    } else {
      if (!msg.content.startsWith(prefix)) return;
      args = msg.content.slice(prefix.length).trim().split(/\s+/);
      cmd = (args.shift() || '').toLowerCase();
      if (cmd === 'i') cmd = 'invites'; // !i
    }
    if (!COMMANDS.includes(cmd)) return;
    const reply = (c) => msg.reply(out(c));
    const g = guildData(msg.guild.id);

    try {
      if (cmd === 'invites') {
        const target = idOf(args[0]) || msg.author.id;
        const n = calc(g.stats[target]);
        const ranking = Object.entries(g.stats).map(([id, s]) => [id, calc(s).total]).sort((a, b) => b[1] - a[1]);
        const rank = ranking.findIndex(([id]) => id === target) + 1;
        const rec = g.members[target];
        const who2 = await client.users.fetch(target).catch(() => null);
        return reply(card(BLUE, '📨 Invites', [
          `${who(target)} has **${n.total}** invite${n.total === 1 ? '' : 's'}.`,
          `✅ **${n.real}** real  ·  🚫 **${n.fake}** fake  ·  🕒 **${n.left}** left  ·  ⭐ **${n.bonus}** bonus`,
          `-# ${n.joins} join${n.joins === 1 ? '' : 's'} counted${rank ? ` · rank #${rank}` : ''}`,
          rec && rec.inviterId ? `\nThey were invited by <@${rec.inviterId}>.` : '',
          !g.cfg.enabled ? '\n⚠️ The tracker is turned off.' : '',
        ].filter((x) => x !== '').join('\n'), [], { thumb: who2?.displayAvatarURL?.({ size: 128 }), subtitle: rank ? `Rank #${rank} in this server` : 'Not ranked yet' }));
      }

      if (cmd === 'topinvites') {
        const rows = Object.entries(g.stats).map(([id, s]) => ({ id, ...calc(s) })).filter((r) => r.total > 0 || r.joins > 0).sort((a, b) => b.total - a.total).slice(0, 10);
        const medal = ['🥇', '🥈', '🥉'];
        return reply(card(BLUE, '🏆 Top inviters', rows.length
          ? rows.map((r, i) => `${medal[i] || `**${i + 1}.**`} <@${r.id}> — **${r.total}** (${r.real} real, ${r.fake} fake, ${r.left} left${r.bonus ? `, ${r.bonus} bonus` : ''})`).join('\n')
          : 'No invites counted yet.', [], { thumb: msg.guild.iconURL({ size: 128 }) || undefined, subtitle: msg.guild.name }));
      }

      if (cmd === 'inviter') {
        const target = idOf(args[0]) || msg.author.id;
        const rec = g.members[target];
        if (!rec) return reply(card(BLUE, '📨 Inviter', `I have no join record for ${who(target)}. They may have joined before the tracker started.`));
        return reply(card(BLUE, '📨 Inviter', [
          `${who(target)} joined <t:${Math.floor(rec.joinedAt / 1000)}:R>.`,
          rec.how === 'vanity' ? 'They used the server\'s custom invite link.' : rec.inviterId ? `Invited by <@${rec.inviterId}>${rec.code ? ` (code \`${rec.code}\`)` : ''}.` : 'I could not tell who invited them.',
          rec.fake ? `🚫 Counted as fake: ${rec.reason}.` : null,
          rec.left ? '🕒 They have left the server.' : null,
        ].filter(Boolean).join('\n')));
      }

      if (cmd === 'bonusinvites') {
        if (!canManage(msg)) return reply(card(RED, '❌ No permission', 'You need the **Manage Server** permission.'));
        const target = idOf(args[0]);
        const amount = Number(args[1]);
        if (!target || !Number.isInteger(amount) || amount === 0) return reply(card(BLUE, 'Usage', `\`${prefix}bonusinvites <@user> <amount>\` (negative removes)`));
        const s = stat(g, target);
        s.bonus = (s.bonus || 0) + amount;
        save();
        return reply(card(GREEN, '⭐ Bonus invites', `${who(target)} now has **${calc(s).total}** invites (${s.bonus} bonus).`));
      }

      if (cmd === 'resetinvites') {
        if (!canManage(msg)) return reply(card(RED, '❌ No permission', 'You need the **Manage Server** permission.'));
        const target = idOf(args[0]);
        if (!target) return reply(card(BLUE, 'Usage', `\`${prefix}resetinvites <@user>\``));
        delete g.stats[target];
        save();
        return reply(card(GREEN, '♻️ Reset', `${who(target)}'s invite counts were reset to 0.`));
      }

      if (cmd === 'inviteconfig') {
        if (!canManage(msg)) return reply(card(RED, '❌ No permission', 'You need the **Manage Server** permission.'));
        return reply(configView(g));
      }
    } catch (e) {
      console.error('[invites] command error', e);
      msg.reply(out(card(RED, '❌ Failed', e.message))).catch(() => {});
    }
  });

  // ------------------------------------------------------- config panel
  client.on('interactionCreate', async (i) => {
    const cid = i.customId;
    if (!cid || !cid.startsWith('iv_') || !i.guild) return;
    try {
      const allowed = i.user.id === OWNER_ID || i.memberPermissions?.has(P.ManageGuild);
      if (!allowed) return i.reply({ components: [card(RED, '❌ No permission', 'You need the **Manage Server** permission.')], flags: V2 | MessageFlags.Ephemeral });
      const g = guildData(i.guild.id);
      const show = () => i.update({ components: [configView(g)] });

      if (cid === 'iv_tog') { g.cfg.enabled = !g.cfg.enabled; if (g.cfg.enabled) safeSnapshot(i.guild); save(); return show(); }
      if (cid === 'iv_chclear') { g.cfg.announceChannel = null; save(); return show(); }
      if (cid === 'iv_ch' && i.isChannelSelectMenu()) { g.cfg.announceChannel = i.values[0] || null; save(); return show(); }
      if (cid === 'iv_fake' && i.isButton()) {
        return i.showModal(new ModalBuilder().setCustomId('iv_fakem').setTitle('Fake account age').addComponents(rowOf(
          new TextInputBuilder().setCustomId('days').setLabel('Fake if younger than (days, 0 = never)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(3).setValue(String(g.cfg.fakeDays)))));
      }
      if (cid === 'iv_fakem' && i.isModalSubmit()) {
        const n = Number(i.fields.getTextInputValue('days'));
        if (!Number.isInteger(n) || n < 0 || n > 365) {
          return i.reply({ components: [card(RED, '❌ Invalid number', 'Use a whole number from 0 to 365.')], flags: V2 | MessageFlags.Ephemeral });
        }
        g.cfg.fakeDays = n;
        save();
        return show();
      }
    } catch (e) { console.error('[invites] interaction error', e); }
  });
};
