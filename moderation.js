'use strict';
/**
 * moderation.js — Moderation commands for discord.js v14
 *
 * Commands:
 *   ?warn @user [reason]            ?warnings @user
 *   ?kick @user [reason]            ?ban @user [reason]
 *   ?mute @user [10m|2h|1d] [reason] ?unmute @user
 *   ?unban userID [reason]          ?clear amount
 *   ?purge @user amount             ?lock / ?unlock
 *   ?slowmode seconds              ?nick @user new name
 *   ?history @user                  ?case caseID
 *
 * Environment variables used:
 *   PREFIX, LOG_CHANNEL_ID, TRIAL_MODERATOR_ROLE_ID, MODERATOR_ROLE_ID,
 *   SENIOR_MODERATOR_ROLE_ID, SUPERVISOR_ROLE_ID, OWNER_ROLE_ID
 *   (optional) DATA_DIR: folder where moderation-data.json is stored
 */

const fs = require('fs');
const path = require('path');
const { EmbedBuilder } = require('discord.js');

/* ───────────────────────────── CONFIG ───────────────────────────── */

const DEFAULT_REASON = 'No reason provided';
const DEFAULT_MUTE_MS = 60 * 60 * 1000; // default mute duration when none is given: 1h
const MAX_MUTE_MS = 28 * 24 * 60 * 60 * 1000; // Discord limit: 28 days
const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, 'moderation-data.json');

// IDs of users who can never be sanctioned (warn/mute/kick/ban/nick), no
// matter the staff level of whoever runs the command.
const IMMUNE_USER_IDS = ['1356027898372559079'];

// Level of each staff role (higher number = more powerful)
const LEVEL_NAMES = { 1: 'Trial Moderator', 2: 'Moderator', 3: 'Senior Moderator', 4: 'Supervisor', 5: 'Owner' };

// Minimum level required per command — edit as you like
const MIN_LEVEL = {
  warn: 1, warnings: 1, history: 1, case: 1, mute: 1, unmute: 1,
  kick: 2, clear: 2, purge: 2, lock: 2, unlock: 2, slowmode: 2, nick: 2,
  ban: 3, unban: 3,
};

const getPrefix = () => process.env.PREFIX || '?';

function roleLevels() {
  return [
    [process.env.TRIAL_MODERATOR_ROLE_ID, 1],
    [process.env.MODERATOR_ROLE_ID, 2],
    [process.env.SENIOR_MODERATOR_ROLE_ID, 3],
    [process.env.SUPERVISOR_ROLE_ID, 4],
    [process.env.OWNER_ROLE_ID, 5],
  ]
    .map(([id, lvl]) => [(id || '').trim(), lvl])
    .filter(([id]) => id);
}

function getLevel(member) {
  if (!member) return 0;
  if (member.guild.ownerId === member.id) return 99; // the server owner always passes
  let level = 0;
  for (const [id, lvl] of roleLevels()) {
    if (member.roles.cache.has(id) && lvl > level) level = lvl;
  }
  return level;
}

/* ───────────────────────────── STOCKAGE ───────────────────────────── */

let db = { lastCase: 0, cases: [] };
try {
  db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch {
  /* first launch: file is created at the first sanction */
}

function saveDb() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[moderation] Could not save data :', e.message);
  }
}

function addCase({ guildId, type, userId, modId, reason, durationMs = null }) {
  const c = { id: ++db.lastCase, guildId, type, userId, modId, reason, durationMs, createdAt: Date.now() };
  db.cases.push(c);
  saveDb();
  return c;
}

/* ───────────────────────────── OUTILS ───────────────────────────── */

const TYPES = {
  warn: { label: 'Warning', emoji: '⚠️', color: 0xfee75c },
  mute: { label: 'Mute', emoji: '🔇', color: 0xe67e22 },
  unmute: { label: 'Unmute', emoji: '🔊', color: 0x57f287 },
  kick: { label: 'Kick', emoji: '👢', color: 0xed4245 },
  ban: { label: 'Ban', emoji: '🔨', color: 0xed4245 },
  unban: { label: 'Unban', emoji: '♻️', color: 0x57f287 },
};

