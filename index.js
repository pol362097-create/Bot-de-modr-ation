'use strict';
const http = require('http');
const { Client, GatewayIntentBits } = require('discord.js');
const { handleModeration } = require('./moderation');

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// Faux port pour Render
http.createServer((req, res) => res.end('Bot en ligne')).listen(process.env.PORT || 3000);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

client.once('clientReady', () => console.log(`Connecté : ${client.user.tag}`));

client.on('messageCreate', async (message) => {
  if (await handleModeration(message)) return;
  if (message.author.bot || !message.guild) return;

  const prefix = process.env.PREFIX || '?';
  if (!message.content.startsWith(prefix)) return;
  const [cmd] = message.content.slice(prefix.length).trim().split(/\s+/);

  // 3 fun commands (remplace par les tiennes)
  switch (cmd.toLowerCase()) {
    case 'ping':
      return message.reply('🏓 Pong !');
    case 'coinflip':
      return message.reply(Math.random() < 0.5 ? '🪙 Pile !' : '🪙 Face !');
    case 'dice':
      return message.reply(`🎲 Tu as fait **${Math.floor(Math.random() * 6) + 1}**`);
  }
});

client.login(process.env.DISCORD_TOKEN).catch((e) => console.error('Login impossible :', e.message));
