const {
  Client,
  GatewayIntentBits,
  PermissionsBitField,
  ChannelType,
} = require("discord.js");
const fs = require("node:fs");
const path = require("node:path");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const PREFIX = process.env.PREFIX || "?";
const TOKEN = process.env.DISCORD_TOKEN;
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || "";

const ROLE_IDS = {
  trialModerator: process.env.TRIAL_MODERATOR_ROLE_ID || "",
  moderator: process.env.MODERATOR_ROLE_ID || "",
  seniorModerator: process.env.SENIOR_MODERATOR_ROLE_ID || "",
  supervisor: process.env.SUPERVISOR_ROLE_ID || "",
  owner: process.env.OWNER_ROLE_ID || "",
};

const DATA_DIR = process.env.DATA_DIR || "./data";
const DATA_FILE = path.join(DATA_DIR, "moderation-data.json");
const DAY_MS = 24 * 60 * 60 * 1000;

// Limits are rolling 24-hour limits. Trial Moderators intentionally have no commands.
const LIMITS = {
  moderator: {
    warn: 10, kick: 3, mute: 5, unmute: 10, unban: 5,
    clear: 10, lock: 5, unlock: 5, slowmode: 10, nick: 5, purge: 5,
  },
  seniorModerator: {
    warn: 20, kick: 8, mute: 10, unmute: 20, unban: 10,
    ban: 8, clear: 20, lock: 10, unlock: 10, slowmode: 20, nick: 10, purge: 10,
  },
  supervisor: {
    warn: 40, kick: 20, mute: 25, unmute: 40, unban: 25,
    ban: 20, clear: 40, lock: 25, unlock: 25, slowmode: 40, nick: 25, purge: 25,
  },
  owner: null, // Unlimited
};

let store = { actions: [], cases: [], warnings: {} };

function loadStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      store = { ...store, ...JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) };
    }
  } catch (error) {
    console.error("Could not load moderation data:", error);
  }
}

function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
  } catch (error) {
    console.error("Could not save moderation data:", error);
  }
}

function getStaffRole(member) {
  if (ROLE_IDS.owner && member.roles.cache.has(ROLE_IDS.owner)) return "owner";
  if (ROLE_IDS.supervisor && member.roles.cache.has(ROLE_IDS.supervisor)) return "supervisor";
  if (ROLE_IDS.seniorModerator && member.roles.cache.has(ROLE_IDS.seniorModerator)) return "seniorModerator";
  if (ROLE_IDS.moderator && member.roles.cache.has(ROLE_IDS.moderator)) return "moderator";
  if (ROLE_IDS.trialModerator && member.roles.cache.has(ROLE_IDS.trialModerator)) return "trialModerator";
  return null;
}

function hasRoleConfigured(role) {
  return Boolean(ROLE_IDS[role]);
}

function getLimit(role, command) {
  if (role === "owner") return Infinity;
  return LIMITS[role]?.[command] ?? 0;
}

function checkAndRecordLimit(message, role, command) {
  const limit = getLimit(role, command);
  if (limit === Infinity) return { allowed: true };

  const now = Date.now();
  store.actions = store.actions.filter(
    item => now - item.timestamp < DAY_MS
  );

  const used = store.actions.filter(
    item => item.guildId === message.guild.id &&
      item.userId === message.author.id &&
      item.command === command
  ).length;

  if (used >= limit) {
    const oldest = store.actions
      .filter(item => item.guildId === message.guild.id &&
        item.userId === message.author.id &&
        item.command === command)
      .sort((a, b) => a.timestamp - b.timestamp)[0];

    const resetAt = oldest ? oldest.timestamp + DAY_MS : now + DAY_MS;
    return { allowed: false, remaining: Math.max(0, resetAt - now), limit };
  }

  store.actions.push({
    guildId: message.guild.id,
    userId: message.author.id,
    command,
    timestamp: now,
  });
  saveStore();
  return { allowed: true, used: used + 1, limit };
}

function parseDuration(input) {
  const match = /^(\d+)(m|h|d)$/i.exec(input || "");
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const ms = amount * (unit === "m" ? 60000 : unit === "h" ? 3600000 : 86400000);
  if (ms < 60000 || ms > 28 * DAY_MS) return null;
  return ms;
}