const say = (message, content) => message.channel.send({ content, allowedMentions: { parse: [] } });
const err = (message, text) => say(message, `❌ ${text}`);
const usage = (message, text) => err(message, `Usage: \`${getPrefix()}${text}\``);
const ts = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;

function parseDuration(str) {
  const m = /^(\d+)\s*(s|m|h|d)$/i.exec(str || '');
  if (!m) return null;
  const mult = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2].toLowerCase()];
  return parseInt(m[1], 10) * mult;
}

function formatDuration(ms) {
  const d = Math.floor(ms / 864e5);
  const h = Math.floor((ms % 864e5) / 36e5);
  const m = Math.floor((ms % 36e5) / 6e4);
  const s = Math.floor((ms % 6e4) / 1e3);
  return [d && `${d}d`, h && `${h}h`, m && `${m}min`, s && `${s}s`].filter(Boolean).join(' ') || '0s';
}

const getReason = (parts) => parts.join(' ').trim().slice(0, 512) || DEFAULT_REASON;
const auditReason = (message, reason) => `${message.author.username} : ${reason}`.slice(0, 512);

async function resolveUser(message, token) {
  if (!token) return null;
  const id = token.replace(/[<@!>]/g, '');
  if (!/^\d{17,20}$/.test(id)) return null;
  return message.client.users.fetch(id).catch(() => null);
}

/**
 * Gets the command target and checks the hierarchy.
 * Returns { user, member } or null (after replying with the error).
 */
async function getTarget({ message, level }, token, { needMember = true, hierarchy = true } = {}) {
  const user = await resolveUser(message, token);
  if (!user) {
    await err(message, 'User not found. Mention them or give their ID.');
    return null;
  }
  if (IMMUNE_USER_IDS.includes(user.id)) {
    await err(message, 'This member is protected and cannot be sanctioned.');
    return null;
  }
  if (hierarchy) {
    if (user.id === message.author.id) {
      await err(message, "You can't target yourself.");
      return null;
    }
    if (user.id === message.client.user.id) {
      await err(message, "You can't target me with this command.");
      return null;
    }
  }
  const member = await message.guild.members.fetch(user.id).catch(() => null);
  if (member && hierarchy && getLevel(member) >= level) {
    await err(message, "You can't sanction this member (staff role equal to or higher than yours).");
    return null;
  }
  if (!member && needMember) {
    await err(message, "This member is not in the server.");
    return null;
  }
  return { user, member };
}

function caseEmbed(c, user = null) {
  const t = TYPES[c.type];
  const embed = new EmbedBuilder()
    .setColor(t.color)
    .setTitle(`${t.emoji} ${t.label} — Case #${c.id}`)
    .addFields(
      { name: 'Member', value: `<@${c.userId}>${user ? ` (${user.username})` : ''}\n\`${c.userId}\``, inline: true },
      { name: 'Moderator', value: `<@${c.modId}>`, inline: true },
    )
    .setTimestamp(c.createdAt);
  if (c.durationMs) embed.addFields({ name: 'Duration', value: formatDuration(c.durationMs), inline: true });
  embed.addFields({ name: 'Reason', value: c.reason.slice(0, 1024) });
  return embed;
}

async function sendLog(guild, payload) {
  const id = (process.env.LOG_CHANNEL_ID || '').trim();
  if (!id) return;
  const channel = await guild.channels.fetch(id).catch(() => null);
  if (channel && channel.isTextBased()) {
    await channel.send({ ...payload, allowedMentions: { parse: [] } }).catch(() => {});
  }
}

function logAction(message, title, description) {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(title)
    .setDescription(description)
    .addFields({ name: 'Moderator', value: `<@${message.author.id}>`, inline: true })
    .setTimestamp();
  return sendLog(message.guild, { embeds: [embed] });
}

async function dmUser(user, guild, type, reason, durationMs = null) {
  const t = TYPES[type];
  const embed = new EmbedBuilder()
    .setColor(t.color)
    .setTitle(`${t.emoji} ${t.label} — ${guild.name}`)
    .addFields({ name: 'Reason', value: reason.slice(0, 1024) })
    .setTimestamp();
  if (durationMs) embed.addFields({ name: 'Duration', value: formatDuration(durationMs) });
  await user.send({ embeds: [embed] }).catch(() => {}); // DMs closed: ignore
}

