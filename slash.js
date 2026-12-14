// Slash command bridge.
// Each catalog entry becomes a /command. When someone uses it, the bridge builds the matching "!command text"
// and feeds it to the bot's normal message handlers (bot.js and tickets.js) through a small stand-in for a message,
// so a slash command and a prefix command always do exactly the same thing.
const { SlashCommandBuilder, MessageFlags, ContainerBuilder, TextDisplayBuilder } = require('discord.js');

module.exports = function initSlash(client, { catalog, getPrefix }) {
  const byName = new Map(catalog.map((c) => [c.name, c]));

  // ---- build the command definitions
  function build(def) {
    const b = new SlashCommandBuilder().setName(def.name).setDescription(def.desc.split(/(?<=[.!?])\s/)[0].slice(0, 100));
    for (const a of def.args) {
      const d = a.desc.slice(0, 100);
      if (a.type === 'target') {
        b.addUserOption((o) => o.setName('user').setDescription(`${d} (mention)`.slice(0, 100)).setRequired(false));
        b.addStringOption((o) => o.setName('panel').setDescription('Or a panel email / panel user ID').setRequired(false));
      } else if (a.type === 'attachment') {
        b.addAttachmentOption((o) => o.setName(a.name).setDescription(d).setRequired(!!a.required));
      } else if (a.type === 'user') {
        b.addUserOption((o) => o.setName(a.name).setDescription(d).setRequired(!!a.required));
      } else if (a.type === 'role') {
        b.addRoleOption((o) => o.setName(a.name).setDescription(d).setRequired(!!a.required));
      } else if (a.type === 'integer') {
        b.addIntegerOption((o) => o.setName(a.name).setDescription(d).setRequired(!!a.required));
      } else {
        b.addStringOption((o) => {
          o.setName(a.name).setDescription(d).setRequired(!!a.required);
          if (a.choices) o.addChoices(...a.choices.map((c) => ({ name: c, value: c })));
          return o;
        });
      }
    }
    return b;
  }

  client.once('ready', async () => {
    try {
      const defs = catalog.map((c) => build(c));
      // required options must come first; keep each command's own order otherwise
      for (const d of defs) d.options.sort((x, y) => Number(!!y.required) - Number(!!x.required));
      await client.application.commands.set(defs.map((d) => d.toJSON()));
      console.log(`Registered ${defs.length} slash commands.`);
    } catch (e) {
      console.error('Could not register slash commands:', e.message);
    }
  });

  // ---- turn the chosen options back into "word word word"
  function textFor(i, def) {
    const parts = [getPrefix() + def.name];
    const files = [];
    let gap = null;
    for (const a of def.args) {
      let v = null;
      if (a.type === 'attachment') {
        const f = i.options.getAttachment(a.name);
        if (f) files.push(f);
        continue; // files travel with the message, not in the text
      }
      if (a.type === 'target') {
        const u = i.options.getUser('user');
        const p = i.options.getString('panel');
        v = u ? `<@${u.id}>` : p ? p.trim().replace(/\s+/g, '-') : null;
      } else if (a.type === 'user') {
        const u = i.options.getUser(a.name); v = u ? `<@${u.id}>` : null;
      } else if (a.type === 'role') {
        const r = i.options.getRole(a.name); v = r ? `<@&${r.id}>` : null;
      } else if (a.type === 'integer') {
        const n = i.options.getInteger(a.name); v = n === null ? null : String(n);
      } else {
        const s = i.options.getString(a.name);
        v = s === null ? null : a.rest || a.keepSpaces ? s.trim() : s.trim().replace(/\s+/g, '-');
      }
      if (v === null || v === '') {
        if (a.required) return { error: `Fill in **${a.type === 'target' ? 'user or panel' : a.name}**.` };
        gap = gap || a.name;
        continue;
      }
      if (gap) return { error: `Fill the options in order: **${gap}** comes before **${a.name}**.` };
      if (a.argPrefix) parts.push(a.argPrefix);
      parts.push(v);
    }
    return { text: parts.join(' '), files };
  }

  client.on('interactionCreate', async (i) => {
    if (!i.isChatInputCommand()) return;
    const def = byName.get(i.commandName);
    if (!def) return;

    const built = textFor(i, def);
    if (built.error) {
      const c = new ContainerBuilder().setAccentColor(0xed4245).addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ❌ Check your options\n${built.error}`));
      return i.reply({ components: [c], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral }).catch(() => {});
    }

    try { await i.deferReply(); } catch { return; }

    // a stand-in for a message: replies go to the slash command, everything else behaves like a real message
    let first = true;
    const shim = {
      id: i.id,
      content: built.text,
      author: i.user,
      member: i.member,
      guild: i.guild,
      guildId: i.guildId,
      channel: i.channel,
      channelId: i.channelId,
      client,
      createdTimestamp: i.createdTimestamp,
      mentions: { members: { first: () => null }, roles: { first: () => null }, users: { first: () => null } },
      attachments: new Map(built.files.map((f) => [f.id, f])),
      _replied: false,
      async reply(payload) {
        shim._replied = true;
        if (first) {
          first = false;
          await i.editReply({ components: payload.components, flags: payload.flags, allowedMentions: payload.allowedMentions });
          return i.fetchReply();
        }
        return i.followUp(payload);
      },
      async delete() { /* nothing to delete for a slash command */ },
    };

    try {
      // run every messageCreate handler (bot.js, tickets.js) exactly as for a typed command
      await Promise.allSettled(client.listeners('messageCreate').map((fn) => fn(shim)));
    } catch (e) {
      console.error('[slash]', e);
    }
    // handlers that answered with channel.send() leave the "thinking" bubble behind: remove it
    if (!shim._replied) await i.deleteReply().catch(() => {});
  });
};
