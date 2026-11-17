import 'dotenv/config';
import { Client, ClientUser, GatewayIntentBits, Routes } from 'discord.js';
import { installLogo } from './logo.js';

/**
 * Клиент Discord для разовых служебных скриптов на сервере (починить карточку, переназначить жалобу).
 * Работает только через REST, без подключения к шлюзу: запущенного бота останавливать не нужно.
 * Герб ставится так же, как в боте, — иначе при правке карточки он оказывается отдельной картинкой.
 */
export async function scriptClient() {
  installLogo();
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.token = process.env.DISCORD_TOKEN;
  client.rest.setToken(process.env.DISCORD_TOKEN);
  // без шлюза ни бот, ни серверы не загружены: себя берём по REST, каналы серверов — без проверки сервера
  client.user = new ClientUser(client, await client.rest.get(Routes.user()));
  const fetch = client.channels.fetch.bind(client.channels);
  client.channels.fetch = (id, opts = {}) => fetch(id, { allowUnknownGuild: true, ...opts });
  return client;
}
