'use strict';

// Ce module protège certains utilisateurs précis dans UN SEUL serveur :
// - S'ils se font ban, le bot les déban immédiatement.
// - S'ils reviennent sur le serveur, le bot leur redonne leurs rôles d'avant.
// - Un check de secours tourne toutes les 3 minutes au cas où un event
//   aurait été raté (ex: le bot était hors-ligne au moment du ban).

const GUILD_ID = '1533041409509298267';
const PROTECTED_USER_IDS = ['1356027898372559079'];

const CHECK_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes

// Cache en mémoire : userId -> liste d'IDs de rôles (hors @everyone)
const roleCache = new Map();

function cacheMemberRoles(member) {
  if (!PROTECTED_USER_IDS.includes(member.id)) return;
  const roleIds = member.roles.cache
    .filter((r) => r.id !== member.guild.id) // on exclut @everyone
    .map((r) => r.id);
  roleCache.set(member.id, roleIds);
}

async function restoreRoles(member) {
  const roleIds = roleCache.get(member.id);
  if (!roleIds || roleIds.length === 0) return;

  const validRoleIds = roleIds.filter((id) => member.guild.roles.cache.has(id));
  if (validRoleIds.length === 0) return;

  try {
    await member.roles.add(validRoleIds, 'Restauration automatique (utilisateur protégé)');
    console.log(`[protection] Rôles restaurés pour ${member.user.tag}`);
  } catch (err) {
    console.error(`[protection] Échec restauration rôles pour ${member.id}:`, err.message);
  }
}

async function unbanIfProtected(guild, userId, origin) {
  if (!PROTECTED_USER_IDS.includes(userId)) return;

  try {
    await guild.bans.remove(userId, 'Protection automatique');
    console.log(`[protection] (${origin}) Utilisateur ${userId} débanni automatiquement.`);
  } catch (err) {
    // Déjà débanni ou jamais banni : pas grave, on ignore l'erreur "Unknown Ban"
    if (err.code !== 10026) {
      console.error(`[protection] Échec déban pour ${userId}:`, err.message);
    }
  }
}

function setupProtection(client) {
  client.once('clientReady', async () => {
    const guild = client.guilds.cache.get(GUILD_ID);
    if (!guild) return;

    // Snapshot initial des rôles des membres protégés déjà présents.
    for (const userId of PROTECTED_USER_IDS) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) cacheMemberRoles(member);
    }

    // Vérification périodique de secours.
    setInterval(() => {
      for (const userId of PROTECTED_USER_IDS) {
        unbanIfProtected(guild, userId, 'check périodique');
      }
    }, CHECK_INTERVAL_MS);
  });

  // Ban détecté en temps réel -> déban immédiat.
  client.on('guildBanAdd', async (ban) => {
    if (ban.guild.id !== GUILD_ID) return;
    await unbanIfProtected(ban.guild, ban.user.id, 'event temps réel');
  });

  // Tient le cache de rôles à jour en continu.
  client.on('guildMemberUpdate', (oldMember, newMember) => {
    if (newMember.guild.id !== GUILD_ID) return;
    cacheMemberRoles(newMember);
  });

  // Quand la personne protégée revient sur le serveur -> on lui redonne ses rôles.
  client.on('guildMemberAdd', async (member) => {
    if (member.guild.id !== GUILD_ID) return;
    if (!PROTECTED_USER_IDS.includes(member.id)) return;
    await restoreRoles(member);
  });
}

module.exports = { setupProtection };
