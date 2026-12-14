// Extra commands: utilities (ping, botinfo, rules, invite), account tools, and owner admin tools
// (stats, lookup, ban, unban). Wired in by bot.js, which passes in the shared helpers.
const fs = require('fs');
const path = require('path');
const { ButtonBuilder, ButtonStyle, PermissionsBitField, version: djsVersion } = require('discord.js');

const DEFAULT_RULES = [
  '**1.** No crypto mining, farming or proof-of-work tools.',
  '**2.** No DDoS, booting, scanning or attack tools or bots.',
  '**3.** No illegal, pirated, adult or hateful content.',
  '**4.** Do not share, sell or trade your account or servers.',
  '**5.** Do not abuse resources. Servers that sit at their CPU limit for long periods are suspended automatically.',
  '**6.** Staff decisions on suspensions are final. Open a ticket to appeal.',
].join('\n');

module.exports = function initExtras(deps) {
  const {
    client, api, OWNER_ID, PANEL, getPrefix, S, config, saveConfig, loadStore, saveStore,
    card, v2, upd, rowOf, btn, COLORS, EPHEMERAL, denyCard, failCard, errText,
    findUser, userServers, fetchAllServers, resolveTarget, serverLimitFor, unix, audit, dmUser, known,
  } = deps;

  const isBanned = (id) => !!(config.banned || {})[id];
  const discordOf = (panelId) => Object.entries(loadStore()).find(([, l]) => l.some((a) => a.id === panelId))?.[0];
  const maskEmail = (e) => String(e || '-').replace(/^(.{2}).*(@.*)$/, '$1***$2');
  const uptime = (s) => {
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return `${d}d ${h}h ${m}m`;
  };
  const linkBtn = (label, url) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);

  // =============================================================== commands
  const commands = {
    async ping({ msg, reply }) {
      const sent = await reply(card(COLORS.blue, '🏓 Pinging...', 'Measuring...'));
      let panelMs = null;
      const t0 = Date.now();
      try { await api.get('/users', { params: { per_page: 1 } }); panelMs = Date.now() - t0; } catch { /* unreachable */ }
      const msgMs = Math.max(0, (sent.createdTimestamp || Date.now()) - (msg.createdTimestamp || Date.now()));
      await sent.edit(upd(card(COLORS.green, '🏓 Pong', [
        `**Message:** ${msgMs} ms`,
        `**Gateway:** ${Math.round(client.ws.ping)} ms`,
        `**Panel:** ${panelMs === null ? 'unreachable' : `${panelMs} ms`}`,
      ].join('\n'))));
    },

    async botinfo({ reply }) {
      const total = async (p) => { try { return (await api.get(p, { params: { per_page: 1 } })).data.meta?.pagination?.total ?? '?'; } catch { return '?'; } };
      const [servers, users] = await Promise.all([total('/servers'), total('/users')]);
      const accounts = Object.values(loadStore()).reduce((n, l) => n + l.length, 0);
      return reply(card(COLORS.blue, `🤖 ${client.user.username}`, [
        `**Uptime:** ${uptime(process.uptime())}`,
        `**Discord servers:** ${client.guilds.cache.size}`,
        `**Panel servers:** ${servers}`,
        `**Panel users:** ${users}`,
        `**Accounts made here:** ${accounts}`,
        `**Memory:** ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`,
        `**Node.js:** ${process.version} · **discord.js:** ${djsVersion}`,
        `**Prefix:** \`${getPrefix()}\``,
      ].join('\n'), [rowOf(linkBtn('Open panel', PANEL))], { thumb: client.user.displayAvatarURL({ size: 128 }), subtitle: 'Pterodactyl hosting bot' }));
    },

    async rules({ msg, args, reply, isOwner }) {
      const P = getPrefix();
      if ((args[0] || '').toLowerCase() === 'set') {
        if (!isOwner) return reply(denyCard('change the rules'));
        const text = args.slice(1).join(' ').replace(/\s*\|\s*/g, '\n').trim();
        if (!text || text.toLowerCase() === 'reset') { delete S.rulesText; saveConfig(); return reply(card(COLORS.green, '✅ Rules reset', 'The default rules are shown again.')); }
        S.rulesText = text.slice(0, 3500);
        saveConfig();
        audit('📜 Rules changed', `<@${msg.author.id}> updated the hosting rules.`, COLORS.blue);
        return reply(card(COLORS.green, '✅ Rules saved', S.rulesText));
      }
      return reply(card(COLORS.blue, '📜 Hosting rules', `${S.rulesText || DEFAULT_RULES}${isOwner ? `\n-# Owner: change with \`${P}rules set <text>\`. Use | for a new line.` : ''}`));
    },

    async invite({ reply }) {
      const F = PermissionsBitField.Flags;
      const perms = new PermissionsBitField([
        F.ViewChannel, F.SendMessages, F.EmbedLinks, F.AttachFiles, F.ReadMessageHistory,
        F.ManageChannels, F.ManageRoles, F.ManageMessages, F.ManageGuild,
      ]).bitfield;
      const url = `https://discord.com/oauth2/authorize?client_id=${client.user.id}&permissions=${perms}&scope=bot+applications.commands`;
      return reply(card(COLORS.blue, '➕ Invite the bot', 'Adds the bot with the permissions it needs for tickets and the server manager.', [rowOf(linkBtn('Invite', url))], { thumb: client.user.displayAvatarURL({ size: 128 }), subtitle: 'Add the bot to a server' }));
    },

    async account({ args, reply }) {
      const P = getPrefix();
      const del = (args[0] || '').toLowerCase() === 'delete';
      return reply(card(
        COLORS.blue,
        del ? '🗑️ Delete your account' : '👤 Your account',
        del
          ? 'Press the button to see what would be deleted. Nothing happens until you confirm.'
          : `See your panel account, reset the password or delete it. Press the button, only you will see it.\n-# No account yet? Run \`${P}newuser\`.`,
        [rowOf(del ? btn('cc_ad_ask', 'Delete my account', ButtonStyle.Danger) : btn('cc_ad_open', 'Show my account', ButtonStyle.Primary).setEmoji('👤'))]
      ));
    },

    // -------------------------------------------------------- owner tools
    async stats({ isOwner, reply }) {
      if (!isOwner) return reply(denyCard('view stats'));
      const servers = await fetchAllServers();
      const store = loadStore();
      const accounts = Object.values(store).reduce((n, l) => n + l.length, 0);
      let panelUsers = '?';
      try { panelUsers = (await api.get('/users', { params: { per_page: 1 } })).data.meta?.pagination?.total ?? '?'; } catch { /* ignore */ }
      let openTickets = 0;
      try {
        const t = JSON.parse(fs.readFileSync(path.join(__dirname, 'tickets.json'), 'utf8'));
        for (const g of Object.values(t)) openTickets += Object.values(g.tickets || {}).filter((x) => !x.closed).length;
      } catch { /* no tickets yet */ }
      const ram = servers.reduce((n, s) => n + (s.memory || 0), 0);
      const disk = servers.reduce((n, s) => n + (s.disk || 0), 0);
      const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
      return reply(card(COLORS.blue, '📊 Stats', '```\n' + [
        `Servers        ${servers.length}  (${servers.filter((s) => s.suspended).length} suspended)`,
        `RAM allocated  ${gb(ram)}`,
        `Disk allocated ${gb(disk)}`,
        `Panel users    ${panelUsers}`,
        `Bot accounts   ${accounts}  (${Object.keys(store).length} Discord users)`,
        `Banned         ${Object.keys(config.banned || {}).length}`,
        `Open tickets   ${openTickets}`,
      ].join('\n') + '\n```'));
    },

    async lookup({ args, isOwner, reply }) {
      if (!isOwner) return reply(denyCard('look up users'));
      if (!args[0]) return reply(card(COLORS.blue, 'Usage', `\`${getPrefix()}lookup <@user | email | panel id>\``));
      const t = await resolveTarget(args[0]);
      const blocks = [];
      for (const pid of t.ids) {
        const u = await findUser(String(pid));
        const servers = await userServers(pid);
        const did = discordOf(pid);
        const ban = did && (config.banned || {})[did];
        const lim = serverLimitFor(pid);
        const list = servers.length
          ? servers.slice(0, 15).map((s) => `${s.suspended ? '⏸️' : '🖥️'} **${s.name}** · \`${s.identifier}\``).join('\n')
          : '*No servers.*';
        blocks.push([
          `**${u.username}** · panel ID \`${pid}\``,
          `**Email:** ${u.email}`,
          `**Name:** ${u.first_name} ${u.last_name}`,
          u.created_at ? `**Created:** <t:${unix(new Date(u.created_at).getTime())}:D>` : null,
          `**Discord:** ${did ? `<@${did}>` : 'not linked through the bot'}`,
          `**Servers:** ${servers.length}/${lim || '∞'}`,
          ban ? `**🚫 Banned:** ${ban.reason}` : null,
          '',
          list,
        ].filter((x) => x !== null).join('\n'));
      }
      return reply(card(COLORS.blue, '🔎 Lookup', blocks.join('\n\n---\n\n').slice(0, 3800)));
    },

    async ban({ msg, args, isOwner, reply }) {
      if (!isOwner) return reply(denyCard('ban users'));
      if (!args[0]) return reply(card(COLORS.blue, 'Usage', `\`${getPrefix()}ban <@user | email | panel id> [reason]\``));
      const did = await discordIdFor(args[0]);
      if (!did) return reply(card(COLORS.red, '❌ No Discord user found', 'Use a mention, or the panel email / ID of someone who made their account through the bot. For panel-only users use the suspend command.'));
      if (did === OWNER_ID) return reply(card(COLORS.red, '❌ Not allowed', 'You cannot ban the owner.'));
      if (isBanned(did)) return reply(card(COLORS.orange, 'Already banned', `<@${did}> is already banned.`));
      const reason = args.slice(1).join(' ').slice(0, 300) || 'No reason given';
      config.banned = config.banned || {};
      const rec = { reason, at: Date.now(), by: msg.author.id, suspended: [] };
      config.banned[did] = rec;
      saveConfig(); // saved first, so the ban holds even if the panel is slow
      const failed = [];
      for (const acc of loadStore()[did] || []) {
        try {
          for (const s of await userServers(acc.id)) {
            if (s.suspended) continue;
            await api.post(`/servers/${s.id}/suspend`);
            rec.suspended.push(s.id);
            known.set(s.identifier, { id: s.id, name: s.name, suspended: true });
          }
        } catch (e) { failed.push(`panel user ${acc.id}: ${errText(e)}`); }
      }
      saveConfig();
      await dmUser(did, v2(card(COLORS.red, '🚫 You were banned', `Reason: ${reason}\nYour servers are suspended, not deleted. Open a support ticket to appeal.`)));
      audit('🚫 User banned', `<@${did}> was banned by <@${msg.author.id}>.\nReason: ${reason}\nServers suspended: ${rec.suspended.length}`, COLORS.red);
      return reply(card(COLORS.red, '🚫 Banned', `<@${did}>\nReason: ${reason}\nServers suspended: **${rec.suspended.length}**${failed.length ? `\n⚠️ ${failed.join('\n⚠️ ')}` : ''}`));
    },

    async unban({ msg, args, isOwner, reply }) {
      if (!isOwner) return reply(denyCard('unban users'));
      if (!args[0]) return reply(card(COLORS.blue, 'Usage', `\`${getPrefix()}unban <@user | email | panel id>\``));
      const did = await discordIdFor(args[0]);
      const rec = did && (config.banned || {})[did];
      if (!rec) return reply(card(COLORS.red, '❌ Not banned', 'That user is not on the ban list.'));
      delete config.banned[did];
      saveConfig();
      let back = 0;
      const failed = [];
      for (const sid of rec.suspended || []) {
        try { await api.post(`/servers/${sid}/unsuspend`); back++; for (const [k, v] of known) if (v.id === sid) known.set(k, { ...v, suspended: false }); }
        catch (e) { failed.push(`#${sid}: ${errText(e)}`); }
      }
      await dmUser(did, v2(card(COLORS.green, '✅ Your ban was lifted', 'You can use the bot again and your servers are active.')));
      audit('✅ User unbanned', `<@${did}> was unbanned by <@${msg.author.id}>. Servers restored: ${back}`, COLORS.green);
      return reply(card(COLORS.green, '✅ Unbanned', `<@${did}>\nServers unsuspended: **${back}**${failed.length ? `\n⚠️ ${failed.join('\n⚠️ ')}` : ''}`));
    },
  };

  // a Discord ID from a mention / raw ID / panel email / panel id
  async function discordIdFor(arg) {
    const m = /^<@!?(\d+)>$/.exec(arg) || (/^\d{15,}$/.test(arg) ? [null, arg] : null);
    if (m) return m[1];
    try { const u = await findUser(arg); return discordOf(u.id) || null; } catch { return null; }
  }

  // ========================================================= interactions
  async function accountInfoCard(userId, avatar) {
    const mine = loadStore()[userId] || [];
    if (!mine.length) return card(COLORS.blue, '👤 Your account', `You don't have a panel account yet. Run \`${getPrefix()}newuser\`.`);
    const blocks = [];
    for (const acc of mine) {
      let u = null;
      let n = '?';
      try { u = await findUser(String(acc.id)); } catch { /* panel unreachable */ }
      try { n = (await userServers(acc.id)).length; } catch { /* ignore */ }
      blocks.push([
        `**Username:** ${u?.username ?? acc.username}`,
        `**Email:** ${maskEmail(u?.email)}`,
        `**Panel ID:** \`${acc.id}\``,
        u?.created_at ? `**Created:** <t:${unix(new Date(u.created_at).getTime())}:D>` : null,
        `**Servers:** ${n}/${serverLimitFor(acc.id) || '∞'}`,
        isBanned(userId) ? '**Status:** 🚫 banned' : null,
      ].filter(Boolean).join('\n'));
    }
    return card(COLORS.blue, '👤 Your account', blocks.join('\n\n'), [rowOf(
      btn('cc_rp_open', 'Reset password', ButtonStyle.Secondary).setEmoji('🔑'),
      btn('cc_ad_ask', 'Delete account', ButtonStyle.Danger),
      linkBtn('Open panel', PANEL))], { thumb: avatar, subtitle: 'Only you can see this' });
  }

  async function interaction(i) {
    const cid = i.customId || '';
    if (!cid.startsWith('cc_ad_')) return false;
    const mine = loadStore()[i.user.id] || [];

    if (cid === 'cc_ad_open' && i.isButton()) {
      await i.reply(v2(card(COLORS.yellow, '⏳ Loading your account...'), EPHEMERAL));
      try { await i.editReply(upd(await accountInfoCard(i.user.id, i.user.displayAvatarURL({ size: 128 })))); } catch (e) { await i.editReply(upd(failCard(e))); }
      return true;
    }

    if (cid === 'cc_ad_ask' && i.isButton()) {
      if (!mine.length) { await i.reply(v2(card(COLORS.red, '❌ No account', "You don't have a panel account made through the bot."), EPHEMERAL)); return true; }
      if (isBanned(i.user.id) && i.user.id !== OWNER_ID) { await i.reply(v2(card(COLORS.red, '❌ Not allowed', 'You are banned. Open a ticket to appeal.'), EPHEMERAL)); return true; }
      await i.reply(v2(card(COLORS.yellow, '⏳ Checking...'), EPHEMERAL));
      try {
        let count = 0;
        for (const acc of mine) count += (await userServers(acc.id)).length;
        await i.editReply(upd(card(
          COLORS.red,
          '🗑️ Delete your account?',
          `This permanently deletes your panel account${mine.length > 1 ? 's' : ''} **${mine.map((a) => a.username).join(', ')}** and **${count} server${count === 1 ? '' : 's'}** with all their files, backups and databases.\nThis cannot be undone.`,
          [rowOf(btn('cc_ad_yes', 'Yes, delete everything', ButtonStyle.Danger), btn('cc_ad_no', 'Cancel', ButtonStyle.Secondary))]
        )));
      } catch (e) { await i.editReply(upd(failCard(e))); }
      return true;
    }

    if (cid === 'cc_ad_no' && i.isButton()) {
      await i.update(upd(card(COLORS.blue, 'Cancelled', 'Nothing was deleted.')));
      return true;
    }

    if (cid === 'cc_ad_yes' && i.isButton()) {
      await i.deferUpdate();
      if (!mine.length) { await i.editReply(upd(card(COLORS.red, '❌ No account', 'Nothing to delete.'))); return true; }
      if (isBanned(i.user.id) && i.user.id !== OWNER_ID) { await i.editReply(upd(card(COLORS.red, '❌ Not allowed', 'You are banned. Open a ticket to appeal.'))); return true; }
      try {
        let removed = 0;
        for (const acc of mine) {
          for (const s of await userServers(acc.id)) {
            await api.delete(`/servers/${s.id}`);
            known.delete(s.identifier);
            if (config.watch) delete config.watch[s.identifier];
            removed++;
          }
          await api.delete(`/users/${acc.id}`);
        }
        const store = loadStore();
        delete store[i.user.id];
        saveStore(store);
        saveConfig();
        audit('🗑️ Account deleted', `<@${i.user.id}> deleted ${mine.map((a) => a.username).join(', ')} and ${removed} server(s).`, COLORS.orange);
        await i.editReply(upd(card(COLORS.green, '✅ Account deleted', `Your account and ${removed} server(s) are gone. You can make a new account with \`${getPrefix()}newuser\`.`)));
      } catch (e) {
        console.error(e.response?.data || e);
        await i.editReply(upd(failCard(e)));
      }
      return true;
    }
    return false;
  }

  return { commands, interaction, isBanned };
};