function formatRemaining(ms) {
  const hours = Math.ceil(ms / 3600000);
  return `${hours} hour(s)`;
}

async function sendLog(guild, title, details) {
  if (!LOG_CHANNEL_ID) return;
  const channel = await guild.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
  if (!channel || !channel.isTextBased()) return;
  await channel.send({
    content: `**${title}**\n${details}`,
    allowedMentions: { parse: [] },
  }).catch(console.error);
}

function createCase(guildId, type, moderator, target, reason, extra = "") {
  const entry = {
    id: store.cases.length ? store.cases[store.cases.length - 1].id + 1 : 1,
    guildId,
    type,
    moderatorId: moderator.id,
    targetId: target.id || String(target),
    reason,
    extra,
    timestamp: Date.now(),
  };
  store.cases.push(entry);
  if (type === "WARN") {
    const key = `${guildId}:${entry.targetId}`;
    store.warnings[key] ||= [];
    store.warnings[key].push(entry);
  }
  saveStore();
  return entry;
}

function getTarget(message, args) {
  const id = args[0]?.replace(/[<@!>]/g, "");
  if (!id) return null;
  return message.guild.members.fetch(id).catch(() => null);
}

function canModerate(message, target) {
  if (target.id === message.author.id) return false;
  if (target.id === message.guild.ownerId) return false;
  if (message.author.id !== message.guild.ownerId &&
      target.roles.highest.position >= message.member.roles.highest.position) return false;
  return true;
}

async function reply(message, content) {
  return message.reply({ content, allowedMentions: { repliedUser: false, parse: [] } });
}

client.once("ready", () => {
  console.log(`Bot online as ${client.user.tag}`);
  console.log(`Prefix: ${PREFIX}`);
  console.log("Moderation limits use a rolling 24-hour window.");
});

