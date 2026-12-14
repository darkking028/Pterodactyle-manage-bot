// Server tools opened from the manager card: Files, Databases, Ports, and backup details.
// Everything goes through the panel's client API, so customers get the same limits and
// permissions they would have in the panel. Each tool opens in its own private (ephemeral) message.
const path = require('path');
const { ButtonStyle, ModalBuilder, StringSelectMenuBuilder } = require('discord.js');

module.exports = function initServerTools(deps) {
  const { capi, canAccess, card, v2, upd, rowOf, btn, field, linkRow, backupCard, COLORS, EPHEMERAL, errText, failCard, denyCard, known, fmt, unix } = deps;
  const P = path.posix;
  const PAGE = 20;
  const nameOf = (id) => known.get(id)?.name || id;

  // ---------------------------------------------------------------- shared
  async function blocked(i, id) {
    if (!(await canAccess(i.user.id, id))) return denyCard('manage this server');
    if (known.get(id)?.suspended) return card(COLORS.orange, '⏸️ Server suspended', 'An admin suspended this server, so it cannot be changed.');
    return null;
  }
  const say = (i, c) => ((i.deferred || i.replied) ? i.followUp(v2(c, EPHEMERAL)) : i.reply(v2(c, EPHEMERAL)));
  const loading = (text) => v2(card(COLORS.yellow, `⏳ ${text}`), EPHEMERAL);
  const fail = async (i, e) => { console.error('[tools]', e.response?.data || e); return say(i, failCard(e)); };
  const validName = (n) => n && n.length <= 100 && !/[\\/\0]/.test(n) && n !== '.' && n !== '..';

  // ================================================================= FILES
  const fm = new Map(); // private message id -> { id, dir, page, file, content }
  const TEXT_EXT = new Set(['txt', 'md', 'json', 'yml', 'yaml', 'toml', 'properties', 'cfg', 'conf', 'ini', 'env', 'log', 'js', 'mjs', 'cjs', 'ts', 'py', 'java', 'kt', 'sh', 'bat', 'xml', 'html', 'css', 'csv', 'lock', 'sql', 'lua', 'rb', 'php', 'go', 'rs', 'c', 'cpp', 'h', 'vue', 'jsx', 'tsx', 'mcmeta', 'secret', 'gitignore']);
  const isText = (a) => /^text\//.test(a.mimetype || '') || /json|xml|yaml|javascript|x-sh|toml|properties/.test(a.mimetype || '')
    || TEXT_EXT.has(P.extname(a.name).slice(1).toLowerCase()) || a.name.startsWith('.');

  async function listDir(id, dir) {
    const r = await capi.get(`/servers/${id}/files/list`, { params: { directory: dir } });
    return r.data.data.map((x) => x.attributes).sort((a, b) => (Number(a.is_file) - Number(b.is_file)) || a.name.localeCompare(b.name));
  }
  async function readFile(id, full) {
    const r = await capi.get(`/servers/${id}/files/contents`, { params: { file: full }, responseType: 'text', transformResponse: [(d) => d] });
    return typeof r.data === 'string' ? r.data : String(r.data ?? '');
  }
  const writeFile = (id, full, content) =>
    capi.post(`/servers/${id}/files/write`, content, { params: { file: full }, headers: { 'Content-Type': 'text/plain' }, transformRequest: [(d) => d] });

  function dirCard(id, dir, items, page = 0, note = '') {
    const pages = Math.max(1, Math.ceil(items.length / PAGE));
    const p = Math.min(Math.max(0, page), pages - 1);
    const slice = items.slice(p * PAGE, p * PAGE + PAGE);
    const lines = slice.length ? slice.map((x) => (x.is_file ? `📄 ${x.name} · ${fmt(x.size)}` : `📁 **${x.name}/**`)).join('\n') : '*This folder is empty.*';
    const rows = [];
    const pickable = slice.filter((x) => x.name.length <= 100);
    if (pickable.length) {
      rows.push(rowOf(new StringSelectMenuBuilder().setCustomId('cc_fl_sel').setPlaceholder('Open a file or folder').addOptions(
        pickable.map((x) => ({ label: x.name, value: x.name, description: x.is_file ? fmt(x.size) : 'Folder', emoji: x.is_file ? '📄' : '📁' })))));
    }
    rows.push(rowOf(
      btn('cc_fl_up', '⬆ Up', ButtonStyle.Secondary, dir === '/'),
      btn('cc_fl_nf', 'New file', ButtonStyle.Primary),
      btn('cc_fl_nd', 'New folder', ButtonStyle.Secondary),
      btn('cc_fl_rf', 'Refresh', ButtonStyle.Secondary)));
    if (pages > 1) {
      rows.push(rowOf(btn(`cc_fl_pg:${p - 1}`, '◀ Prev', ButtonStyle.Secondary, p === 0), btn(`cc_fl_pg:${p + 1}`, 'Next ▶', ButtonStyle.Secondary, p >= pages - 1)));
    }
    return card(COLORS.blue, `📁 Files · ${nameOf(id)}`, `**Path:** \`${dir}\`\n${lines}\n-# ${items.length} item(s) · page ${p + 1}/${pages}${note ? `\n${note}` : ''}`, rows);
  }

  function fileCard(dir, a, content, note = '') {
    let preview;
    if (content === null) preview = '*Not shown: this looks like a binary or very large file.*';
    else {
      const t = content.replace(/```/g, "'''");
      preview = '```\n' + (t.slice(0, 2800) || '(empty)') + '\n```' + (t.length > 2800 ? '\n-# Showing the first 2,800 characters.' : '');
    }
    const editable = content !== null && content.length <= 4000;
    return card(COLORS.blue, `📄 ${a.name}`, `**Path:** \`${P.join(dir, a.name)}\` · ${fmt(a.size)}\n${preview}${!editable && content !== null ? '\n-# Too long to edit here (4,000 characters max). Use the panel for this file.' : ''}${note ? `\n${note}` : ''}`, [
      rowOf(
        btn('cc_fl_ed', 'Edit', ButtonStyle.Primary, !editable),
        btn('cc_fl_rn', 'Rename', ButtonStyle.Secondary),
        btn('cc_fl_dl', 'Delete', ButtonStyle.Danger),
        btn('cc_fl_bk', 'Back', ButtonStyle.Secondary)),
    ]);
  }

  async function filesState(i) {
    const st = fm.get(i.message?.id);
    if (!st) { await say(i, card(COLORS.red, '⌛ Session expired', 'Open Files again from the server manager.')); return null; }
    const b = await blocked(i, st.id);
    if (b) { await say(i, b); return null; }
    return st;
  }
  async function showDir(i, st, note = '') {
    st.file = null;
    st.content = null;
    await i.editReply(upd(dirCard(st.id, st.dir, await listDir(st.id, st.dir), st.page, note)));
  }

  async function handleFiles(i, cid) {
    // open
    if (i.isButton() && cid.startsWith('cc_fl:')) {
      const id = cid.split(':')[1];
      await i.reply(loading('Loading files...'));
      try {
        const b = await blocked(i, id);
        if (b) return i.editReply(upd(b));
        const m = await i.editReply(upd(dirCard(id, '/', await listDir(id, '/'))));
        fm.set(m.id, { id, dir: '/', page: 0, file: null, content: null });
      } catch (e) { await i.editReply(upd(failCard(e))); }
      return true;
    }
    if (!cid.startsWith('cc_fl_')) return false;

    // modals that need the current folder / file (all come from the private message)
    if (i.isModalSubmit()) {
      const st = fm.get(i.message?.id);
      if (!st) { await say(i, card(COLORS.red, '⌛ Session expired', 'Open Files again from the server manager.')); return true; }
      const b = await blocked(i, st.id);
      if (b) { await say(i, b); return true; }
      await i.deferUpdate();
      try {
        if (cid === 'cc_fl_nfm') {
          const name = i.fields.getTextInputValue('name').trim();
          if (!validName(name)) return i.followUp(v2(card(COLORS.red, '❌ Invalid name', 'Names cannot contain slashes.'), EPHEMERAL));
          await writeFile(st.id, P.join(st.dir, name), i.fields.getTextInputValue('content'));
          return await showDir(i, st, `✅ Created **${name}**.`);
        }
        if (cid === 'cc_fl_ndm') {
          const name = i.fields.getTextInputValue('name').trim();
          if (!validName(name)) return i.followUp(v2(card(COLORS.red, '❌ Invalid name', 'Names cannot contain slashes.'), EPHEMERAL));
          await capi.post(`/servers/${st.id}/files/create-folder`, { root: st.dir, name });
          return await showDir(i, st, `✅ Created folder **${name}**.`);
        }
        if (cid === 'cc_fl_edm' && st.file) {
          const content = i.fields.getTextInputValue('content');
          await writeFile(st.id, P.join(st.dir, st.file.name), content);
          st.content = content;
          st.file = { ...st.file, size: Buffer.byteLength(content) };
          return await i.editReply(upd(fileCard(st.dir, st.file, content, '✅ Saved.')));
        }
        if (cid === 'cc_fl_rnm' && st.file) {
          const to = i.fields.getTextInputValue('name').trim();
          if (!validName(to)) return i.followUp(v2(card(COLORS.red, '❌ Invalid name', 'Names cannot contain slashes.'), EPHEMERAL));
          await capi.put(`/servers/${st.id}/files/rename`, { root: st.dir, files: [{ from: st.file.name, to }] });
          return await showDir(i, st, `✅ Renamed to **${to}**.`);
        }
      } catch (e) { await fail(i, e); }
      return true;
    }

    const st = await filesState(i);
    if (!st) return true;

    try {
      if (i.isStringSelectMenu() && cid === 'cc_fl_sel') {
        await i.deferUpdate();
        const name = i.values[0];
        const items = await listDir(st.id, st.dir);
        const item = items.find((x) => x.name === name);
        if (!item) return await showDir(i, st, '⚠️ That item no longer exists.');
        if (!item.is_file) { st.dir = P.join(st.dir, name); st.page = 0; return await showDir(i, st); }
        const content = isText(item) && item.size <= 300000 ? await readFile(st.id, P.join(st.dir, name)) : null;
        st.file = item;
        st.content = content;
        return await i.editReply(upd(fileCard(st.dir, item, content)));
      }
      if (cid === 'cc_fl_up') { await i.deferUpdate(); st.dir = P.dirname(st.dir); st.page = 0; return await showDir(i, st); }
      if (cid === 'cc_fl_rf' || cid === 'cc_fl_bk') { await i.deferUpdate(); return await showDir(i, st); }
      if (cid.startsWith('cc_fl_pg:')) { await i.deferUpdate(); st.page = Number(cid.split(':')[1]); return await showDir(i, st); }

      if (cid === 'cc_fl_nf') {
        return await i.showModal(new ModalBuilder().setCustomId('cc_fl_nfm').setTitle('New file').addComponents(
          field('name', 'File name', { placeholder: 'config.yml' }),
          field('content', 'Content (optional, 4000 max)', { required: false, paragraph: true })));
      }
      if (cid === 'cc_fl_nd') {
        return await i.showModal(new ModalBuilder().setCustomId('cc_fl_ndm').setTitle('New folder').addComponents(field('name', 'Folder name', { placeholder: 'plugins' })));
      }
      if (cid === 'cc_fl_ed') {
        if (!st.file || st.content === null || st.content.length > 4000) return await say(i, card(COLORS.red, '❌ Cannot edit', 'This file is too long or not text. Use the panel.'));
        return await i.showModal(new ModalBuilder().setCustomId('cc_fl_edm').setTitle(`Edit ${st.file.name}`.slice(0, 45)).addComponents(
          field('content', 'Content', { value: st.content || undefined, required: false, paragraph: true })));
      }
      if (cid === 'cc_fl_rn') {
        if (!st.file) return true;
        return await i.showModal(new ModalBuilder().setCustomId('cc_fl_rnm').setTitle('Rename file').addComponents(field('name', 'New name', { value: st.file.name })));
      }
      if (cid === 'cc_fl_dl') {
        if (!st.file) return true;
        return await i.update(upd(card(COLORS.red, '🗑️ Delete file?', `Delete **${st.file.name}** from \`${st.dir}\`? This cannot be undone.`, [
          rowOf(btn('cc_fl_dly', 'Yes, delete', ButtonStyle.Danger), btn('cc_fl_bk', 'Cancel', ButtonStyle.Secondary))])));
      }
      if (cid === 'cc_fl_dly') {
        await i.deferUpdate();
        if (!st.file) return await showDir(i, st);
        await capi.post(`/servers/${st.id}/files/delete`, { root: st.dir, files: [st.file.name] });
        return await showDir(i, st, `🗑️ Deleted **${st.file.name}**.`);
      }
    } catch (e) { await fail(i, e); }
    return true;
  }

  // ============================================================== DATABASES
  async function dbList(id) {
    const r = await capi.get(`/servers/${id}/databases`, { params: { include: 'password' } });
    return r.data.data.map((x) => x.attributes);
  }
  async function dbCard(id, note = '') {
    const [d, list] = await Promise.all([capi.get(`/servers/${id}`), dbList(id)]);
    const limit = d.data.attributes.feature_limits?.databases ?? 0;
    const lines = list.length ? list.map((x) => `🗄️ **${x.name}** · \`${x.host.address}:${x.host.port}\``).join('\n') : 'No databases yet.';
    const rows = [];
    if (list.length) {
      rows.push(rowOf(new StringSelectMenuBuilder().setCustomId(`cc_dbsel:${id}`).setPlaceholder('Open a database for its login').addOptions(
        list.slice(0, 25).map((x) => ({ label: x.name.slice(0, 100), value: x.id, description: `${x.host.address}:${x.host.port}`.slice(0, 100), emoji: '🗄️' })))));
    }
    rows.push(rowOf(btn(`cc_dbn:${id}`, 'New database', ButtonStyle.Primary, limit === 0 || list.length >= limit), btn(`cc_dbf:${id}`, 'Refresh', ButtonStyle.Secondary)));
    return card(COLORS.blue, `🗄️ Databases · ${nameOf(id)}`, `${lines}\n-# ${list.length}/${limit} database slots used.${note ? `\n${note}` : ''}`, rows);
  }
  async function dbDetail(id, dbid, note = '') {
    const db = (await dbList(id)).find((x) => x.id === dbid);
    if (!db) return dbCard(id, '⚠️ That database no longer exists.');
    const pw = db.relationships?.password?.attributes?.password || '';
    const body = [
      `**Database:** \`${db.name}\``,
      `**Host:** \`${db.host.address}\``,
      `**Port:** \`${db.host.port}\``,
      `**Username:** \`${db.username}\``,
      `**Password:** ||${pw || 'hidden'}||`,
      pw ? `**Connection:** ||mysql://${db.username}:${pw}@${db.host.address}:${db.host.port}/${db.name}||` : null,
      `-# Allowed from: ${db.connections_from}${note ? `\n${note}` : ''}`,
    ].filter(Boolean).join('\n');
    return card(COLORS.blue, `🗄️ ${db.name}`, body, [rowOf(
      btn(`cc_dbr:${id}:${dbid}`, 'New password', ButtonStyle.Secondary),
      btn(`cc_dbd:${id}:${dbid}`, 'Delete', ButtonStyle.Danger),
      btn(`cc_dbf:${id}`, 'Back', ButtonStyle.Secondary))]);
  }

  async function handleDatabases(i, cid) {
    const parts = cid.split(':');
    const base = parts[0];
    const id = parts[1];
    if (!['cc_db', 'cc_dbf', 'cc_dbsel', 'cc_dbn', 'cc_dbnm', 'cc_dbr', 'cc_dbd', 'cc_dbdy'].includes(base)) return false;

    if (i.isButton() && base === 'cc_db') {
      await i.reply(loading('Loading databases...'));
      try {
        const b = await blocked(i, id);
        return await i.editReply(upd(b || (await dbCard(id))));
      } catch (e) { await i.editReply(upd(failCard(e))); }
      return true;
    }
    if (base === 'cc_dbn' && i.isButton()) {
      const b = await blocked(i, id);
      if (b) { await say(i, b); return true; }
      return await i.showModal(new ModalBuilder().setCustomId(`cc_dbnm:${id}`).setTitle('New database').addComponents(
        field('name', 'Database name (letters, numbers, _)', { placeholder: 'mydata' })));
    }
    if (base === 'cc_dbd' && i.isButton()) {
      const b = await blocked(i, id);
      if (b) { await say(i, b); return true; }
      return await i.update(upd(card(COLORS.red, '🗑️ Delete database?', 'All data in it is lost. This cannot be undone.', [
        rowOf(btn(`cc_dbdy:${id}:${parts[2]}`, 'Yes, delete', ButtonStyle.Danger), btn(`cc_dbf:${id}`, 'Cancel', ButtonStyle.Secondary))])));
    }

    await i.deferUpdate();
    try {
      const b = await blocked(i, id);
      if (b) { await i.followUp(v2(b, EPHEMERAL)); return true; }
      if (base === 'cc_dbf') return await i.editReply(upd(await dbCard(id)));
      if (base === 'cc_dbsel') return await i.editReply(upd(await dbDetail(id, i.values[0])));
      if (base === 'cc_dbnm') {
        const name = i.fields.getTextInputValue('name').trim();
        if (!/^[A-Za-z0-9_]{1,48}$/.test(name)) return await i.editReply(upd(await dbCard(id, '❌ Use only letters, numbers and underscores (max 48).')));
        await capi.post(`/servers/${id}/databases`, { database: name, remote: '%' });
        return await i.editReply(upd(await dbCard(id, `✅ Created **${name}**.`)));
      }
      if (base === 'cc_dbr') {
        await capi.post(`/servers/${id}/databases/${parts[2]}/rotate-password`);
        return await i.editReply(upd(await dbDetail(id, parts[2], '🔑 A new password was generated.')));
      }
      if (base === 'cc_dbdy') {
        await capi.delete(`/servers/${id}/databases/${parts[2]}`);
        return await i.editReply(upd(await dbCard(id, '🗑️ Database deleted.')));
      }
    } catch (e) { await fail(i, e); }
    return true;
  }

  // ================================================================== PORTS
  async function allocList(id) {
    const r = await capi.get(`/servers/${id}/network/allocations`);
    return r.data.data.map((x) => x.attributes);
  }
  const addr = (a) => `${a.ip_alias || a.ip}:${a.port}`;
  async function allocCard(id, note = '') {
    const [d, list] = await Promise.all([capi.get(`/servers/${id}`), allocList(id)]);
    const limit = d.data.attributes.feature_limits?.allocations ?? 0;
    const lines = list.map((a) => `${a.is_default ? '⭐' : '🔌'} \`${addr(a)}\`${a.notes ? ` · ${a.notes}` : ''}${a.is_default ? ' *(primary)*' : ''}`).join('\n') || 'No ports.';
    const rows = [];
    if (list.length) {
      rows.push(rowOf(new StringSelectMenuBuilder().setCustomId(`cc_alsel:${id}`).setPlaceholder('Pick a port to manage').addOptions(
        list.slice(0, 25).map((a) => ({ label: addr(a).slice(0, 100), value: String(a.id), description: a.is_default ? 'Primary port' : (a.notes || 'Extra port').slice(0, 100), emoji: a.is_default ? '⭐' : '🔌' })))));
    }
    rows.push(rowOf(btn(`cc_ala:${id}`, 'Assign new port', ButtonStyle.Primary, list.length >= limit), btn(`cc_alf:${id}`, 'Refresh', ButtonStyle.Secondary)));
    return card(COLORS.blue, `🔌 Ports · ${nameOf(id)}`, `${lines}\n-# ${list.length}/${limit} ports used.${note ? `\n${note}` : ''}`, rows);
  }
  async function allocDetail(id, aid, note = '') {
    const a = (await allocList(id)).find((x) => String(x.id) === String(aid));
    if (!a) return allocCard(id, '⚠️ That port no longer exists.');
    return card(COLORS.blue, `🔌 ${addr(a)}`, `**Address:** \`${addr(a)}\`\n**Role:** ${a.is_default ? 'Primary' : 'Extra'}\n**Note:** ${a.notes || 'none'}${note ? `\n${note}` : ''}`, [rowOf(
      btn(`cc_alp:${id}:${aid}`, 'Make primary', ButtonStyle.Success, a.is_default),
      btn(`cc_aln:${id}:${aid}`, 'Set note', ButtonStyle.Secondary),
      btn(`cc_ald:${id}:${aid}`, 'Remove', ButtonStyle.Danger, a.is_default),
      btn(`cc_alf:${id}`, 'Back', ButtonStyle.Secondary))]);
  }

  async function handlePorts(i, cid) {
    const parts = cid.split(':');
    const base = parts[0];
    const id = parts[1];
    if (!['cc_al', 'cc_alf', 'cc_alsel', 'cc_ala', 'cc_alp', 'cc_aln', 'cc_alnm', 'cc_ald', 'cc_aldy'].includes(base)) return false;

    if (i.isButton() && base === 'cc_al') {
      await i.reply(loading('Loading ports...'));
      try {
        const b = await blocked(i, id);
        return await i.editReply(upd(b || (await allocCard(id))));
      } catch (e) { await i.editReply(upd(failCard(e))); }
      return true;
    }
    if (base === 'cc_aln' && i.isButton()) {
      const b = await blocked(i, id);
      if (b) { await say(i, b); return true; }
      return await i.showModal(new ModalBuilder().setCustomId(`cc_alnm:${id}:${parts[2]}`).setTitle('Port note').addComponents(
        field('notes', 'Note (empty clears it)', { required: false, placeholder: 'Voice chat' })));
    }
    if (base === 'cc_ald' && i.isButton()) {
      const b = await blocked(i, id);
      if (b) { await say(i, b); return true; }
      return await i.update(upd(card(COLORS.red, '🗑️ Remove port?', 'The port is released from this server.', [
        rowOf(btn(`cc_aldy:${id}:${parts[2]}`, 'Yes, remove', ButtonStyle.Danger), btn(`cc_alf:${id}`, 'Cancel', ButtonStyle.Secondary))])));
    }

    await i.deferUpdate();
    try {
      const b = await blocked(i, id);
      if (b) { await i.followUp(v2(b, EPHEMERAL)); return true; }
      if (base === 'cc_alf') return await i.editReply(upd(await allocCard(id)));
      if (base === 'cc_alsel') return await i.editReply(upd(await allocDetail(id, i.values[0])));
      if (base === 'cc_ala') {
        const r = await capi.post(`/servers/${id}/network/allocations`);
        return await i.editReply(upd(await allocCard(id, `✅ Assigned \`${addr(r.data.attributes)}\`.`)));
      }
      if (base === 'cc_alp') {
        await capi.post(`/servers/${id}/network/allocations/${parts[2]}/primary`);
        return await i.editReply(upd(await allocDetail(id, parts[2], '⭐ This is now the primary port.')));
      }
      if (base === 'cc_alnm') {
        await capi.post(`/servers/${id}/network/allocations/${parts[2]}`, { notes: i.fields.getTextInputValue('notes').trim() });
        return await i.editReply(upd(await allocDetail(id, parts[2], '✅ Note saved.')));
      }
      if (base === 'cc_aldy') {
        await capi.delete(`/servers/${id}/network/allocations/${parts[2]}`);
        return await i.editReply(upd(await allocCard(id, '🗑️ Port removed.')));
      }
    } catch (e) { await fail(i, e); }
    return true;
  }

  // =============================================================== BACKUPS
  async function backupDetail(id, uuid, note = '') {
    const r = await capi.get(`/servers/${id}/backups/${uuid}`);
    const b = r.data.attributes;
    const status = !b.completed_at ? '⏳ In progress' : b.is_successful ? '✅ Complete' : '❌ Failed';
    const body = [
      `**Name:** ${b.name}`,
      `**Status:** ${status}`,
      `**Size:** ${b.bytes ? fmt(b.bytes) : '-'}`,
      `**Created:** <t:${unix(new Date(b.created_at).getTime())}:F>`,
      b.completed_at ? `**Finished:** <t:${unix(new Date(b.completed_at).getTime())}:R>` : null,
      `**Locked:** ${b.is_locked ? '🔒 yes (kept when backups rotate)' : 'no'}`,
      b.checksum ? `**Checksum:** \`${String(b.checksum).slice(0, 60)}\`` : null,
      note || null,
    ].filter(Boolean).join('\n');
    return card(COLORS.blue, `💾 ${String(b.name).slice(0, 60)}`, body, [rowOf(
      btn(`cc_bkdl:${id}:${uuid}`, 'Download link', ButtonStyle.Primary, !b.completed_at || !b.is_successful),
      btn(`cc_bkl:${id}:${uuid}`, b.is_locked ? 'Unlock' : 'Lock', ButtonStyle.Secondary),
      btn(`cc_bkx:${id}:${uuid}`, 'Delete', ButtonStyle.Danger),
      btn(`cc_bkf:${id}`, 'Back', ButtonStyle.Secondary))]);
  }

  async function handleBackups(i, cid) {
    const parts = cid.split(':');
    const base = parts[0];
    const id = parts[1];
    const uuid = parts[2];
    if (!['cc_bkd', 'cc_bkl', 'cc_bkx', 'cc_bkxy', 'cc_bkdl', 'cc_bkdb'].includes(base)) return false;

    if (base === 'cc_bkdl') {
      await i.reply(loading('Creating a download link...'));
      try {
        const b = await blocked(i, id);
        if (b) return await i.editReply(upd(b));
        const r = await capi.get(`/servers/${id}/backups/${uuid}/download`);
        const url = r.data.attributes.url;
        return await i.editReply(upd(card(COLORS.green, '⬇️ Download ready', 'This link is signed for you and expires soon. Do not share it.', [linkRow('Download backup', url)])));
      } catch (e) { await i.editReply(upd(failCard(e))); }
      return true;
    }
    if (base === 'cc_bkx') {
      const b = await blocked(i, id);
      if (b) { await say(i, b); return true; }
      return await i.update(upd(card(COLORS.red, '🗑️ Delete backup?', 'This backup is removed for good.', [
        rowOf(btn(`cc_bkxy:${id}:${uuid}`, 'Yes, delete', ButtonStyle.Danger), btn(`cc_bkdb:${id}:${uuid}`, 'Cancel', ButtonStyle.Secondary))])));
    }

    await i.deferUpdate();
    try {
      const b = await blocked(i, id);
      if (b) { await i.followUp(v2(b, EPHEMERAL)); return true; }
      if (base === 'cc_bkd') return await i.editReply(upd(await backupDetail(id, i.values[0])));
      if (base === 'cc_bkdb') return await i.editReply(upd(await backupDetail(id, uuid)));
      if (base === 'cc_bkl') {
        await capi.post(`/servers/${id}/backups/${uuid}/lock`);
        return await i.editReply(upd(await backupDetail(id, uuid, '🔒 Lock changed.')));
      }
      if (base === 'cc_bkxy') {
        await capi.delete(`/servers/${id}/backups/${uuid}`);
        return await i.editReply(upd(await backupCard(id, '🗑️ Backup deleted.')));
      }
    } catch (e) { await fail(i, e); }
    return true;
  }

  // ------------------------------------------------------------- entry point
  return {
    // returns true when the interaction belonged to one of these tools
    async interaction(i) {
      const cid = i.customId;
      if (!cid || !cid.startsWith('cc_')) return false;
      if (cid.startsWith('cc_fl')) return handleFiles(i, cid);
      if (/^cc_db/.test(cid)) return handleDatabases(i, cid);
      if (/^cc_al/.test(cid)) return handlePorts(i, cid);
      if (/^cc_bk(d|l|x|xy|dl|db):?/.test(cid)) return handleBackups(i, cid);
      return false;
    },
  };
};
