// Ticket system - a discord.js port of Hedwig's cogs/ticket.py + gx_ticketcmds.py
// Same data model (panels -> categories, per-category settings), same panel / welcome / close screens,
// same lock / unlock / claim / close / reopen / transcript / delete flow and the same staff commands.
// Data lives in tickets.json next to this file.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
  MediaGalleryBuilder,
  FileBuilder,
  MediaGalleryItemBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  StringSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  AttachmentBuilder,
} = require('discord.js');

const BLACK = 0x000000;
const V2 = MessageFlags.IsComponentsV2;
const EPH = MessageFlags.Ephemeral;
const DATA_FILE = path.join(__dirname, 'tickets.json');
const OPEN_CATEGORY_NAME = 'Tickets';
const CLOSED_CATEGORY_NAME = 'Closed Tickets';
const DEFAULT_NAME_PATTERN = 'ticket-{number}-{user}';

// ---------------------------------------------------------------- data
let cache = null;
function loadData() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { cache = {}; }
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) cache = {};
  return cache;
}
function saveData() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(loadData(), null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('[tickets] could not save tickets.json:', e.message); }
}
function guildData(guildId) {
  const d = loadData();
  const k = String(guildId);
  if (!d[k]) {
    d[k] = { panels: {}, tickets: {}, staffRoles: [], totalTickets: 0, openCategoryId: null, closedCategoryId: null };
    saveData();
  }
  const g = d[k];
  g.panels = g.panels || {};
  g.tickets = g.tickets || {};
  g.staffRoles = g.staffRoles || [];
  return g;
}
function newPanelDefaults(name = 'Support Tickets') {
  return {
    name,
    title: name,
    description: 'Need help? Select a category below to open a ticket.\nOur staff will assist you shortly.',
    placeholder: 'Select a category to open ticket',
    ui_mode: 'dropdown', // dropdown | buttons
    thumbnail: null,
    image: null,
    enabled: true,
    logChannel: null,
    maxTickets: 3,
    ticketMessage: 'Welcome {user}! Please describe your issue and staff will assist you shortly.',
    categories: [],
  };
}
function getOrCreatePanel(gd, pid) {
  if (!gd.panels[pid]) { gd.panels[pid] = newPanelDefaults(); saveData(); }
  return gd.panels[pid];
}

// ------------------------------------------------- per-category settings
const CAT_DEFAULTS = {
  enabled: true,
  welcomeTitle: null,
  welcomeMessage: null,
  staffRoles: [],
  inheritStaff: true,
  pingStaff: true,
  requiredRoles: [],
  openCategoryId: null,
  logChannel: null,
  maxTickets: 0,
  namePattern: null,
  buttonStyle: 'primary',
};
const BUTTON_STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};
const catGet = (cat, key) => {
  const d = CAT_DEFAULTS[key];
  if (!cat) return Array.isArray(d) ? [...d] : d;
  const v = cat[key] === undefined ? d : cat[key];
  return Array.isArray(v) ? [...v] : v;
};
function ensureCatIds(panel) {
  let changed = false;
  for (const c of panel.categories || []) {
    if (!c.id) { c.id = crypto.randomBytes(4).toString('hex'); changed = true; }
  }
  return changed;
}
const findCategory = (panel, name) => (panel.categories || []).find((c) => c.name === name) || null;
function ticketCategory(gd, ticket) {
  if (!ticket) return null;
  const panel = gd.panels[ticket.panelId || ''] || {};
  if (ticket.categoryId) {
    const hit = (panel.categories || []).find((c) => c.id === ticket.categoryId);
    if (hit) return hit;
  }
  return findCategory(panel, ticket.category || '');
}
function staffIdsFor(gd, cat) {
  const glob = (gd.staffRoles || []).map(String);
  const own = catGet(cat, 'staffRoles').map(String);
  const ids = [...new Set([...(catGet(cat, 'inheritStaff') ? glob : []), ...own])];
  return ids.length ? ids : glob; // never leave a ticket with nobody allowed to manage it
}
const pad4 = (n) => String(n).padStart(4, '0');
const renderTemplate = (tpl, { user, category, number, guild }) =>
  tpl.split('{user}').join(user).split('{category}').join(category)
    .split('{ticket}').join(`#${pad4(number)}`).split('{number}').join(pad4(number)).split('{server}').join(guild);
const cleanUsername = (u) => ([...String(u).toLowerCase()].filter((c) => /[\p{L}\p{N}\-_]/u.test(c)).join('').slice(0, 20) || 'user');
function renderChannelName(pattern, number, username, category) {
  const slug = [...category.toLowerCase()].map((ch) => (/[\p{L}\p{N}]/u.test(ch) ? ch : '-')).join('').replace(/^-+|-+$/g, '');
  let base = (pattern || DEFAULT_NAME_PATTERN)
    .split('{number}').join(pad4(number)).split('{user}').join(cleanUsername(username)).split('{category}').join(slug || 'ticket');
  const name = [...base.toLowerCase().replace(/ /g, '-')].filter((c) => /[\p{L}\p{N}\-_]/u.test(c)).join('');
  return (name || `ticket-${pad4(number)}`).slice(0, 100);
}

// ------------------------------------------------------------ ui helpers
const txt = (s) => new TextDisplayBuilder().setContent(s);
const sep = (visible = true) => new SeparatorBuilder().setDivider(visible).setSpacing(SeparatorSpacingSize.Small);
const box = () => new ContainerBuilder().setAccentColor(BLACK);
const rowOf = (...c) => new ActionRowBuilder().addComponents(...c);
const msgOf = (c, extra = 0) => ({ components: [c], flags: V2 | extra });
const quick = (text, extra = 0) => msgOf(box().addTextDisplayComponents(txt(text)), extra);
const NOPING = { parse: [] };
const plainOf = (t) => ({ components: quick(t).components });
// a transcript delivered as a Components V2 card with the .txt file inside it
function transcriptMessage(channel, file, note = '') {
  const c = box();
  c.addTextDisplayComponents(txt(`## 📝 Transcript\n**#${channel.name}** in **${channel.guild.name}**${note ? `\n${note}` : ''}`));
  c.addSeparatorComponents(sep());
  c.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
  return { components: [c], files: [file], flags: V2, allowedMentions: NOPING };
}

function emojiFor(client, str) {
  if (!str) return undefined;
  const m = /^<(a?):(\w{2,32}):(\d{15,22})>$/.exec(str);
  if (!m) return str.startsWith('<') ? undefined : str;
  return client.emojis.cache.has(m[3]) ? { id: m[3], name: m[2], animated: !!m[1] } : undefined;
}
function btn(id, label, style = ButtonStyle.Secondary, emoji, disabled = false) {
  const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
  if (emoji) b.setEmoji(emoji);
  return b;
}