/** Saves the case, replies in the channel and sends it to the log channel. */
async function sanction(message, { type, user, reason, durationMs = null }) {
  const c = addCase({
    guildId: message.guild.id,
    type,
    userId: user.id,
    modId: message.author.id,
    reason,
    durationMs,
  });
  const embed = caseEmbed(c, user);
  await message.channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
  await sendLog(message.guild, { embeds: [embed] });
  return c;
}

function casesOf(guildId, userId) {
  return db.cases.filter((c) => c.guildId === guildId && c.userId === userId);
}

function lines(cases) {
  return cases
    .map((c) => `**#${c.id}** ${TYPES[c.type].emoji} ${TYPES[c.type].label} — ${ts(c.createdAt, 'd')} — ${c.reason.slice(0, 80)}`)
    .join('\n');
}

/* ───────────────────────────── COMMANDES ───────────────────────────── */

const commands = {};

commands.warn = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'warn @user [reason]');
  const t = await getTarget(ctx, args[0]);
  if (!t) return;
  const reason = getReason(args.slice(1));
  await dmUser(t.user, message.guild, 'warn', reason);
  await sanction(message, { type: 'warn', user: t.user, reason });
};

commands.warnings = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'warnings @user');
  const user = await resolveUser(message, args[0]);
  if (!user) return err(message, 'User not found.');
  const warns = casesOf(message.guild.id, user.id).filter((c) => c.type === 'warn');
  const embed = new EmbedBuilder()
    .setColor(TYPES.warn.color)
    .setTitle(`⚠️ Warnings de ${user.username} (${warns.length})`)
    .setDescription(warns.length ? lines(warns.slice(-15).reverse()) : 'No warnings.');
  await message.channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
};

commands.kick = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'kick @user [reason]');
  const t = await getTarget(ctx, args[0]);
  if (!t) return;
  if (!t.member.kickable) return err(message, "I can't kick this member (my role is too low or they are an admin).");
  const reason = getReason(args.slice(1));
  await dmUser(t.user, message.guild, 'kick', reason);
  await t.member.kick(auditReason(message, reason));
  await sanction(message, { type: 'kick', user: t.user, reason });
};

commands.ban = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'ban @user [reason]');
  const t = await getTarget(ctx, args[0], { needMember: false });
  if (!t) return;
  if (t.member && !t.member.bannable) return err(message, "I can't ban this member (my role is too low or they are an admin).");
  const reason = getReason(args.slice(1));
  if (t.member) await dmUser(t.user, message.guild, 'ban', reason);
  await message.guild.members.ban(t.user.id, { reason: auditReason(message, reason) });
  await sanction(message, { type: 'ban', user: t.user, reason });
};

commands.mute = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'mute @user [10m|2h|1d] [reason]');
  const t = await getTarget(ctx, args[0]);
  if (!t) return;

  let durationMs = parseDuration(args[1]);
  let reasonParts;
  if (durationMs !== null) {
    reasonParts = args.slice(2);
  } else {
    durationMs = DEFAULT_MUTE_MS;
    reasonParts = args.slice(1);
  }
  if (durationMs <= 0) return err(message, 'Duration must be greater than 0.');
  if (durationMs > MAX_MUTE_MS) return err(message, 'Maximum duration: 28 days (Discord limit).');
  if (!t.member.moderatable) return err(message, "I can't mute this member (my role is too low or they are an admin).");

  const reason = getReason(reasonParts);
  await dmUser(t.user, message.guild, 'mute', reason, durationMs);
  await t.member.timeout(durationMs, auditReason(message, reason));
  await sanction(message, { type: 'mute', user: t.user, reason, durationMs });
};

commands.unmute = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'unmute @user');
  const t = await getTarget(ctx, args[0]);
  if (!t) return;
  if (!t.member.isCommunicationDisabled()) return err(message, "This member is not muted.");
  const reason = getReason(args.slice(1));
  await t.member.timeout(null, auditReason(message, reason));
  await sanction(message, { type: 'unmute', user: t.user, reason });
};

