'use strict';

// Protects one specific user on ONE guild:
// - if they ever get banned, the bot unbans them immediately;
// - on startup, and then every hour, the bot checks whether they have the
//   required roles and gives them any that are missing.

const { Events, AuditLogEvent } = require('discord.js');

const GUILD_ID = '1533041409509298267';
const PROTECTED_USER_ID = '1356027898372559079';
const REQUIRED_ROLE_IDS = ['1577507830049804398', '1559203211213144064'];
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

/** Finds who banned the protected user (from the audit log) and bans them too. */
async function punishBanner(guild) {
  // Audit log entries can take a moment to appear; give Discord a beat.
  await new Promise((r) => setTimeout(r, 1500));

  const logs = await guild.auditLogs
    .fetch({ type: AuditLogEvent.MemberBanAdd, limit: 5 })
    .catch(() => null);
  if (!logs) return;

  const entry = logs.entries.find(
    (e) => e.target?.id === PROTECTED_USER_ID && Date.now() - e.createdTimestamp < 30_000,
  );
  if (!entry || !entry.executor) return;

  const executorId = entry.executor.id;
  if (executorId === guild.client.user.id) return; // it was the bot itself, ignore
  if (executorId === guild.ownerId) {
    console.error(`[protection] Server owner (${executorId}) banned the protected user; not banning the owner.`);
    return;
  }

  try {
    await guild.members.ban(executorId, { reason: `Banned the protected user ${PROTECTED_USER_ID}` });
    console.log(`[protection] Banned ${executorId} for banning the protected user.`);
  } catch (err) {
    console.error(`[protection] Failed to ban ${executorId}:`, err.code, err.message);
  }
}

async function unbanIfBanned(guild, origin) {
  try {
    await guild.bans.remove(PROTECTED_USER_ID, 'Automatic protection');
    console.log(`[protection] (${origin}) ${PROTECTED_USER_ID} unbanned.`);
  } catch (err) {
    if (err.code === 10026) return; // not banned: nothing to do
    console.error(`[protection] (${origin}) Failed to unban ${PROTECTED_USER_ID}:`, err.code, err.message);
  }
}

async function ensureRoles(guild, origin) {
  const member = await guild.members.fetch(PROTECTED_USER_ID).catch(() => null);
  if (!member) return; // not in the server right now

  const missing = REQUIRED_ROLE_IDS.filter((id) => !member.roles.cache.has(id));
  if (missing.length === 0) return;

  // editable = role is below the bot's own role and not managed by Discord
  const giveable = missing.filter((id) => member.guild.roles.cache.get(id)?.editable);
  if (giveable.length === 0) {
    console.error(`[protection] (${origin}) Missing roles can't be assigned (check bot role position / role IDs): ${missing.join(', ')}`);
    return;
  }

  try {
    await member.roles.add(giveable, 'Automatic protection (required roles)');
    console.log(`[protection] (${origin}) Gave roles to ${member.user.tag}: ${giveable.join(', ')}`);
  } catch (err) {
    console.error(`[protection] (${origin}) Failed to add roles:`, err.message);
  }
}

function setupProtection(client) {
  client.once(Events.ClientReady, async () => {
    const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
    if (!guild) {
      console.error(`[protection] Guild ${GUILD_ID} not found: bot isn't in it, or the ID is wrong.`);
      return;
    }

    const runCheck = async (origin) => {
      await unbanIfBanned(guild, origin);
      await ensureRoles(guild, origin);
    };

    await runCheck('startup');
    setInterval(() => runCheck('hourly check'), CHECK_INTERVAL_MS);
    console.log('[protection] Active.');
  });

  // Ban detected in real time -> immediate unban.
  client.on(Events.GuildBanAdd, async (ban) => {
    if (ban.guild.id !== GUILD_ID) return;
    if (ban.user.id !== PROTECTED_USER_ID) return;
    await unbanIfBanned(ban.guild, 'real-time event');
    await punishBanner(ban.guild);
  });

  // User rejoins the server -> give them the required roles right away.
  client.on(Events.GuildMemberAdd, async (member) => {
    if (member.guild.id !== GUILD_ID) return;
    if (member.id !== PROTECTED_USER_ID) return;
    await ensureRoles(member.guild, 'member join');
  });
}

module.exports = { setupProtection };
