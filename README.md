# Pterodactyl Hosting Bot

**A Discord bot that turns your Pterodactyl panel into a hosting shop.**
Customers make their own accounts, deploy and manage servers, open support tickets and check their invites.
You deploy, suspend, back up and manage everything from Discord. Every command works as `!command` and `/command`.

---

## ✨ Features

**For customers**
- 👤 **Self-service accounts** with `!newuser`. Login details arrive by DM.
- 🖥️ **Server manager** with Start, Stop, Restart and Kill, live CPU / RAM / disk / network, console and command box.
- 📁 **File manager**: browse, view, edit, create, rename and delete files.
- 🗄️ **Databases**, 🔌 **ports** and 💾 **backups** (create with rotation, download link, lock, delete).
- 👁️ **Watchdog**: DM alerts when a server goes offline, or auto-restart it.
- 🔑 `!resetpass`, `!account`, `!rules`, `!types`, `!ping`, `!botinfo`, `!invite`.

**For the owner**
- 🚀 **`!deploy @user`** opens a review screen (name, RAM, CPU, disk, backups, databases, ports). **`!createserver`** does it in one line.
- 🥚 **Eggs and nests**: import an egg file or link, create nests, and pick which egg each server type uses.
- 🛠️ **Auto maintenance**: suspends a server that sits at its CPU limit for a set time (mining or abuse). Suspends, never deletes.
- ⏸️ **Suspend / unsuspend**, 🚫 **ban / unban**, 🔎 **lookup**, 📊 **stats**, 🧮 **node capacity**.
- ⚙️ **`!settings`** from Discord: server and account limits, deploy location, prefix, log channel, customer role, eggs and maintenance. No config editing needed.
- 📜 **Audit log** to a channel of your choice.

**Tickets** (based on the Hedwig ticket system)
- Panels with dropdown or button categories, per-category staff and required roles.
- Claim, lock, close, reopen, delete, transcripts, add and remove members, escalate to a role.

**Invite tracker**
- Counts **real**, **fake**, **left** and **bonus** invites per member, with a leaderboard.
- `!invites`, `!i` or `-i`, `!topinvites`, `!inviter`.

**Slash commands**: every command is also a `/command`.

---

## 📋 Requirements

- **Node.js 18.15 or newer**
- A **Pterodactyl panel** (v1.x) that you administer
- A **Discord application** (bot token)
- A host to run the bot on: your own PC or server, a VPS, or a Pterodactyl Node.js server

---

## 🚀 Quick start

### 1. Create the Discord bot
1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. **Bot** tab → **Reset Token** → copy the token. Keep it secret.
3. Under **Privileged Gateway Intents**, turn on:
   - **Message Content Intent** (required for `!commands`)
   - **Server Members Intent** (required for the invite tracker, unless you set `INVITES=off`)
4. Invite the bot with `!invite` after it starts, or build an invite link with the **bot** and **applications.commands** scopes.

### 2. Create a panel API key
In the panel: **Admin → Application API → Create New**. Give it:
- **Read & Write** on Users and Servers
- **Read** on Nodes, Locations, Nests, Eggs and Allocations

Copy the key (it starts with `ptla_`).

### 3. Configure the bot
```bash
git clone https://github.com/YOUR-USERNAME/pterodactyl-hosting-bot.git
cd pterodactyl-hosting-bot
cp .env.example .env     # then open .env and fill it in
npm install
```

Fill in `.env` (only these four are required):

| Variable | What it is |
|---|---|
| `DISCORD_TOKEN` | Bot token from step 1 |
| `OWNER_ID` | Your Discord user ID (Settings → Advanced → Developer Mode, then right-click your name → Copy User ID) |
| `PANEL_URL` | Your panel's address, for example `https://panel.example.com` |
| `PANEL_API_KEY` | The `ptla_` key from step 2 |

Optional settings are in `.env.example`, with comments.