commands.unban = async (ctx) => {
  const { message, args } = ctx;
  const id = (args[0] || '').replace(/\D/g, '');
  if (!/^\d{17,20}$/.test(id)) return usage(message, 'unban userID [reason]');
  const ban = await message.guild.bans.fetch(id).catch(() => null);
  if (!ban) return err(message, "This ID is not banned.");
  const reason = getReason(args.slice(1));
  await message.guild.members.unban(id, auditReason(message, reason));
  await sanction(message, { type: 'unban', user: ban.user, reason });
};

commands.clear = async (ctx) => {
  const { message, args } = ctx;
  const amount = parseInt(args[0], 10);
  if (!Number.isInteger(amount) || amount < 1 || amount > 100) return usage(message, 'clear amount (1-100)');
  await message.delete().catch(() => {});
  const deleted = await message.channel.bulkDelete(amount, true); // true = skip messages older than 14 days
  const info = await say(message, `🧹 ${deleted.size} message(s) deleted.`);
  setTimeout(() => info.delete().catch(() => {}), 5000);
  await logAction(message, '🧹 Clear', `${deleted.size} message(s) deleted in <#${message.channel.id}>.`);
};

commands.purge = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0] || !args[1]) return usage(message, 'purge @user amount');
  const amount = parseInt(args[1], 10);
  if (!Number.isInteger(amount) || amount < 1 || amount > 100) return usage(message, 'purge @user amount (1-100)');
  const t = await getTarget(ctx, args[0], { needMember: false, hierarchy: false });
  if (!t) return;

  await message.delete().catch(() => {});
  // Scan up to 500 recent messages looking for the user's messages
  const found = [];
  let before;
  for (let i = 0; i < 5 && found.length < amount; i++) {
    const batch = await message.channel.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    before = batch.last().id;
    found.push(...batch.filter((m) => m.author.id === t.user.id).values());
  }
  const deleted = await message.channel.bulkDelete(found.slice(0, amount), true);
  const info = await say(message, `🧹 ${deleted.size} message(s) from **${t.user.username}** deleted.`);
  setTimeout(() => info.delete().catch(() => {}), 5000);
  await logAction(message, '🧹 Purge', `${deleted.size} message(s) from <@${t.user.id}> deleted in <#${message.channel.id}>.`);
};

commands.lock = async ({ message }) => {
  const ch = message.channel;
  if (!ch.permissionOverwrites) return err(message, "Can't lock this type of channel.");
  await ch.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: false }, { reason: auditReason(message, 'lock') });
  await say(message, '🔒 Channel locked.');
  await logAction(message, '🔒 Lock', `<#${ch.id}> has been locked.`);
};

commands.unlock = async ({ message }) => {
  const ch = message.channel;
  if (!ch.permissionOverwrites) return err(message, "Can't unlock this type of channel.");
  await ch.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: null }, { reason: auditReason(message, 'unlock') });
  await say(message, '🔓 Channel unlocked.');
  await logAction(message, '🔓 Unlock', `<#${ch.id}> has been unlocked.`);
};

commands.slowmode = async ({ message, args }) => {
  const seconds = parseInt(args[0], 10);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 21600) {
    return usage(message, 'slowmode seconds (0 = disable, max 21600)');
  }
  await message.channel.setRateLimitPerUser(seconds, auditReason(message, 'slowmode'));
  await say(message, seconds === 0 ? '⏱️ Slowmode disabled.' : `⏱️ Slowmode set to **${seconds}s**.`);
  await logAction(message, '⏱️ Slowmode', `<#${message.channel.id}> : ${seconds === 0 ? 'disabled' : `${seconds}s`}.`);
};

commands.nick = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'nick @user new name');
  const t = await getTarget(ctx, args[0]);
  if (!t) return;
  const newNick = args.slice(1).join(' ').trim();
  if (!newNick) return usage(message, 'nick @user new name (or "reset")');
  if (newNick.length > 32) return err(message, 'A nickname is 32 characters max.');
  if (!t.member.manageable) return err(message, "I can't change this member's nickname.");
  const old = t.member.displayName;
  const value = newNick.toLowerCase() === 'reset' ? null : newNick;
  await t.member.setNickname(value, auditReason(message, 'nick'));
  await say(message, `✏️ Nickname of **${t.user.username}** : \`${old}\` → \`${value ?? t.user.username}\``);
  await logAction(message, '✏️ Nick', `<@${t.user.id}> : \`${old}\` → \`${value ?? 'reset'}\``);
};