client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot || !message.content.startsWith(PREFIX)) return;

  const input = message.content.slice(PREFIX.length).trim();
  if (!input) return;
  const parts = input.match(/"[^"]+"|\S+/g) || [];
  const command = (parts.shift() || "").toLowerCase();
  const args = parts.map(part => part.replace(/^"|"$/g, ""));
  const reason = args.slice(1).join(" ") || "No reason provided.";

  if (command === "help") {
    return reply(message,
      `**Moderation Commands**\n` +
      `\`${PREFIX}warn @user [reason]\` \`${PREFIX}warnings @user\`\n` +
      `\`${PREFIX}kick @user [reason]\` \`${PREFIX}ban @user [reason]\`\n` +
      `\`${PREFIX}mute @user [10m|2h|1d] [reason]\` \`${PREFIX}unmute @user\`\n` +
      `\`${PREFIX}unban userID [reason]\` \`${PREFIX}clear amount\`\n` +
      `\`${PREFIX}purge @user amount\` \`${PREFIX}lock\` \`${PREFIX}unlock\`\n` +
      `\`${PREFIX}slowmode seconds\` \`${PREFIX}nick @user new name\`\n` +
      `\`${PREFIX}history @user\` \`${PREFIX}case caseID\`\n` +
      `Only configured staff roles can use moderation commands.`
    );
  }

  if (command === "userinfo") {
    const target = await getTarget(message, args);
    if (!target) return reply(message, "User not found.");
    return reply(message,
      `**User Information**\nUsername: ${target.user.tag}\nID: ${target.id}\nJoined: ${target.joinedAt?.toISOString() || "Unknown"}`
    );
  }

  const role = getStaffRole(message.member);
  if (!role || role === "trialModerator") {
    return reply(message, "You do not have permission to use moderation commands.");
  }

  const supported = [
    "warn", "warnings", "kick", "ban", "mute", "unmute", "unban",
    "clear", "purge", "lock", "unlock", "slowmode", "nick", "history", "case",
  ];
  if (!supported.includes(command)) return;

  const readOnlyCommands = ["warnings", "history", "case"];
  if (!readOnlyCommands.includes(command)) {
    const limitCheck = checkAndRecordLimit(message, role, command);
    if (!limitCheck.allowed) {
      return reply(message,
        `Daily limit reached for \`${command}\`. Limit: ${limitCheck.limit} per 24 hours. Try again in approximately ${formatRemaining(limitCheck.remaining)}.`
      );
    }
  }

  try {
    if (["warn", "kick", "ban", "mute", "unmute", "nick", "warnings", "history"].includes(command)) {
      const target = await getTarget(message, args);
      if (!target) return reply(message, "Please provide a valid member mention or user ID.");
      if (!["warnings", "history"].includes(command) && !canModerate(message, target)) {
        return reply(message, "You cannot moderate this member because of role hierarchy restrictions.");
      }

      if (command === "warn") {
        const entry = createCase(message.guild.id, "WARN", message.author, target.user, reason);
        await reply(message, `Warning issued. Case #${entry.id}.`);
        await sendLog(message.guild, "Member Warned",
          `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nReason: ${reason}\nCase: #${entry.id}`);
      }

      if (command === "warnings") {
        const list = store.warnings[`${message.guild.id}:${target.id}`] || [];
        return reply(message, list.length
          ? `Warnings for ${target.user.tag}: ${list.map(w => `#${w.id} (${new Date(w.timestamp).toISOString()})`).join(", ")}`
          : "This member has no recorded warnings.");
      }

      if (command === "kick") {
        const entry = createCase(message.guild.id, "KICK", message.author, target.user, reason);
        await target.kick(reason);
        await reply(message, `Member kicked. Case #${entry.id}.`);
        await sendLog(message.guild, "Member Kicked",
          `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nReason: ${reason}\nCase: #${entry.id}`);
      }

      if (command === "ban") {
        if (!message.member.permissions.has(PermissionsBitField.Flags.BanMembers)) {
          return reply(message, "The bot command caller is missing the Discord Ban Members permission.");
        }
        const entry = createCase(message.guild.id, "BAN", message.author, target.user, reason);
        await target.ban({ reason });
        await reply(message, `Member banned. Case #${entry.id}.`);
        await sendLog(message.guild, "Member Banned",
          `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nReason: ${reason}\nCase: #${entry.id}`);
      }

      if (command === "mute") {
        const duration = parseDuration(args[1]);
        if (!duration) return reply(message, "Provide a valid duration, for example: 30m, 2h, or 1d. Maximum: 28d.");
        if (!target.moderatable) return reply(message, "I cannot timeout this member. Check the bot role hierarchy.");
        const muteReason = args.slice(2).join(" ") || "No reason provided.";
        const entry = createCase(message.guild.id, "MUTE", message.author, target.user, muteReason, args[1]);
        await target.timeout(duration, muteReason);
        await reply(message, `Member timed out for ${args[1]}. Case #${entry.id}.`);
        await sendLog(message.guild, "Member Timed Out",
          `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nDuration: ${args[1]}\nReason: ${muteReason}\nCase: #${entry.id}`);
      }

      if (command === "unmute") {
        await target.timeout(null, "Timeout removed by staff.");
        const entry = createCase(message.guild.id, "UNMUTE", message.author, target.user, "Timeout removed.");
        await reply(message, `Timeout removed. Case #${entry.id}.`);
        await sendLog(message.guild, "Timeout Removed",
          `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nCase: #${entry.id}`);
      }

      if (command === "nick") {
        const nickname = args.slice(1).join(" ");
        if (!nickname) return reply(message, "Provide a nickname.");
        await target.setNickname(nickname, `Changed by ${message.author.tag}`);
        const entry = createCase(message.guild.id, "NICK", message.author, target.user, `Nickname changed to: ${nickname}`);
        await reply(message, `Nickname updated. Case #${entry.id}.`);
        await sendLog(message.guild, "Nickname Updated",
          `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nNew nickname: ${nickname}\nCase: #${entry.id}`);
      }

      if (command === "history") {
        const entries = store.cases.filter(c => c.guildId === message.guild.id && c.targetId === target.id).slice(-10);
        return reply(message, entries.length
          ? `Recent cases for ${target.user.tag}:\n${entries.map(c => `#${c.id} ${c.type}: ${c.reason}`).join("\n")}`
          : "No moderation history found.");
      }
    }

    if (command === "unban") {
      const userId = args[0];
      if (!/^\d{17,20}$/.test(userId || "")) return reply(message, "Provide a valid user ID.");
      await message.guild.members.unban(userId, reason);
      const entry = createCase(message.guild.id, "UNBAN", message.author, userId, reason);
      await reply(message, `User unbanned. Case #${entry.id}.`);
      await sendLog(message.guild, "User Unbanned",
        `User ID: ${userId}\nModerator: ${message.author.tag}\nReason: ${reason}\nCase: #${entry.id}`);
    }

    if (command === "clear") {
      const amount = Number(args[0]);
      if (!Number.isInteger(amount) || amount < 1 || amount > 100) {
        return reply(message, "Provide an amount between 1 and 100.");
      }
      const deleted = await message.channel.bulkDelete(amount, true);
      const entry = createCase(message.guild.id, "CLEAR", message.author, message.author, `Deleted ${deleted.size} messages.`);
      const confirmation = await message.channel.send(`Deleted ${deleted.size} messages. Case #${entry.id}.`);
      setTimeout(() => confirmation.delete().catch(() => {}), 5000);
      await sendLog(message.guild, "Messages Cleared",
        `Channel: ${message.channel}\nModerator: ${message.author.tag}\nDeleted: ${deleted.size}\nCase: #${entry.id}`);
    }

    if (command === "purge") {
      const target = await getTarget(message, args);
      const amount = Number(args[1]);
      if (!target || !Number.isInteger(amount) || amount < 1 || amount > 100) {
        return reply(message, "Usage: ?purge @user amount (1-100).");
      }
      const messages = await message.channel.messages.fetch({ limit: 100 });
      const selected = messages.filter(m => m.author.id === target.id).first(amount);
      if (!selected.length) return reply(message, "No recent messages from that member were found.");
      await message.channel.bulkDelete(selected, true);
      const entry = createCase(message.guild.id, "PURGE", message.author, target.user, `Deleted ${selected.length} messages.`);
      await reply(message, `Deleted ${selected.length} messages from ${target.user.tag}. Case #${entry.id}.`);
      await sendLog(message.guild, "Member Messages Purged",
        `Member: ${target.user.tag} (${target.id})\nModerator: ${message.author.tag}\nDeleted: ${selected.length}\nCase: #${entry.id}`);
    }

    if (command === "lock" || command === "unlock") {
      const locked = command === "lock";
      await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, {
        SendMessages: locked ? false : null,
      });
      const entry = createCase(message.guild.id, command.toUpperCase(), message.author, message.author, `Channel ${locked ? "locked" : "unlocked"}.`);
      await reply(message, `Channel ${locked ? "locked" : "unlocked"}. Case #${entry.id}.`);
      await sendLog(message.guild, `Channel ${locked ? "Locked" : "Unlocked"}`,
        `Channel: ${message.channel}\nModerator: ${message.author.tag}\nCase: #${entry.id}`);
    }

    if (command === "slowmode") {
      const seconds = Number(args[0]);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 21600) {
        return reply(message, "Provide a value between 0 and 21600 seconds.");
      }
      await message.channel.setRateLimitPerUser(seconds);
      const entry = createCase(message.guild.id, "SLOWMODE", message.author, message.author, `Slowmode set to ${seconds} seconds.`);
      await reply(message, `Slowmode set to ${seconds} seconds. Case #${entry.id}.`);
      await sendLog(message.guild, "Slowmode Updated",
        `Channel: ${message.channel}\nModerator: ${message.author.tag}\nSeconds: ${seconds}\nCase: #${entry.id}`);
    }

    if (command === "case") {
      const id = Number(args[0]);
      const entry = store.cases.find(c => c.guildId === message.guild.id && c.id === id);
      if (!entry) return reply(message, "Case not found.");
      return reply(message,
        `**Case #${entry.id}**\nType: ${entry.type}\nTarget ID: ${entry.targetId}\nModerator ID: ${entry.moderatorId}\nReason: ${entry.reason}\nDate: ${new Date(entry.timestamp).toISOString()}`
      );
    }
  } catch (error) {
    console.error(`Command error (${command}):`, error);
    await reply(message, "The command failed. Check the bot permissions, role hierarchy, and command arguments.");
  }
});

if (!TOKEN) {
  console.error("Missing DISCORD_TOKEN environment variable.");
  process.exit(1);
}

loadStore();
client.login(TOKEN);