// ---------------------------------------------------------------- module
module.exports = function initTickets(client, { OWNER_ID, getPrefix }) {
  const log = (...a) => console.error('[tickets]', ...a);

  // reply helper that works before/after defer
  async function say(i, text, ephemeral = true) {
    const payload = quick(text, ephemeral ? EPH : 0);
    try {
      if (i.deferred && !i.replied) return await i.editReply({ components: payload.components, flags: V2 });
      if (i.replied || i.deferred) return await i.followUp(payload);
      return await i.reply(payload);
    } catch (e) { log('say failed', e.message); }
  }

  const isOwnerOrManager = (member, userId) =>
    userId === OWNER_ID || !!member?.permissions?.has(P.ManageGuild);

  // ---- staff checks
  function staffAllowed(member, gd, ticket) {
    const ids = new Set(staffIdsFor(gd, ticketCategory(gd, ticket)));
    if (!ids.size) return true;
    if (member.permissions.has(P.Administrator) || member.permissions.has(P.ManageChannels)) return true;
    return member.roles.cache.some((r) => ids.has(r.id));
  }
  function isTicketStaff(member, gd, ticket) {
    if (member.permissions.has(P.Administrator) || member.permissions.has(P.ManageChannels)) return true;
    const ids = new Set(staffIdsFor(gd, ticketCategory(gd, ticket)));
    return member.roles.cache.some((r) => ids.has(r.id));
  }
  async function checkStaff(i) {
    const gd = guildData(i.guild.id);
    const ticket = gd.tickets[i.channel?.id];
    if (!staffAllowed(i.member, gd, ticket)) { await say(i, "You don't have a staff role!"); return false; }
    return true;
  }

  // ---- discord categories
  async function getOrCreateCategory(guild, gd, key, name, staffRoleIds = []) {
    const cur = gd[key] && guild.channels.cache.get(String(gd[key]));
    if (cur && cur.type === ChannelType.GuildCategory) return cur;
    gd[key] = null;
    const byName = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase() === name.toLowerCase());
    if (byName) { gd[key] = byName.id; saveData(); return byName; }
    try {
      const overwrites = [
        { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
        { id: guild.members.me.id, allow: [P.ViewChannel, P.ManageChannels, P.SendMessages, P.ReadMessageHistory] },
      ];
      for (const rid of staffRoleIds) {
        if (guild.roles.cache.has(String(rid))) overwrites.push({ id: String(rid), allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory] });
      }
      const cat = await guild.channels.create({ name, type: ChannelType.GuildCategory, permissionOverwrites: overwrites, reason: 'Auto-created by ticket system' });
      gd[key] = cat.id;
      saveData();
      return cat;
    } catch (e) { log(`failed to create category '${name}':`, e.message); return null; }
  }

  // ---- public panel
  function buildPublicPanel(panel, pid) {
    const cats = panel.categories || [];
    const c = box();
    c.addTextDisplayComponents(txt(`➤  **${panel.title}**`));
    c.addSeparatorComponents(sep());
    c.addTextDisplayComponents(txt(panel.description));
    if (panel.image) c.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(panel.image)));
    c.addSeparatorComponents(sep());

    if (!cats.length) {
      c.addActionRowComponents(rowOf(btn(`tk_open:${pid}`, 'Open Ticket', ButtonStyle.Primary, '🎫')));
    } else {
      // disabled categories are hidden but every visible one keeps its ORIGINAL index
      const visible = cats.slice(0, 25).map((cat, idx) => [idx, cat]).filter(([, cat]) => catGet(cat, 'enabled'));
      if (!visible.length) {
        c.addTextDisplayComponents(txt('No ticket categories are available right now.'));
      } else if (panel.ui_mode === 'buttons') {
        for (let s = 0; s < visible.length; s += 5) {
          c.addActionRowComponents(rowOf(...visible.slice(s, s + 5).map(([idx, cat]) =>
            btn(`tk_btn:${pid}:${idx}`, cat.name.slice(0, 25), BUTTON_STYLES[catGet(cat, 'buttonStyle')] || ButtonStyle.Primary, emojiFor(client, cat.emoji)))));
        }
      } else {
        const options = visible.map(([idx, cat]) => {
          const o = { label: cat.name.slice(0, 100), value: `cat_${idx}` };
          if (cat.description) o.description = cat.description.slice(0, 50);
          const e = emojiFor(client, cat.emoji);
          if (e) o.emoji = e;
          return o;
        });
        c.addActionRowComponents(rowOf(new StringSelectMenuBuilder().setCustomId(`tk_pubsel:${pid}`).setPlaceholder(panel.placeholder || 'Select a category to open ticket').addOptions(options)));
      }
    }
    return c;
  }

  async function refreshSentPanels(guild, pid) {
    const gd = guildData(guild.id);
    const panel = gd.panels[pid];
    if (!panel) return 0;
    let updated = 0;
    const dead = new Set();
    for (const [chId, msgId] of [...(panel.sent || [])]) {
      const ch = guild.channels.cache.get(String(chId)) || (await guild.channels.fetch(String(chId)).catch(() => null));
      if (!ch) { dead.add(msgId); continue; }
      try {
        const m = await ch.messages.fetch(String(msgId));
        await m.edit({ components: [buildPublicPanel(panel, pid)] });
        updated++;
      } catch (e) { if (e.code === 10008) dead.add(msgId); }
    }
    if (dead.size) { panel.sent = (panel.sent || []).filter((x) => !dead.has(x[1])); saveData(); }
    return updated;
  }
  const syncLater = (guild, pid) => { refreshSentPanels(guild, pid).catch(() => {}); };

  // ---- admin views
  function panelListView(gd) {
    const panels = gd.panels;
    const c = box();
    c.addTextDisplayComponents(txt(`➤  **Ticket Panels** (${Object.keys(panels).length} panels)`));
    c.addSeparatorComponents(sep());
    if (!Object.keys(panels).length) {
      c.addTextDisplayComponents(txt('No panels yet. Create one to get started!'));
    } else {
      c.addTextDisplayComponents(txt(Object.values(panels).map((p) => {
        const n = (p.categories || []).length;
        return `\`${p.enabled ? '✓' : '✗'}\` **${p.name}** — ${n} categor${n === 1 ? 'y' : 'ies'} | \`${p.ui_mode || 'dropdown'}\``;
      }).join('\n')));
    }
    c.addSeparatorComponents(sep());
    c.addActionRowComponents(rowOf(btn('tk_p:new', '+ New Panel', ButtonStyle.Success)));
    if (Object.keys(panels).length) {
      c.addActionRowComponents(rowOf(new StringSelectMenuBuilder().setCustomId('tk_psel').setPlaceholder('Open a panel to configure...').addOptions(
        Object.entries(panels).slice(0, 25).map(([pid, p]) => ({
          label: p.name.slice(0, 25),
          description: `${(p.categories || []).length} categories | ${p.ui_mode || 'dropdown'}`,
          value: pid,
        })))));
    }
    return c;
  }

  function mainPanelView(guild, gd, pid) {
    const panel = getOrCreatePanel(gd, pid);
    const cats = panel.categories || [];
    const openCount = Object.values(gd.tickets).filter((t) => !t.closed).length;
    const staff = (gd.staffRoles || []).map((r) => `<@&${r}>`).join(', ') || 'None';
    const c = box();
    c.addTextDisplayComponents(txt(`➤  **Ticket Panel — ${panel.name}**`));
    c.addSeparatorComponents(sep());
    c.addTextDisplayComponents(txt([
      `➤  **Status:** ${panel.enabled ? '`✓ Active`' : '`✗ Disabled`'}`,
      `➤  **Title:** ${panel.title}`,
      `➤  **UI Mode:** ${panel.ui_mode === 'buttons' ? '`Buttons`' : '`Dropdown`'}`,
      `➤  **Categories:** ${cats.length}/25`,
      `➤  **Open Tickets:** ${openCount}`,
      `➤  **Max/User:** ${panel.maxTickets}`,
      `➤  **Logs:** ${panel.logChannel ? `<#${panel.logChannel}>` : '`Not Set`'}`,
      `➤  **Staff Roles:** ${staff}`,
      `➤  **Panels in guild:** ${Object.keys(gd.panels).length}`,
    ].join('\n')));
    c.addSeparatorComponents(sep());
    const S = ButtonStyle;
    c.addActionRowComponents(rowOf(btn(`tk_p:title:${pid}`, 'Title'), btn(`tk_p:desc:${pid}`, 'Description'), btn(`tk_p:placeholder:${pid}`, 'Placeholder')));
    c.addActionRowComponents(rowOf(btn(`tk_p:thumb:${pid}`, 'Thumbnail'), btn(`tk_p:image:${pid}`, 'Image'), btn(`tk_p:msg:${pid}`, 'Ticket Message')));
    c.addActionRowComponents(rowOf(btn(`tk_p:max:${pid}`, 'Max Tickets'), btn(`tk_p:logs:${pid}`, 'Log Channel', S.Primary), btn(`tk_p:staff:${pid}`, 'Staff Roles', S.Primary)));
    c.addActionRowComponents(rowOf(
      btn(`tk_p:toggleui:${pid}`, panel.ui_mode === 'buttons' ? 'UI: Dropdown' : 'UI: Buttons'),
      btn(`tk_p:cats:${pid}`, 'Categories', S.Primary),
      btn(`tk_p:toggle:${pid}`, panel.enabled ? 'Disable' : 'Enable', panel.enabled ? S.Danger : S.Success)
    ));
    c.addActionRowComponents(rowOf(btn('tk_p:list', '⟵ All Panels'), btn(`tk_p:send:${pid}`, 'Send Panel', S.Success), btn(`tk_p:delete:${pid}`, 'Delete Panel', S.Danger)));
    return c;
  }

  function categoryListView(gd, pid) {
    const panel = getOrCreatePanel(gd, pid);
    const cats = panel.categories || [];
    const c = box();
    c.addTextDisplayComponents(txt(`➤  **Categories** (${cats.length}/25) — ${panel.name}`));
    c.addSeparatorComponents(sep());
    if (!cats.length) {
      c.addTextDisplayComponents(txt('No categories yet. Add one!'));
    } else {
      c.addTextDisplayComponents(txt(cats.map((cat, i) => {
        const flags = [];
        if (!catGet(cat, 'enabled')) flags.push('disabled');
        if (catGet(cat, 'staffRoles').length) flags.push(`${catGet(cat, 'staffRoles').length} staff role(s)`);
        if (catGet(cat, 'requiredRoles').length) flags.push('role-locked');
        if (catGet(cat, 'welcomeMessage')) flags.push('custom welcome');
        return `**${i + 1}.** ${cat.emoji} **${cat.name}**${flags.length ? `  \`${flags.join(' • ')}\`` : ''}\n➤ ${cat.description}`;
      }).join('\n\n')));
    }
    c.addSeparatorComponents(sep());
    c.addActionRowComponents(rowOf(btn(`tk_cadd:${pid}`, 'Add Category', ButtonStyle.Success), btn(`tk_p:main:${pid}`, '⟵ Back')));
    if (cats.length) {
      c.addActionRowComponents(rowOf(new StringSelectMenuBuilder().setCustomId(`tk_cedit:${pid}`).setPlaceholder('Select a category to edit (welcome msg, roles, channels...)').addOptions(
        cats.slice(0, 25).map((cat, i) => {
          const o = { label: cat.name.slice(0, 100), value: `edit_${i}` };
          if (cat.description) o.description = cat.description.slice(0, 50);
          const e = emojiFor(client, cat.emoji);
          if (e) o.emoji = e;
          return o;
        }))));
    }
    return c;
  }

  const shortTxt = (t, n = 70) => (!t ? '' : t.replace(/\n/g, ' ').slice(0, n) + (t.length > n ? '…' : ''));
  const rolesTxt = (ids) => (ids.length ? ids.map((r) => `<@&${r}>`).join(' ') : '`None`');

  function categoryEditorView(guild, gd, pid, idx, page = 'main') {
    const panel = gd.panels[pid];
    const cat = panel && panel.categories[idx];
    const c = box();
    if (!cat) {
      c.addTextDisplayComponents(txt('**This category no longer exists.**'));
      c.addActionRowComponents(rowOf(btn(`tk_cadd_back:${pid}`, '⟵ Back')));
      return c;
    }
    const S = ButtonStyle;
    const id = (a, extra = '') => `tk_c:${a}:${pid}:${idx}${extra}`;
    const subHeader = (title, blurb) => {
      c.addTextDisplayComponents(txt(`## ${cat.emoji || '🎫'}  ${title} — ${cat.name}`));
      c.addSeparatorComponents(sep());
      c.addTextDisplayComponents(txt(blurb));
      c.addSeparatorComponents(sep(false));
    };
    const rolePage = (key, title, blurb) => {
      const cur = catGet(cat, key).map(String);
      subHeader(title, `${blurb}\n\n**Current:** ${rolesTxt(cur)}`);
      const sel = new RoleSelectMenuBuilder().setCustomId(`tk_cr:${key}:${pid}:${idx}`).setPlaceholder('Pick roles (deselect all to clear)...').setMinValues(0).setMaxValues(10);
      const valid = cur.filter((r) => guild.roles.cache.has(r));
      if (valid.length) sel.setDefaultRoles(valid);
      c.addActionRowComponents(rowOf(sel));
      c.addActionRowComponents(rowOf(btn(id('goto', ':main'), '⟵ Back')));
    };
    const channelPage = (key, title, blurb, types) => {
      const cur = catGet(cat, key);
      subHeader(title, `${blurb}\n\n**Current:** ${cur ? `<#${cur}>` : '`Default`'}`);
      const sel = new ChannelSelectMenuBuilder().setCustomId(`tk_cch:${key}:${pid}:${idx}`).setPlaceholder('Choose a channel...').setChannelTypes(types).setMinValues(0).setMaxValues(1);
      if (cur && guild.channels.cache.has(String(cur))) sel.setDefaultChannels(String(cur));
      c.addActionRowComponents(rowOf(sel));
      c.addActionRowComponents(rowOf(btn(id('goto', ':main'), '⟵ Back'), btn(`tk_cch_reset:${key}:${pid}:${idx}`, 'Reset to Default', S.Danger)));
    };

    if (page === 'staff') {
      rolePage('staffRoles', 'Staff Roles', 'These roles can see and manage tickets opened from **this category only**.\nPanel-wide staff roles are added on top unless you turn **Panel Staff** off.');
    } else if (page === 'required') {
      rolePage('requiredRoles', 'Required Roles', 'Members need **at least one** of these roles to open a ticket here.\nLeave empty to let everyone open it.');
    } else if (page === 'opencat') {
      channelPage('openCategoryId', 'Open Tickets In', 'New tickets from this category are created inside this **Discord category**.\nIf it\'s full or missing, the default ticket category is used.', [ChannelType.GuildCategory]);
    } else if (page === 'log') {
      channelPage('logChannel', 'Log Channel', "Ticket-created logs for this category go to this channel instead of the panel's log channel.", [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
    } else if (page === 'delete') {
      subHeader('Delete Category', `Delete **${cat.name}** from this panel?\nOpen tickets stay open, but the category's custom settings are gone.`);
      c.addActionRowComponents(rowOf(btn(id('delete_yes'), 'Yes, delete', S.Danger), btn(id('goto', ':main'), 'Cancel')));
    } else {
      const enabled = catGet(cat, 'enabled');
      const openId = catGet(cat, 'openCategoryId');
      const logId = catGet(cat, 'logChannel');
      const cmax = catGet(cat, 'maxTickets');
      const style = catGet(cat, 'buttonStyle');
      c.addTextDisplayComponents(txt(`## ${cat.emoji || '🎫'}  Edit Category — ${cat.name}`));
      c.addSeparatorComponents(sep());
      c.addTextDisplayComponents(txt([
        `➤  **Panel:** ${panel.name || pid}`,
        `➤  **Status:** ${enabled ? '`✓ Active`' : '`✗ Disabled (hidden)`'}`,
        `➤  **Description:** ${cat.description}`,
        `➤  **Button Style:** \`${style[0].toUpperCase()}${style.slice(1)}\` *(buttons UI mode)*`,
      ].join('\n')));
      c.addSeparatorComponents(sep());
      c.addTextDisplayComponents(txt([
        `➤  **Welcome Title:** ${catGet(cat, 'welcomeTitle') ? `\`${catGet(cat, 'welcomeTitle')}\`` : '`Default`'}`,
        `➤  **Welcome Message:** ${catGet(cat, 'welcomeMessage') ? `\`${shortTxt(catGet(cat, 'welcomeMessage'))}\`` : '`Panel default`'}`,
        `➤  **Channel Name:** \`${catGet(cat, 'namePattern') || DEFAULT_NAME_PATTERN}\``,
        `➤  **Max / User:** ${cmax ? `\`${cmax}\`` : '`Panel limit`'}`,
      ].join('\n')));
      c.addSeparatorComponents(sep());
      c.addTextDisplayComponents(txt([
        `➤  **Staff Roles:** ${rolesTxt(catGet(cat, 'staffRoles'))}  *(+ panel staff: ${catGet(cat, 'inheritStaff') ? 'on' : 'off'})*`,
        `➤  **Ping Staff:** \`${catGet(cat, 'pingStaff') ? 'On' : 'Off'}\``,
        `➤  **Required Roles:** ${rolesTxt(catGet(cat, 'requiredRoles'))}`,
        `➤  **Open In:** ${openId ? `<#${openId}>` : `\`Default (${OPEN_CATEGORY_NAME})\``}`,
        `➤  **Log Channel:** ${logId ? `<#${logId}>` : '`Panel default`'}`,
      ].join('\n')));
      c.addSeparatorComponents(sep());
      c.addActionRowComponents(rowOf(btn(id('name'), 'Name'), btn(id('desc'), 'Description'), btn(id('emoji'), 'Emoji')));
      c.addActionRowComponents(rowOf(btn(id('wmsg'), 'Welcome Message', S.Primary), btn(id('wtitle'), 'Welcome Title'), btn(id('npat'), 'Channel Name')));
      c.addActionRowComponents(rowOf(
        btn(id('goto', ':staff'), 'Staff Roles', S.Primary), btn(id('goto', ':required'), 'Required Roles', S.Primary),
        btn(id('goto', ':opencat'), 'Open In', S.Primary), btn(id('goto', ':log'), 'Log Channel', S.Primary)));
      c.addActionRowComponents(rowOf(
        btn(id('max'), 'Max / User'),
        btn(id('style'), `Style: ${style[0].toUpperCase()}${style.slice(1)}`),
        btn(id('ping'), `Ping: ${catGet(cat, 'pingStaff') ? 'On' : 'Off'}`),
        btn(id('inherit'), `Panel Staff: ${catGet(cat, 'inheritStaff') ? 'On' : 'Off'}`),
        btn(id('toggle'), enabled ? 'Disable' : 'Enable', enabled ? S.Danger : S.Success)));
      c.addActionRowComponents(rowOf(
        btn(`tk_cadd_back:${pid}`, '⟵ Back'), btn(id('preview'), 'Preview Welcome', S.Success),
        btn(id('sync'), 'Update Live Panels'), btn(id('goto', ':delete'), 'Delete', S.Danger)));
    }
    return c;
  }

  // ---- welcome / closed screens
  async function welcomeView(guild, ticket, reopen, controls) {
    const gd = guildData(guild.id);
    const panelCfg = gd.panels[ticket.panelId || ''] || {};
    const catCfg = ticketCategory(gd, ticket);
    const catName = ticket.category || 'Support';
    const num = ticket.ticketNumber || 0;
    const mention = `<@${ticket.creatorId}>`;
    const tpl = catGet(catCfg, 'welcomeMessage') || panelCfg.ticketMessage || 'Welcome {user}! Please describe your issue and staff will assist you shortly.';
    const welcomeText = renderTemplate(tpl, { user: mention, category: catName, number: num, guild: guild.name });
    const title = reopen ? 'Ticket Reopened' : catGet(catCfg, 'welcomeTitle') || 'Welcome to Your Ticket';
    const c = box();
    c.addTextDisplayComponents(txt(`**${title}**`));
    c.addSeparatorComponents(sep());
    c.addTextDisplayComponents(txt([
      `**Ticket ID:** \`#${pad4(num)}\``,
      `**Category:** ${catCfg ? catCfg.emoji : '🎫'} \`${catName}\``,
      `**Opened By:** ${mention}`,
      `**Opened At:** <t:${Math.floor(new Date(ticket.createdAt || Date.now()).getTime() / 1000)}:F>`,
    ].join('\n')));
    c.addSeparatorComponents(sep());
    c.addTextDisplayComponents(txt(`> ${welcomeText}`));
    if (controls) {
      c.addSeparatorComponents(sep());
      c.addActionRowComponents(rowOf(
        btn('tk_lock', 'Lock', ButtonStyle.Secondary, '🔒'),
        btn('tk_unlock', 'Unlock', ButtonStyle.Secondary, '🔓'),
        btn('tk_claim', 'Claim', ButtonStyle.Primary, '🙋'),
        btn('tk_close', 'Close', ButtonStyle.Danger, '⛔')));
    }
    return c;
  }
  async function sendWelcome(channel, ticket, reopen = false) {
    return channel.send({ components: [await welcomeView(channel.guild, ticket, reopen, true)], flags: V2, allowedMentions: NOPING });
  }

  // ---- lifecycle
  async function creatorName(guild, ticket) {
    const m = await guild.members.fetch(ticket.creatorId).catch(() => null);
    if (m) return { member: m, name: cleanUsername(m.user.username) };
    const u = await client.users.fetch(ticket.creatorId).catch(() => null);
    return { member: null, name: u ? cleanUsername(u.username) : 'user' };
  }

  function closedView(ticket, controls) {
    const c = box();
    c.addTextDisplayComponents(txt('## Ticket Closed'));
    c.addSeparatorComponents(sep());
    c.addTextDisplayComponents(txt([
      `> **Creator   :** <@${ticket.creatorId}>`,
      `> **Closed By :** <@${ticket.closedBy}>`,
      `> **Time      :** <t:${Math.floor(new Date(ticket.closedAt || Date.now()).getTime() / 1000)}:F>`,
    ].join('\n')));
    if (controls) {
      c.addSeparatorComponents(sep());
      c.addActionRowComponents(rowOf(
        btn('tk_reopen', 'Reopen', ButtonStyle.Success, '🔄'),
        btn('tk_transcript', 'Transcript', ButtonStyle.Primary, '📝'),
        btn('tk_delete', 'Delete', ButtonStyle.Danger, '🗑️')));
    }
    return c;
  }

  async function doCloseTicket(channel, closer, originalMsg) {
    const guild = channel.guild;
    const gd = guildData(guild.id);
    const ticket = gd.tickets[channel.id];
    if (!ticket) return [false, 'Ticket not found!'];
    if (ticket.closed) return [false, 'Ticket is already closed!'];
    ticket.closed = true;
    ticket.closedBy = closer.id;
    ticket.closedAt = new Date().toISOString();
    saveData();

    const { member, name } = await creatorName(guild, ticket);
    if (member) await channel.permissionOverwrites.edit(member, { ViewChannel: false, SendMessages: false }).catch(() => {});
    const closedCat = await getOrCreateCategory(guild, gd, 'closedCategoryId', CLOSED_CATEGORY_NAME, gd.staffRoles);
    try {
      const edit = { name: `closed-${name}`, reason: `Ticket closed by ${closer.user?.tag || closer.id}` };
      if (closedCat) { edit.parent = closedCat.id; edit.lockPermissions = false; }
      await channel.edit(edit);
    } catch (e) { log('close rename/move failed:', e.message); }

    await channel.send({ components: [closedView(ticket, true)], flags: V2, allowedMentions: NOPING });

    if (originalMsg) {
      try { await originalMsg.edit({ components: [await welcomeView(guild, ticket, false, false)] }); } catch { /* ignore */ }
    }
    return [true, 'Ticket closed!'];
  }

  async function allMessages(channel) {
    const out = [];
    let before;
    for (;;) {
      const batch = await channel.messages.fetch({ limit: 100, before });
      if (!batch.size) break;
      out.push(...batch.values());
      before = batch.last().id;
      if (batch.size < 100) break;
    }
    return out.reverse();
  }
  async function transcriptFile(channel) {
    let content = `Transcript for #${channel.name} in ${channel.guild.name}\n${'='.repeat(60)}\n\n`;
    for (const m of await allMessages(channel)) {
      const ts = m.createdAt.toISOString().replace('T', ' ').slice(0, 19);
      content += `[${ts}] ${m.member?.displayName || m.author.displayName || m.author.username}: ${m.cleanContent}\n`;
      for (const a of m.attachments.values()) content += `   [Attachment] ${a.url}\n`;
    }
    return new AttachmentBuilder(Buffer.from(content, 'utf8'), { name: `transcript-${channel.name}.txt` });
  }
  function forgetTicket(guildId, channelId) {
    const gd = guildData(guildId);
    if (gd.tickets[channelId]) { delete gd.tickets[channelId]; saveData(); }
  }
  async function doDeleteTicket(channel, deleter) {
    try {
      const file = await transcriptFile(channel);
      await deleter.user.send(transcriptMessage(channel, file)).catch(() => {});
    } catch { /* ignore */ }
    forgetTicket(channel.guild.id, channel.id);
    try { await channel.delete(`Ticket deleted by ${deleter.user?.tag || deleter.id}`); } catch { return false; }
    return true;
  }

  async function reopenCore(guild, channel, ticket, whoTag) {
    const gd = guildData(guild.id);
    ticket.closed = false;
    ticket.closedBy = null;
    ticket.closedAt = null;
    saveData();
    const { member, name } = await creatorName(guild, ticket);
    if (member) await channel.permissionOverwrites.edit(member, { ViewChannel: true, SendMessages: true }).catch(() => {});
    const openCat = await getOrCreateCategory(guild, gd, 'openCategoryId', OPEN_CATEGORY_NAME, gd.staffRoles);
    try {
      const edit = { name: `ticket-${pad4(ticket.ticketNumber || 0)}-${name}`, reason: `Ticket reopened by ${whoTag}` };
      if (openCat) { edit.parent = openCat.id; edit.lockPermissions = false; }
      await channel.edit(edit);
    } catch (e) { log('reopen rename/move failed:', e.message); }
    await sendWelcome(channel, ticket, true);
  }

  // ---- opening a ticket
  async function openTicket(i, pid, catIdx) {
    await i.deferReply({ flags: EPH }).catch(() => {});
    const guild = i.guild;
    const user = i.user;
    let gd = guildData(guild.id);
    const panel = gd.panels[pid] || {};
    if (panel.enabled === false) return say(i, 'This ticket panel is currently disabled.');

    const openCount = Object.values(gd.tickets).filter((t) => !t.closed && t.creatorId === user.id).length;
    const maxTickets = panel.maxTickets ?? 3;
    if (openCount >= maxTickets) return say(i, `You already have **${maxTickets}** open ticket${maxTickets !== 1 ? 's' : ''}!`);

    if (gd.panels[pid] && ensureCatIds(gd.panels[pid])) saveData();
    const cats = panel.categories || [];
    const cat = catIdx !== null && catIdx < cats.length ? cats[catIdx] : null;
    const catName = cat ? cat.name : 'Support';

    if (cat) {
      if (!catGet(cat, 'enabled')) return say(i, 'This ticket category is currently disabled.');
      const required = catGet(cat, 'requiredRoles').map(String);
      if (required.length && !i.member.permissions.has(P.Administrator) && !i.member.roles.cache.some((r) => required.includes(r.id))) {
        return say(i, `You need one of these roles to open **${catName}** tickets: ${required.map((r) => `<@&${r}>`).join(', ')}`);
      }
      const catMax = Number(catGet(cat, 'maxTickets') || 0);
      if (catMax) {
        const inCat = Object.values(gd.tickets).filter((t) =>
          !t.closed && t.creatorId === user.id && t.panelId === pid && (t.categoryId ? t.categoryId === cat.id : t.category === catName)).length;
        if (inCat >= catMax) return say(i, `You already have **${catMax}** open **${catName}** ticket${catMax !== 1 ? 's' : ''}!`);
      }
    }

    const staffRoles = staffIdsFor(gd, cat);
    let customOpen = null;
    const cid = cat && catGet(cat, 'openCategoryId');
    if (cid && /^\d+$/.test(String(cid))) {
      const ch = guild.channels.cache.get(String(cid));
      if (ch && ch.type === ChannelType.GuildCategory) customOpen = ch;
    }
    const openCat = customOpen || (await getOrCreateCategory(guild, gd, 'openCategoryId', OPEN_CATEGORY_NAME, staffRoles));

    const basic = [P.ViewChannel, P.SendMessages, P.AttachFiles, P.EmbedLinks, P.ReadMessageHistory];
    const overwrites = [
      { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
      { id: user.id, allow: basic },
      { id: guild.members.me.id, allow: [...basic, P.ManageChannels, P.ManageMessages] },
    ];
    const staffPings = [];
    for (const rid of staffRoles) {
      const role = guild.roles.cache.get(String(rid));
      if (role) {
        overwrites.push({ id: role.id, allow: basic });
        if (catGet(cat, 'pingStaff')) staffPings.push(`<@&${role.id}>`);
      }
    }

    gd.totalTickets = (gd.totalTickets || 0) + 1;
    const num = gd.totalTickets;
    saveData();

    let ch;
    try {
      const opts = {
        name: renderChannelName(catGet(cat, 'namePattern'), num, user.username, catName),
        type: ChannelType.GuildText,
        permissionOverwrites: overwrites,
        topic: `Ticket by ${user.tag} | Category: ${catName}`,
      };
      if (openCat) opts.parent = openCat.id;
      try {
        ch = await guild.channels.create(opts);
      } catch (e) {
        if (!customOpen) throw e;
        const fallback = await getOrCreateCategory(guild, gd, 'openCategoryId', OPEN_CATEGORY_NAME, staffRoles);
        if (fallback) opts.parent = fallback.id; else delete opts.parent;
        ch = await guild.channels.create(opts);
      }
    } catch (e) {
      if (e.code === 50013) return say(i, '**No permission!** I need `Manage Channels`.');
      log('channel create failed:', e.message);
      return say(i, `**Couldn't create channel!**\n\`${e.message}\``);
    }

    gd.tickets[ch.id] = {
      creatorId: user.id,
      category: catName,
      panelId: pid,
      categoryId: cat ? cat.id : null,
      createdAt: new Date().toISOString(),
      closed: false,
      locked: false,
      claimedBy: null,
      ticketNumber: num,
    };
    saveData();

    let pings = `<@${user.id}>`;
    if (staffPings.length) pings += ` • ${staffPings.join(' ')}`;
    await ch.send({ components: [txt(pings)], flags: V2, allowedMentions: { parse: ['users', 'roles'] } }).catch(() => {});
    try {
      await sendWelcome(ch, gd.tickets[ch.id]);
    } catch (e) {
      log('welcome failed:', e.message);
      await ch.send({ components: [box().addTextDisplayComponents(txt(`## Ticket \`#${pad4(num)}\` — ${catName}\n\n${(panel.ticketMessage || 'Welcome {user}!').split('{user}').join(`<@${user.id}>`)}`))], flags: V2, allowedMentions: NOPING }).catch(() => {});
    }

    const logId = catGet(cat, 'logChannel') || panel.logChannel;
    const logCh = logId && guild.channels.cache.get(String(logId));
    if (logCh) {
      try {
        const lc = box();
        lc.addTextDisplayComponents(txt('## Ticket Created'));
        lc.addSeparatorComponents(sep());
        lc.addTextDisplayComponents(txt([
          `> **Creator    :** <@${user.id}>`,
          `> **Channel    :** <#${ch.id}>`,
          `> **Category   :** \`${catName}\``,
          `> **Panel      :** \`${panel.name || pid}\``,
          `> **Number     :** \`#${pad4(num)}\``,
          `> **Time       :** <t:${Math.floor(Date.now() / 1000)}:F>`,
        ].join('\n')));
        await logCh.send({ components: [lc], flags: V2, allowedMentions: NOPING });
      } catch { /* ignore */ }
    }
    return say(i, `**Your ticket has been created:** <#${ch.id}>`);
  }

  // ---- modals
  function textModal(id, title, label, current, { style = TextInputStyle.Short, max = 100, required = true, placeholder } = {}) {
    const t = new TextInputBuilder().setCustomId('v').setLabel(label.slice(0, 45)).setStyle(style).setRequired(required).setMaxLength(max);
    if (current) t.setValue(String(current).slice(0, max));
    if (placeholder) t.setPlaceholder(placeholder.slice(0, 100));
    return new ModalBuilder().setCustomId(id).setTitle(title.slice(0, 45)).addComponents(rowOf(t));
  }
  const PARA = TextInputStyle.Paragraph;

  // ---------------------------------------------------------- interactions
  client.on('interactionCreate', async (i) => {
    const cid = i.customId;
    if (!cid || !cid.startsWith('tk_') || !i.guild) return;
    try {
      await route(i, cid, cid.split(':'));
    } catch (e) {
      console.error('[tickets]', e);
      await say(i, `Error: \`${e.message}\``).catch(() => {});
    }
  });

  async function route(i, cid, parts) {
    const base = parts[0];
    const guild = i.guild;

    // ---- public: open a ticket
    if (base === 'tk_pubsel' && i.isStringSelectMenu()) {
      const pid = parts[1];
      const idx = Number(i.values[0].replace('cat_', ''));
      try {
        const gd = guildData(guild.id);
        const panel = gd.panels[pid];
        if (panel) await i.message.edit({ components: [buildPublicPanel(panel, pid)] }); // reset the selection
      } catch { /* ignore */ }
      return openTicket(i, pid, idx);
    }
    if (base === 'tk_btn') return openTicket(i, parts[1], Number(parts[2]));
    if (base === 'tk_open') return openTicket(i, parts[1], null);

    // ---- ticket controls
    if (base === 'tk_lock' || base === 'tk_unlock') {
      if (!(await checkStaff(i))) return;
      const gd = guildData(guild.id);
      const t = gd.tickets[i.channel.id];
      const lock = base === 'tk_lock';
      if (!t) return say(i, 'Ticket not found!');
      if (lock && t.locked) return say(i, 'Already locked!');
      if (!lock && !t.locked) return say(i, 'Already unlocked!');
      const creator = await guild.members.fetch(t.creatorId).catch(() => null);
      if (creator) await i.channel.permissionOverwrites.edit(creator, { SendMessages: !lock }).catch(() => {});
      t.locked = lock;
      saveData();
      return i.reply(quick(`Ticket **${lock ? 'locked' : 'unlocked'}** by <@${i.user.id}>.`));
    }
    if (base === 'tk_claim') {
      if (!(await checkStaff(i))) return;
      const gd = guildData(guild.id);
      const t = gd.tickets[i.channel.id];
      if (!t) return say(i, 'Ticket not found!');
      if (t.claimedBy) return say(i, `Already claimed by <@${t.claimedBy}>!`);
      t.claimedBy = i.user.id;
      saveData();
      return i.reply(quick(`Claimed by <@${i.user.id}>!`));
    }
    if (base === 'tk_close') {
      if (!(await checkStaff(i))) return;
      await i.deferReply({ flags: EPH });
      const [ok, m] = await doCloseTicket(i.channel, i.member, i.message);
      return say(i, ok ? 'Ticket closed!' : m);
    }
    if (base === 'tk_reopen') {
      if (!(await checkStaff(i))) return;
      await i.deferReply({ flags: EPH });
      const t = guildData(guild.id).tickets[i.channel.id];
      if (!t) return say(i, 'Ticket not found!');
      const prev = { ...t };
      await reopenCore(guild, i.channel, t, i.user.tag);
      try { await i.message.edit({ components: [closedView(prev, false)] }); } catch { /* ignore */ }
      return say(i, 'Reopened!');
    }
    if (base === 'tk_transcript' || base === 'tk_delete') {
      if (!(await checkStaff(i))) return;
      await i.deferReply({ flags: EPH });
      const ch = i.channel;
      const file = await transcriptFile(ch);
      try {
        await i.user.send(transcriptMessage(ch, file));
        await say(i, 'Transcript sent to your DMs!');
      } catch {
        await i.followUp({ ...transcriptMessage(ch, file, "I couldn't DM you, so it is here instead."), flags: V2 | EPH });
      }
      if (base === 'tk_delete') {
        await i.followUp(quick('Channel deleting in **10s**...', EPH));
        await new Promise((r) => setTimeout(r, 10000));
        await ch.delete().catch(() => {});
        forgetTicket(guild.id, ch.id);
      }
      return;
    }

    // everything below is admin configuration
    if (!isOwnerOrManager(i.member, i.user.id)) return say(i, 'You need the **Manage Server** permission to configure tickets.');
    const gd = guildData(guild.id);
    const show = (c) => i.update({ components: [c] });

    // ---- panel list / panel main
    if (base === 'tk_psel' && i.isStringSelectMenu()) return show(mainPanelView(guild, gd, i.values[0]));
    if (base === 'tk_p') {
      const action = parts[1];
      const pid = parts[2];
      const panel = pid ? gd.panels[pid] : null;
      if (action === 'list') return show(panelListView(gd));
      if (action === 'new') return i.showModal(textModal('tk_pm:new', 'New Panel', 'Panel name (e.g. Channel 2 Panel)', '', { max: 50 }));
      if (!panel) return say(i, 'Panel not found!');
      if (action === 'main') return show(mainPanelView(guild, gd, pid));
      if (action === 'title') return i.showModal(textModal(`tk_pm:title:${pid}`, 'Edit Title', 'Panel title', panel.title, { max: 100 }));
      if (action === 'desc') return i.showModal(textModal(`tk_pm:desc:${pid}`, 'Edit Description', 'Panel description', panel.description, { style: PARA, max: 1000 }));
      if (action === 'placeholder') return i.showModal(textModal(`tk_pm:placeholder:${pid}`, 'Edit Placeholder', 'Dropdown placeholder text', panel.placeholder, { max: 150 }));
      if (action === 'thumb') return i.showModal(textModal(`tk_pm:thumb:${pid}`, 'Set Thumbnail', 'Image URL (empty = remove)', panel.thumbnail, { max: 500, required: false }));
      if (action === 'image') return i.showModal(textModal(`tk_pm:image:${pid}`, 'Set Image', 'Image URL (empty = remove)', panel.image, { max: 500, required: false }));
      if (action === 'msg') return i.showModal(textModal(`tk_pm:msg:${pid}`, 'Edit Ticket Message', 'Use {user} for a mention', panel.ticketMessage, { style: PARA, max: 1000 }));
      if (action === 'max') return i.showModal(textModal(`tk_pm:max:${pid}`, 'Max Tickets Per User', 'Number from 1 to 10', String(panel.maxTickets ?? 3), { max: 2 }));
      if (action === 'logs') {
        const c = box();
        c.addTextDisplayComponents(txt(`## Log Channel — ${panel.name}`));
        c.addSeparatorComponents(sep());
        c.addTextDisplayComponents(txt(`Ticket-created logs go here.\n\n**Current:** ${panel.logChannel ? `<#${panel.logChannel}>` : '`Not Set`'}`));
        const sel = new ChannelSelectMenuBuilder().setCustomId(`tk_plog:${pid}`).setPlaceholder('Choose a channel...').setChannelTypes([ChannelType.GuildText, ChannelType.GuildAnnouncement]).setMinValues(0).setMaxValues(1);
        if (panel.logChannel && guild.channels.cache.has(String(panel.logChannel))) sel.setDefaultChannels(String(panel.logChannel));
        c.addActionRowComponents(rowOf(sel));
        c.addActionRowComponents(rowOf(btn(`tk_p:main:${pid}`, '⟵ Back'), btn(`tk_plog_off:${pid}`, 'Disable logs', ButtonStyle.Danger)));
        return show(c);
      }
      if (action === 'staff') {
        const c = box();
        c.addTextDisplayComponents(txt(`## Staff Roles — ${panel.name}`));
        c.addSeparatorComponents(sep());
        c.addTextDisplayComponents(txt(`These roles can see and manage tickets in **all panels** of this server.\n\n**Current:** ${rolesTxt((gd.staffRoles || []).map(String))}`));
        const sel = new RoleSelectMenuBuilder().setCustomId(`tk_pstaff:${pid}`).setPlaceholder('Pick staff roles (deselect all to clear)...').setMinValues(0).setMaxValues(10);
        const valid = (gd.staffRoles || []).map(String).filter((r) => guild.roles.cache.has(r));
        if (valid.length) sel.setDefaultRoles(valid);
        c.addActionRowComponents(rowOf(sel));
        c.addActionRowComponents(rowOf(btn(`tk_p:main:${pid}`, '⟵ Back')));
        return show(c);
      }
      if (action === 'toggle' || action === 'toggleui') {
        if (action === 'toggle') panel.enabled = !panel.enabled;
        else panel.ui_mode = panel.ui_mode === 'dropdown' ? 'buttons' : 'dropdown';
        saveData();
        syncLater(guild, pid);
        return show(mainPanelView(guild, gd, pid));
      }
      if (action === 'cats') return show(categoryListView(gd, pid));
      if (action === 'delete') {
        delete gd.panels[pid];
        saveData();
        return show(panelListView(gd));
      }
      if (action === 'send') {
        if (!panel.enabled) return say(i, 'Panel is **disabled**!');
        if (!(panel.categories || []).length) return say(i, 'Add at least **1 category** first!');
        const c = box();
        c.addTextDisplayComponents(txt('## ➤  Send Panel'));
        c.addSeparatorComponents(sep());
        c.addTextDisplayComponents(txt('Select the channel where you want to send this ticket panel.'));
        c.addSeparatorComponents(sep(false));
        c.addActionRowComponents(rowOf(new ChannelSelectMenuBuilder().setCustomId(`tk_sch:${pid}`).setPlaceholder('Choose a channel...').setChannelTypes([ChannelType.GuildText, ChannelType.GuildAnnouncement])));
        c.addActionRowComponents(rowOf(btn(`tk_shere:${pid}`, 'Send Here', ButtonStyle.Success), btn('tk_scancel', 'Cancel', ButtonStyle.Danger)));
        return i.reply(msgOf(c, EPH));
      }
    }

    // ---- panel setting modals
    if (base === 'tk_pm' && i.isModalSubmit()) {
      const field = parts[1];
      const val = i.fields.getTextInputValue('v').trim();
      if (field === 'new') {
        if (!val) return say(i, 'Name can\'t be empty.');
        const pid = crypto.randomUUID();
        gd.panels[pid] = newPanelDefaults(val.slice(0, 50));
        saveData();
        return i.update({ components: [mainPanelView(guild, gd, pid)] });
      }
      const pid = parts[2];
      const panel = gd.panels[pid];
      if (!panel) return say(i, 'Panel not found!');
      if (field === 'title') { if (!val) return say(i, "Title can't be empty."); panel.title = val; }
      else if (field === 'desc') { if (!val) return say(i, "Description can't be empty."); panel.description = val; }
      else if (field === 'placeholder') { if (!val) return say(i, "Placeholder can't be empty."); panel.placeholder = val.slice(0, 150); }
      else if (field === 'thumb' || field === 'image') {
        if (val && !/^https?:\/\//i.test(val)) return say(i, 'Send a valid image URL starting with http(s)://.');
        panel[field === 'thumb' ? 'thumbnail' : 'image'] = val || null;
      } else if (field === 'msg') { if (!val) return say(i, "Message can't be empty."); panel.ticketMessage = val; }
      else if (field === 'max') {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 1 || n > 10) return say(i, 'Send a number from **1** to **10**.');
        panel.maxTickets = n;
      }
      saveData();
      syncLater(guild, pid);
      return i.update({ components: [mainPanelView(guild, gd, pid)] });
    }

    // ---- panel log channel / staff roles
    if (base === 'tk_plog' && i.isChannelSelectMenu()) {
      const panel = gd.panels[parts[1]];
      if (panel) { panel.logChannel = i.values[0] || null; saveData(); }
      return show(mainPanelView(guild, gd, parts[1]));
    }
    if (base === 'tk_plog_off') {
      const panel = gd.panels[parts[1]];
      if (panel) { panel.logChannel = null; saveData(); }
      return show(mainPanelView(guild, gd, parts[1]));
    }
    if (base === 'tk_pstaff' && i.isRoleSelectMenu()) {
      gd.staffRoles = [...i.values];
      saveData();
      return show(mainPanelView(guild, gd, parts[1]));
    }

    // ---- send panel picker
    if (base === 'tk_sch' || base === 'tk_shere' || base === 'tk_scancel') {
      if (base === 'tk_scancel') return i.update(plainOf('Cancelled.'));
      const pid = parts[1];
      const panel = gd.panels[pid];
      if (!panel) return i.update(plainOf('Panel not found!'));
      const target = base === 'tk_sch' ? guild.channels.cache.get(i.values[0]) : i.channel;
      if (!target || !target.isTextBased()) return i.update(plainOf("That channel type can't receive messages!"));
      const perms = target.permissionsFor(guild.members.me);
      if (!perms?.has(P.SendMessages) || !perms.has(P.ViewChannel)) return i.update(plainOf(`No permission to send in <#${target.id}>!`));
      try {
        const sent = await target.send({ components: [buildPublicPanel(panel, pid)], flags: V2, allowedMentions: NOPING });
        panel.sent = [...(panel.sent || []).filter((x) => x[1] !== sent.id), [target.id, sent.id]].slice(-25);
        saveData();
        return i.update(plainOf(`**Panel sent to** <#${target.id}>!`));
      } catch (e) {
        return i.update(plainOf(`Failed: \`${e.message}\``));
      }
    }

    // ---- categories
    if (base === 'tk_cadd') return i.showModal(new ModalBuilder().setCustomId(`tk_cnew:${parts[1]}`).setTitle('Add Category').addComponents(
      rowOf(new TextInputBuilder().setCustomId('name').setLabel('Name (max 25)').setStyle(TextInputStyle.Short).setMaxLength(25).setRequired(true)),
      rowOf(new TextInputBuilder().setCustomId('desc').setLabel('Description (max 50)').setStyle(TextInputStyle.Short).setMaxLength(50).setRequired(false)),
      rowOf(new TextInputBuilder().setCustomId('emoji').setLabel('Emoji').setStyle(TextInputStyle.Short).setMaxLength(64).setRequired(false).setPlaceholder('🎫'))));
    if (base === 'tk_cnew' && i.isModalSubmit()) {
      const pid = parts[1];
      const panel = gd.panels[pid];
      if (!panel) return say(i, 'Panel not found!');
      if ((panel.categories || []).length >= 25) return say(i, 'Max 25 categories!');
      let emoji = i.fields.getTextInputValue('emoji').trim() || '🎫';
      if (emoji.startsWith('<') && !/^<a?:\w{2,32}:\d{15,22}>$/.test(emoji)) emoji = '🎫';
      panel.categories.push({
        name: i.fields.getTextInputValue('name').trim().slice(0, 25) || 'Support',
        description: i.fields.getTextInputValue('desc').trim().slice(0, 50) || 'Open a support ticket',
        emoji,
        id: crypto.randomBytes(4).toString('hex'),
      });
      saveData();
      syncLater(guild, pid);
      return i.update({ components: [categoryListView(gd, pid)] });
    }
    if (base === 'tk_cedit' && i.isStringSelectMenu()) {
      return show(categoryEditorView(guild, gd, parts[1], Number(i.values[0].replace('edit_', ''))));
    }
    if (base === 'tk_cadd_back') return show(categoryListView(gd, parts[1]));

    // ---- category editor
    if (base === 'tk_c' || base === 'tk_cm' || base === 'tk_cr' || base === 'tk_cch' || base === 'tk_cch_reset') {
      // tk_c:action:pid:idx[:page] | tk_cm:field:pid:idx | tk_cr:key:pid:idx | tk_cch:key:pid:idx | tk_cch_reset:key:pid:idx
      const sub = parts[1];
      const pid = parts[2];
      const idx = Number(parts[3]);
      const panel = gd.panels[pid];
      const cat = panel && panel.categories[idx];
      if (!cat) return show(categoryListView(gd, pid));
      const redraw = (page = 'main') => show(categoryEditorView(guild, gd, pid, idx, page));
      const save = (fields, sync = false) => { Object.assign(cat, fields); saveData(); if (sync) syncLater(guild, pid); };

      if (base === 'tk_cr' && i.isRoleSelectMenu()) { save({ [sub]: [...i.values] }); return redraw(sub === 'staffRoles' ? 'staff' : 'required'); }
      if (base === 'tk_cch' && i.isChannelSelectMenu()) { save({ [sub]: i.values[0] || null }); return redraw(); }
      if (base === 'tk_cch_reset') { save({ [sub]: null }); return redraw(); }

      if (base === 'tk_cm' && i.isModalSubmit()) {
        const val = i.fields.getTextInputValue('v').trim();
        if (sub === 'name') {
          if (!val) return say(i, "Name can't be empty.");
          const old = cat.name;
          cat.name = val.slice(0, 25);
          for (const t of Object.values(gd.tickets)) {
            if (t.panelId === pid && (t.categoryId === cat.id || t.category === old)) { t.category = cat.name; t.categoryId = cat.id; }
          }
          saveData(); syncLater(guild, pid);
        } else if (sub === 'desc') { if (val) save({ description: val.slice(0, 50) }, true); }
        else if (sub === 'emoji') {
          const e = val || '🎫';
          if (e.startsWith('<') && !/^<a?:\w{2,32}:\d{15,22}>$/.test(e)) return say(i, "That custom emoji isn't valid. Use e.g. `🎫` or `<:name:123456789012345678>`.");
          save({ emoji: e }, true);
        } else if (sub === 'wmsg') save({ welcomeMessage: val || null });
        else if (sub === 'wtitle') save({ welcomeTitle: val || null });
        else if (sub === 'npat') save({ namePattern: val || null });
        else if (sub === 'max') {
          const n = val === '' ? 0 : Number(val);
          if (!Number.isInteger(n) || n < 0 || n > 10) return say(i, 'Send a number from **0** to **10** (0 = panel limit).');
          save({ maxTickets: n });
        }
        return redraw();
      }

      if (base === 'tk_c') {
        if (sub === 'goto') return redraw(parts[4] || 'main');
        if (sub === 'name') return i.showModal(textModal(`tk_cm:name:${pid}:${idx}`, 'Category Name', 'Name (max 25)', cat.name, { max: 25 }));
        if (sub === 'desc') return i.showModal(textModal(`tk_cm:desc:${pid}:${idx}`, 'Description', 'Short description (max 50)', cat.description, { max: 50 }));
        if (sub === 'emoji') return i.showModal(textModal(`tk_cm:emoji:${pid}:${idx}`, 'Category Emoji', 'Emoji', cat.emoji || '🎫', { max: 64, required: false }));
        if (sub === 'wmsg') return i.showModal(textModal(`tk_cm:wmsg:${pid}:${idx}`, 'Welcome Message', 'Message (empty = panel default)', catGet(cat, 'welcomeMessage'), { style: PARA, max: 1000, required: false, placeholder: 'Hi {user}! Tell us about your {category} issue. Ticket {ticket} in {server}.' }));
        if (sub === 'wtitle') return i.showModal(textModal(`tk_cm:wtitle:${pid}:${idx}`, 'Welcome Title', 'Title (empty = default)', catGet(cat, 'welcomeTitle'), { max: 80, required: false }));
        if (sub === 'npat') return i.showModal(textModal(`tk_cm:npat:${pid}:${idx}`, 'Channel Name', 'Pattern (empty = default)', catGet(cat, 'namePattern'), { max: 60, required: false, placeholder: '{category}-{number}-{user}' }));
        if (sub === 'max') return i.showModal(textModal(`tk_cm:max:${pid}:${idx}`, 'Max Tickets / User', '0 = use the panel limit', String(catGet(cat, 'maxTickets')), { max: 2, required: false }));
        if (sub === 'toggle') { save({ enabled: !catGet(cat, 'enabled') }, true); return redraw(); }
        if (sub === 'ping') { save({ pingStaff: !catGet(cat, 'pingStaff') }); return redraw(); }
        if (sub === 'inherit') { save({ inheritStaff: !catGet(cat, 'inheritStaff') }); return redraw(); }
        if (sub === 'style') {
          const order = Object.keys(BUTTON_STYLES);
          const cur = catGet(cat, 'buttonStyle');
          save({ buttonStyle: order[(order.indexOf(cur) + 1) % order.length] }, true);
          return redraw();
        }
        if (sub === 'preview') {
          const tpl = catGet(cat, 'welcomeMessage') || panel.ticketMessage || 'Welcome {user}!';
          const text = renderTemplate(tpl, { user: `<@${i.user.id}>`, category: cat.name, number: 1, guild: guild.name });
          return i.reply(quick(`**Preview — ${catGet(cat, 'welcomeTitle') || 'Welcome to Your Ticket'}**\n\n> ${text}`, EPH));
        }
        if (sub === 'sync') {
          await i.deferReply({ flags: EPH });
          const n = await refreshSentPanels(guild, pid);
          return say(i, n ? `Updated **${n}** live panel message${n !== 1 ? 's' : ''}.` : 'No live panel messages to update. Panels sent from now on are tracked automatically.');
        }
        if (sub === 'delete_yes') {
          panel.categories.splice(idx, 1);
          saveData(); syncLater(guild, pid);
          return show(categoryListView(gd, pid));
        }
      }
    }
  }

  // ------------------------------------------------------------- commands
  client.on('messageCreate', async (msg) => {
    if (msg.author.bot || !msg.guild) return;
    const prefix = getPrefix();
    if (!msg.content.startsWith(prefix)) return;
    const args = msg.content.slice(prefix.length).trim().split(/\s+/);
    const cmd = (args.shift() || '').toLowerCase();
    const send = (text, allowed = NOPING) => msg.channel.send({ ...quick(text), allowedMentions: allowed }).catch(() => {});
    const gd = () => guildData(msg.guild.id);
    const ticketHere = () => gd().tickets[msg.channel.id];
    const manager = () => isOwnerOrManager(msg.member, msg.author.id);

    const staffOrSay = async (needTicket = true) => {
      const t = ticketHere();
      if (!t) { await send('This is not a ticket channel!'); return null; }
      if (!isTicketStaff(msg.member, gd(), t) && msg.author.id !== OWNER_ID) { await send('Only ticket staff can do that.'); return null; }
      return t;
    };

    try {
      if (cmd === 'tclose' || cmd === 'closeticket') return await closeCmd();
      if (cmd === 'tdelete' || cmd === 'deleteticket') return await deleteCmd();
      if (cmd === 'tadd' || cmd === 'ticketadd') return await addCmd();
      if (cmd === 'tremove' || cmd === 'ticketremove') return await removeCmd();
      if (cmd === 'new' && (args[0] || '').toLowerCase() !== 'user') {
        return await send(`**Open a ticket**\nUse the **Create ticket** button on the server's ticket panel. Staff can post it with \`${prefix}ticket\`.`);
      }
      if (cmd !== 'ticket') return;

      const sub = (args.shift() || '').toLowerCase();
      if (!sub || sub === 'panel') {
        if (!manager()) return await send('You need the **Manage Server** permission to do that.');
        return await msg.channel.send(msgOf(panelListView(gd())));
      }
      if (sub === 'list') {
        if (!manager()) return await send('You need the **Manage Server** permission to do that.');
        const lines = Object.entries(gd().panels).map(([k, v]) => `➤ \`${k}\` — ${v.name || 'Support Tickets'}`);
        return await send(`**Ticket panels**\n${lines.join('\n') || 'None yet.'}`);
      }
      if (sub === 'user') {
        const t = ticketHere();
        if (!t) return await send('This is not a ticket channel.');
        return await send(`**Ticket**\n➤ **Owner:** <@${t.creatorId}>\n➤ **Claimed by:** ${t.claimedBy ? `<@${t.claimedBy}>` : 'nobody'}\n➤ **Closed:** ${!!t.closed}`);
      }
      if (sub === 'claim' || sub === 'unclaim') {
        const t = await staffOrSay(); if (!t) return;
        if (sub === 'claim') {
          if (t.claimedBy && t.claimedBy !== msg.author.id) return await send(`Already claimed by <@${t.claimedBy}>.`);
          t.claimedBy = msg.author.id; saveData();
          return await send(`<@${msg.author.id}> claimed this ticket.`);
        }
        if (!t.claimedBy) return await send("This ticket isn't claimed.");
        t.claimedBy = null; saveData();
        return await send('Ticket unclaimed.');
      }
      if (sub === 'close') return await closeCmd();
      if (sub === 'delete') return await deleteCmd();
      if (sub === 'reopen') {
        const t = await staffOrSay(); if (!t) return;
        if (!t.closed) return await send('This ticket is open.');
        await reopenCore(msg.guild, msg.channel, t, msg.author.tag);
        return;
      }
      if (sub === 'transcript') {
        const t = await staffOrSay(); if (!t) return;
        const file = await transcriptFile(msg.channel);
        return await msg.channel.send(transcriptMessage(msg.channel, file));
      }
      if (sub === 'escalate') {
        const t = await staffOrSay(); if (!t) return;
        const role = msg.mentions.roles.first() || msg.guild.roles.cache.get((args[0] || '').replace(/\D/g, ''));
        if (!role) return await send(`Usage: \`${prefix}ticket escalate @role\``);
        await msg.channel.permissionOverwrites.edit(role, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
        return await msg.channel.send({ components: [txt(`<@&${role.id}> — escalated by <@${msg.author.id}>.`)], flags: V2, allowedMentions: { roles: [role.id] } });
      }
    } catch (e) {
      console.error('[tickets] command error', e);
      send(`Error: \`${e.message}\``);
    }

    async function closeCmd() {
      const t = ticketHere();
      if (!t) return send('This is not a ticket channel!');
      if (!staffAllowed(msg.member, gd(), t)) return send("You don't have a staff role!");
      if (t.closed) return send('This ticket is already closed!');
      const [ok, m] = await doCloseTicket(msg.channel, msg.member);
      if (!ok) return send(m);
      msg.delete().catch(() => {});
    }
    async function deleteCmd() {
      const t = ticketHere();
      if (!t) return send('This is not a ticket channel!');
      if (!staffAllowed(msg.member, gd(), t)) return send("You don't have a staff role!");
      await send('**Deleting ticket in 5 seconds...**\nTranscript will be sent to your DMs.');
      await new Promise((r) => setTimeout(r, 5000));
      await doDeleteTicket(msg.channel, msg.member);
    }
    async function addCmd() {
      const t = ticketHere();
      if (!t) return send('This is not a ticket channel!');
      if (!isTicketStaff(msg.member, gd(), t)) return send('Only ticket staff can add members!');
      const member = msg.mentions.members.first() || (await msg.guild.members.fetch((args[0] || '').replace(/\D/g, '')).catch(() => null));
      if (!member) return send(`Usage: \`${prefix}tadd @member\``);
      if (member.user.bot) return send("You can't add a bot to a ticket!");
      if (member.id === t.creatorId) return send('That member already owns this ticket!');
      const cur = msg.channel.permissionOverwrites.cache.get(member.id);
      if (cur && cur.allow.has(P.ViewChannel)) return send(`<@${member.id}> is already in this ticket!`);
      try {
        await msg.channel.permissionOverwrites.edit(member, {
          ViewChannel: true, SendMessages: !t.closed, AttachFiles: true, EmbedLinks: true, ReadMessageHistory: true,
        }, { reason: `Ticket add by ${msg.author.tag}` });
      } catch (e) {
        return send(e.code === 50013 ? '**No permission!** I need `Manage Channels`.' : `Couldn't add the member: \`${e.message}\``);
      }
      return send(`✅  <@${member.id}> was **added** to this ticket by <@${msg.author.id}>.`, { users: [member.id] });
    }
    async function removeCmd() {
      const t = ticketHere();
      if (!t) return send('This is not a ticket channel!');
      if (!isTicketStaff(msg.member, gd(), t)) return send('Only ticket staff can remove members!');
      const member = msg.mentions.members.first() || (await msg.guild.members.fetch((args[0] || '').replace(/\D/g, '')).catch(() => null));
      if (!member) return send(`Usage: \`${prefix}tremove @member\``);
      if (member.id === t.creatorId) return send("You can't remove the ticket owner!");
      if (member.id === msg.guild.members.me.id) return send("I can't remove myself from the ticket!");
      if (!msg.channel.permissionOverwrites.cache.has(member.id)) return send(`<@${member.id}> was not added to this ticket by a member override.`);
      try {
        await msg.channel.permissionOverwrites.delete(member, `Ticket remove by ${msg.author.tag}`);
      } catch (e) {
        return send(e.code === 50013 ? '**No permission!** I need `Manage Channels`.' : `Couldn't remove the member: \`${e.message}\``);
      }
      return send(`✅  <@${member.id}> was **removed** from this ticket by <@${msg.author.id}>.`, { users: [member.id] });
    }
  });
};