commands.history = async (ctx) => {
  const { message, args } = ctx;
  if (!args[0]) return usage(message, 'history @user');
  const user = await resolveUser(message, args[0]);
  if (!user) return err(message, 'User not found.');
  const all = casesOf(message.guild.id, user.id);
  const count = (type) => all.filter((c) => c.type === type).length;
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`📜 History of ${user.username} (${all.length} case${all.length > 1 ? 's' : ''})`)
    .setDescription(all.length ? lines(all.slice(-15).reverse()) : 'No sanctions.')
    .setFooter({
      text: `Warns : ${count('warn')} • Mutes : ${count('mute')} • Kicks : ${count('kick')} • Bans : ${count('ban')}`,
    });
  await message.channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
};

commands.case = async ({ message, args }) => {
  const id = parseInt((args[0] || '').replace('#', ''), 10);
  if (!Number.isInteger(id)) return usage(message, 'case caseID');
  const c = db.cases.find((x) => x.id === id && x.guildId === message.guild.id);
  if (!c) return err(message, `Case #${id} not found.`);
  const user = await message.client.users.fetch(c.userId).catch(() => null);
  await message.channel.send({ embeds: [caseEmbed(c, user)], allowedMentions: { parse: [] } });
};

commands.help = async ({ message }) => {
  const p = getPrefix();
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('🛡️ Moderation Commands')
    .setDescription('Only configured staff roles can use these commands.')
    .addFields(
      {
        name: `${LEVEL_NAMES[1]}+`,
        value: [
          `\`${p}warn @user [reason]\``, `\`${p}warnings @user\``,
          `\`${p}mute @user [10m|2h|1d] [reason]\``, `\`${p}unmute @user\``,
          `\`${p}history @user\``, `\`${p}case caseID\``,
        ].join('\n'),
      },
      {
        name: `${LEVEL_NAMES[2]}+`,
        value: [
          `\`${p}kick @user [reason]\``, `\`${p}clear amount\``, `\`${p}purge @user amount\``,
          `\`${p}lock\` \`${p}unlock\``, `\`${p}slowmode seconds\``, `\`${p}nick @user new name\``,
        ].join('\n'),
      },
      {
        name: `${LEVEL_NAMES[3]}+`,
        value: [`\`${p}ban @user [reason]\``, `\`${p}unban userID [reason]\``].join('\n'),
      },
    );
  await message.channel.send({ embeds: [embed] });
};

/* ───────────────────────────── ENTRY ───────────────────────────── */

/**
 * Call at the start of your messageCreate event.
 * Returns true if the message was a moderation command (already handled).
 */
async function handleModeration(message) {
  if (!message.guild || message.author.bot) return false;
  const prefix = getPrefix();
  if (!message.content.startsWith(prefix)) return false;

  const args = message.content.slice(prefix.length).trim().split(/\s+/);
  const name = (args.shift() || '').toLowerCase();
  const run = commands[name];
  if (!run) return false; // not a moderation command → your other commands take over

  if (name === 'help') {
    await run({ message, args, level: 0 });
    return true;
  }

  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  const level = getLevel(member);
  if (level === 0) {
    await err(message, "You don't have permission to use moderation commands.");
    return true;
  }
  const required = MIN_LEVEL[name] ?? 1;
  if (level < required) {
    await err(message, `This command requires the **${LEVEL_NAMES[required]}** role or higher.`);
    return true;
  }

  try {
    await run({ message, args, level });
  } catch (e) {
    console.error(`[moderation] ${prefix}${name} :`, e);
    const text = e.code === 50013 ? "I'm missing permissions to do that (check my permissions and my role position)." : `Error: ${e.message}`;
    await err(message, text).catch(() => {});
  }
  return true;
}

module.exports = { handleModeration };