### 4. Run it
```bash
npm start
```
You should see `Logged in as YourBot#1234` and `Registered 38 slash commands.` The first start can take a few seconds.

### 5. Finish setup from Discord
Run these in any channel, as the owner:
1. **`!settings`**: pick the deploy location, check the eggs and set your limits.
2. **`!eggs`** → **Admin login**: save a panel **administrator** account *without 2FA*. This lets the bot create its own client key (for the server manager) and import eggs. You can also paste a client key with **`!setkey`** instead.
3. **`!ticket`**: create your first ticket panel and press **Send Panel**.

That's it. Customers can now run `!newuser`, and you can run `!deploy @user`.

---

## 🛠️ Hosting it on a Pterodactyl Node.js server

1. Create a Node.js server on your panel and upload every file in this repo (not `.env`, which you create on the server).
2. Set **Main File** to `bot.js` in the Startup tab.
3. Make sure the bot's files, `config.json` and the saved data files stay in the server's root folder.
4. Start the server. If it stops with `Missing DISCORD_TOKEN`, your `.env` is missing or in the wrong folder.

---

## 🧭 Commands

Prefix defaults to `!` (change it in `!settings`). Use `!help` in Discord for the full menu. Every command has a detail page.

| Who | Commands |
|---|---|
| Everyone | `newuser`, `account`, `manage`, `resetpass`, `types`, `rules`, `invite`, `ping`, `botinfo`, `new`, `help` |
| Invites | `invites` (`i`, `-i`), `topinvites`, `inviter` |
| Tickets (staff) | `tclose`, `tdelete`, `tadd`, `tremove`, `ticket ...` |
| Owner | `deploy`, `createserver`, `servers`, `suspend`, `unsuspend`, `limit`, `ban`, `unban`, `lookup`, `stats`, `nodes`, `settings`, `eggs`, `importegg`, `createnest`, `setkey`, `bonusinvites`, `resetinvites`, `inviteconfig` |

---

## 💾 Data files

The bot saves its own data next to `bot.js`:

| File | Holds |
|---|---|
| `config.json` | Settings, client key, and the panel admin login **in plain text** |
| `accounts.json` | Which Discord user made which panel account |
| `tickets.json` | Tickets, panels and categories |
| `invites.json` | Invite counts |

**Back these up** if you care about your customers, and **never commit them**. The included `.gitignore` already excludes them.

---

## 🔐 Security

- **Never share `.env` or `config.json`.** Anyone with your bot token or panel key can control your bot or panel.
- The admin login is saved in `config.json` in plain text so the bot can sign in again later. **Use a dedicated admin account just for the bot, with a password you use nowhere else.** Remove it with `!settings` if you stop using the egg tools.
- Customers' passwords are only sent by DM, and the DM tells them to keep it private.
- Suspending never deletes data. Account deletion is a separate, confirmed action.

---

## 🧯 Troubleshooting

| Problem | Fix |
|---|---|
| `Missing DISCORD_TOKEN in .env` | `.env` is missing or in the wrong folder. |
| `Used disallowed intents` / login fails | Turn on **Message Content** and **Server Members** intents in the developer portal, or set `INVITES=off`. |
| Commands don't answer | Check **Message Content Intent**. For slash commands, wait a minute after the first start. |
| Server manager says "Client key needed" | Run `!eggs` → **Admin login**, or `!setkey` with a key from Account → API Credentials. |
| Egg import fails | Make sure the admin login has no 2FA and the file is a raw Pterodactyl egg `.json`. Panel admin pages can change between versions. |
| Invite counts are "unknown" | Two invites were used at the same moment. This is expected and the bot avoids guessing. |
| `Could not register slash commands` | The bot needs the `applications.commands` scope. Re-invite it with `!invite`. |

---

## 🤝 Contributing

Pull requests and issues are welcome. Please keep changes focused, run `node --check *.js` before submitting, and never include real tokens, passwords or panel URLs in issues or commits.

---

## 📄 License

MIT. See [LICENSE](LICENSE).
