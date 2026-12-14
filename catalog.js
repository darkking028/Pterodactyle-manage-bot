// Every command in one place. Used by the help menu (usage details) and by slash.js,
// which turns each entry into a /slash command that runs the same code as the ! command.
//
// arg types:  string | integer | user | role | target
//   target = a Discord user OR a panel email / panel user ID (slash shows two options: user and panel)
// rest: true      -> last argument, may contain spaces
// argPrefix: 'x'  -> the word x is inserted before the value (e.g. "!rules set <text>")
// who: everyone | staff (ticket staff) | admin (Manage Server) | owner
// aliases: ['i'] -> also works as !i      shortcuts: ['-i'] -> extra triggers typed as-is (no prefix)
// type attachment: a file on the slash command / on the message;  keepSpaces: true -> spaces are kept in a slash value

const arg = (name, desc, extra = {}) => ({ name, desc, type: 'string', required: false, ...extra });

module.exports = [
  // ------------------------------------------------------------ general
  {
    name: 'newuser', page: 'general', who: 'everyone',
    desc: 'Create a panel account. A form asks for your name, username, email and password, and your login details arrive in a DM.',
    args: [], usage: 'newuser', example: 'newuser', note: 'You can also type `!new user`.',
  },
  {
    name: 'account', page: 'general', who: 'everyone',
    desc: 'See your panel account, reset its password or delete it.',
    args: [arg('action', 'info (default) or delete', { choices: ['info', 'delete'] })], example: 'account delete',
  },
  {
    name: 'manage', page: 'general', who: 'everyone',
    desc: 'Open your servers: power, console, files, backups, databases, ports and live stats. The owner sees every server.',
    args: [], example: 'manage',
  },
  {
    name: 'resetpass', page: 'general', who: 'everyone',
    desc: 'Reset your panel password. The owner can give another user a new random password.',
    args: [arg('user', 'Owner only: whose password to reset', { type: 'target' })], example: 'resetpass',
  },
  { name: 'types', page: 'general', who: 'everyone', desc: 'List the server types we host.', args: [], example: 'types' },
  {
    name: 'rules', page: 'general', who: 'everyone',
    desc: 'Show the hosting rules. The owner can change them with `rules set <text>` (use | for a new line).',
    args: [arg('text', 'Owner only: new rules text', { rest: true, argPrefix: 'set' })], usage: 'rules [set <text>]', example: 'rules',
  },
  { name: 'invite', page: 'general', who: 'everyone', desc: "Get this bot's invite link.", args: [], example: 'invite' },
  { name: 'ping', page: 'general', who: 'everyone', desc: "Show the bot's latency, including the panel.", args: [], example: 'ping' },
  { name: 'botinfo', page: 'general', who: 'everyone', desc: 'Show bot information: uptime, servers and accounts.', args: [], example: 'botinfo' },
  { name: 'new', page: 'general', who: 'everyone', desc: 'How to open a support ticket.', args: [], example: 'new' },
  {
    name: 'help', page: 'general', who: 'everyone', desc: 'Show this menu, or the details of one command.',
    args: [arg('command', 'Command name, for example deploy')], example: 'help deploy',
  },

  // ------------------------------------------------------------ invites
  {
    name: 'invites', page: 'invites', who: 'everyone',
    desc: 'Show how many people someone invited: real, fake, left and bonus.',
    args: [arg('user', 'Whose invites (default: you)', { type: 'user' })], example: 'invites @user',
    aliases: ['i'], shortcuts: ['-i'],
    note: 'Fake = the account was too young or the member rejoined. Left = real members who later left.',
  },
  { name: 'topinvites', page: 'invites', who: 'everyone', desc: 'Show the top 10 inviters.', args: [], example: 'topinvites' },
  {
    name: 'inviter', page: 'invites', who: 'everyone', desc: 'Show who invited a member and when they joined.',
    args: [arg('user', 'The member (default: you)', { type: 'user' })], example: 'inviter @user',
  },
  {
    name: 'bonusinvites', page: 'invites', who: 'admin', desc: 'Add or remove bonus invites for a member.',
    args: [arg('user', 'The member', { type: 'user', required: true }), arg('amount', 'Amount, a negative number removes', { type: 'integer', required: true })],
    example: 'bonusinvites @user 5',
  },
  {
    name: 'resetinvites', page: 'invites', who: 'admin', desc: "Reset a member's invite counts to zero.",
    args: [arg('user', 'The member', { type: 'user', required: true })], example: 'resetinvites @user',
  },
  {
    name: 'inviteconfig', page: 'invites', who: 'admin',
    desc: 'Turn the tracker on or off, set the fake-account age and the join and leave message channel.',
    args: [], example: 'inviteconfig',
  },

  // ------------------------------------------------------------ tickets
  {
    name: 'ticket', page: 'tickets', who: 'admin',
    desc: 'Open the ticket panel editor, or use a ticket tool inside a ticket channel.',
    args: [
      arg('action', 'panel (default), list, claim, unclaim, close, delete, reopen, transcript, user or escalate',
        { choices: ['panel', 'list', 'claim', 'unclaim', 'close', 'delete', 'reopen', 'transcript', 'user', 'escalate'] }),
      arg('role', 'Role to bring in (escalate only)', { type: 'role' }),
    ],
    usage: 'ticket [action] [role]', example: 'ticket claim',
    note: 'Opening the editor needs Manage Server. The other actions are for ticket staff inside a ticket.',
  },
  { name: 'tclose', page: 'tickets', who: 'staff', desc: 'Close the ticket you are in.', args: [], example: 'tclose' },
  { name: 'tdelete', page: 'tickets', who: 'staff', desc: 'Delete the ticket you are in. A transcript is sent to your DMs first.', args: [], example: 'tdelete' },
  { name: 'tadd', page: 'tickets', who: 'staff', desc: 'Add a member to the ticket.', args: [arg('member', 'Who to add', { type: 'user', required: true })], example: 'tadd @user' },
  { name: 'tremove', page: 'tickets', who: 'staff', desc: 'Remove a member from the ticket.', args: [arg('member', 'Who to remove', { type: 'user', required: true })], example: 'tremove @user' },

  // ------------------------------------------------------------ owner
  {
    name: 'deploy', page: 'owner', who: 'owner',
    desc: 'Deploy a server. With a user it skips the user field and goes straight to the type and resources.',
    args: [arg('user', 'Who the server is for', { type: 'target' })], example: 'deploy @user',
  },
  {
    name: 'createserver', page: 'owner', who: 'owner',
    desc: 'Create a server in one line, without the deploy screens.',
    args: [
      arg('type', 'Server type', { required: true, choices: ['vanilla', 'paper', 'fabric', 'forge', 'python', 'nodejs'] }),
      arg('name', 'Server name (no spaces)', { required: true }),
      arg('user', 'Panel user email or ID', { required: true }),
      arg('ram', 'RAM in MB', { type: 'integer' }),
      arg('disk', 'Disk in MB', { type: 'integer' }),
      arg('cpu', 'CPU in %', { type: 'integer' }),
      arg('backups', 'Backups allowed', { type: 'integer' }),
      arg('databases', 'Databases allowed', { type: 'integer' }),
      arg('allocations', 'Ports allowed in total', { type: 'integer' }),
    ],
    example: 'createserver paper MyServer user@mail.com 4096 10240 200 2 1 2',
  },
  {
    name: 'servers', page: 'owner', who: 'owner', desc: "List all servers, or only one user's.",
    args: [arg('user', 'Show only this user', { type: 'target' })], example: 'servers @user',
  },
  {
    name: 'suspend', page: 'owner', who: 'owner', desc: "Suspend all of a user's servers. Nothing is deleted.",
    args: [arg('user', 'Who to suspend', { type: 'target', required: true })], example: 'suspend @user',
  },
  {
    name: 'unsuspend', page: 'owner', who: 'owner', desc: "Unsuspend all of a user's servers.",
    args: [arg('user', 'Who to unsuspend', { type: 'target', required: true })], example: 'unsuspend @user',
  },
  {
    name: 'limit', page: 'owner', who: 'owner', desc: 'Show or set how many servers one user may have.',
    args: [arg('user', 'Which user', { type: 'target', required: true }), arg('value', 'A number, 0 for unlimited, or default')],
    example: 'limit @user 5',
  },
  {
    name: 'ban', page: 'owner', who: 'owner',
    desc: "Block a user from the bot and suspend all of their servers. They can still open support tickets.",
    args: [arg('user', 'Who to ban', { type: 'target', required: true }), arg('reason', 'Reason', { rest: true })], example: 'ban @user mining',
  },
  {
    name: 'unban', page: 'owner', who: 'owner', desc: 'Lift a ban and unsuspend the servers the ban suspended.',
    args: [arg('user', 'Who to unban', { type: 'target', required: true })], example: 'unban @user',
  },
  {
    name: 'lookup', page: 'owner', who: 'owner', desc: "Show a customer's account, servers, limit and ban status.",
    args: [arg('user', 'Who to look up', { type: 'target', required: true })], example: 'lookup @user',
  },
  { name: 'stats', page: 'owner', who: 'owner', desc: 'Show totals: accounts, servers, allocated RAM and disk, bans and open tickets.', args: [], example: 'stats' },
  {
    name: 'eggs', page: 'owner', who: 'owner',
    desc: 'See your nests and eggs, import eggs from a link, create a nest, and save the panel admin login.',
    args: [], example: 'eggs',
  },
  {
    name: 'importegg', page: 'owner', who: 'owner',
    desc: 'Import egg files into a nest. Attach the .json file(s) to your message, or paste a link.',
    args: [arg('file', 'The egg .json file', { type: 'attachment' }), arg('url', 'Link to an egg .json (GitHub links work)')],
    usage: 'importegg [link]  (and attach the .json file)',
    example: 'importegg https://raw.githubusercontent.com/user/repo/main/egg-paper.json',
    note: 'Needs the panel admin login: open !eggs and press Admin login once.',
  },
  {
    name: 'createnest', page: 'owner', who: 'owner', desc: 'Create a new nest on the panel.',
    args: [arg('name', 'Nest name', { required: true, keepSpaces: true }), arg('description', 'What the nest is for', { rest: true, argPrefix: '|' })],
    usage: 'createnest <name> | <description>', example: 'createnest Minecraft Extra | Extra server software',
    note: 'Needs the panel admin login: open !eggs and press Admin login once.',
  },
  { name: 'nodes', page: 'owner', who: 'owner', desc: 'Show node capacity before you deploy.', args: [], example: 'nodes' },
  {
    name: 'settings', page: 'owner', who: 'owner',
    desc: 'Limits, log channel, location, prefix, eggs, customer role and auto maintenance.', args: [], example: 'settings',
  },
  { name: 'setkey', page: 'owner', who: 'owner', desc: 'Add the panel client key (needed for the server manager).', args: [], example: 'setkey' },
];
