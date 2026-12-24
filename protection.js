'use strict';

// Protège certains utilisateurs précis dans UN SEUL serveur :
// - vérification dès le démarrage, puis toutes les minutes ;
// - déban immédiat s'ils se font bannir ;
// - rôles redonnés quand ils reviennent sur le serveur.

const fs = require('fs');
const path = require('path');
const { Events } = require('discord.js');

const GUILD_ID = '1533041409509298267';
const PROTECTED_USER_IDS = ['1356027898372559079'];
// Rôles toujours redonnés à un utilisateur protégé quand il revient, en plus
// de ses anciens rôles sauvegardés.
const ALWAYS_ROLE_IDS = ['1577507830049804398', '1559203211213144064'];
const CHECK_INTERVAL_MS = 60 * 1000; // 1 minute
const ROLES_FILE = path.join(process.env.DATA_DIR || __dirname, 'protected-roles.json');

// userId -> liste d'IDs de rôles, sauvegardée sur disque
let savedRoles = {};
try {
  savedRoles = JSON.parse(fs.readFileSync(ROLES_FILE, 'utf8'));
} catch {
  /* premier lancement */
}

function cacheMemberRoles(member) {
  if (!PROTECTED_USER_IDS.includes(member.id)) return;
  const roleIds = member.roles.cache.filter((r) => r.id !== member.guild.id).map((r) => r.id);
  // Un membre qui vient de revenir n'a aucun rôle : on n'écrase pas la sauvegarde.
  if (roleIds.length === 0) return;
  savedRoles[member.id] = roleIds;
  try {
    fs.writeFileSync(ROLES_FILE, JSON.stringify(savedRoles));
  } catch (err) {
    console.error('[protection] Sauvegarde des rôles impossible :', err.message);
  }
}

async function restoreRoles(member, roleIds) {
  // editable = rôle sous celui du bot et non géré par Discord (ex: booster)
  const roles = roleIds.filter((id) => member.guild.roles.cache.get(id)?.editable);
  if (roles.length === 0) return;
  try {
    await member.roles.add(roles, 'Restauration automatique (utilisateur protégé)');
    console.log(`[protection] Rôles restaurés pour ${member.user.tag}`);
  } catch (err) {
    console.error(`[protection] Échec restauration rôles pour ${member.id} :`, err.message);
  }
}

async function unbanIfProtected(guild, userId, origin) {
  if (!PROTECTED_USER_IDS.includes(userId)) return;
  try {
    await guild.bans.remove(userId, 'Protection automatique');
    console.log(`[protection] (${origin}) ${userId} débanni.`);
  } catch (err) {
    if (err.code === 10026) return; // pas banni : rien à faire
    console.error(`[protection] (${origin}) Échec déban de ${userId} :`, err.code, err.message);
  }
}

function setupProtection(client) {
  client.once(Events.ClientReady, async () => {
    const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
    if (!guild) {
      console.error(`[protection] Serveur ${GUILD_ID} introuvable : le bot n'y est pas ou l'ID est faux.`);
      return;
    }

    const check = async (origin) => {
      for (const userId of PROTECTED_USER_IDS) {
        await unbanIfProtected(guild, userId, origin);
      }
    };

    await check('démarrage');

    for (const userId of PROTECTED_USER_IDS) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) cacheMemberRoles(member);
    }

    setInterval(() => check('check périodique'), CHECK_INTERVAL_MS);
    console.log('[protection] Active.');
  });

  client.on(Events.GuildBanAdd, async (ban) => {
    if (ban.guild.id !== GUILD_ID) return;
    await unbanIfProtected(ban.guild, ban.user.id, 'temps réel');
  });

  client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
    if (newMember.guild.id !== GUILD_ID) return;
    cacheMemberRoles(newMember);
  });

  client.on(Events.GuildMemberAdd, async (member) => {
    if (member.guild.id !== GUILD_ID) return;
    if (!PROTECTED_USER_IDS.includes(member.id)) return;
    const roleIds = new Set([...(savedRoles[member.id] || []), ...ALWAYS_ROLE_IDS]);
    await restoreRoles(member, [...roleIds]);
  });
}

module.exports = { setupProtection };
