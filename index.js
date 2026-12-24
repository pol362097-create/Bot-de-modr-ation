'use strict';
const http = require('http');
const { Client, GatewayIntentBits } = require('discord.js');
const { handleModeration } = require('./moderation');
const { setupProtection } = require('./protection');

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// Fake port for Render
http.createServer((req, res) => res.end('Bot online')).listen(process.env.PORT || 3000);

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,    // nécessaire pour voir les rôles/membres (protection)
    GatewayIntentBits.GuildModeration, // nécessaire pour détecter les bans en temps réel (protection)
  ],
});

client.once('clientReady', () => console.log(`Logged in as ${client.user.tag}`));

// Active le système d'immunité (auto-déban + restauration des rôles).
setupProtection(client);

client.on('messageCreate', async (message) => {
  if (await handleModeration(message)) return;
  if (message.author.bot || !message.guild) return;

  const prefix = process.env.PREFIX || '?';
  if (!message.content.startsWith(prefix)) return;
  const [cmd] = message.content.slice(prefix.length).trim().split(/\s+/);

  // 3 fun commands (replace with yours)
  switch (cmd.toLowerCase()) {
    case 'ping':
      return message.reply('🏓 Pong!');
    case 'coinflip':
      return message.reply(Math.random() < 0.5 ? '🪙 Heads!' : '🪙 Tails!');
    case 'dice':
      return message.reply(`🎲 You rolled **${Math.floor(Math.random() * 6) + 1}**`);
  }
});

client.login(process.env.DISCORD_TOKEN).catch((e) => console.error('Login failed:', e.message));
