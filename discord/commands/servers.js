/*
 * File: servers.js
 * Project: valhalla-updater
 * File Created: Thursday, 13th June 2024 3:52:51 pm
 * Author: flaasz
 * -----
 * Last Modified: Thursday, 13th June 2024 4:28:21 pm
 * Modified By: flaasz
 * -----
 * Copyright 2024 flaasz
 */


const { SlashCommandBuilder } = require('discord.js');
const yggdrasil = require('../../modules/yggdrasil');
const { generateServerEmbed } = require('../../modules/liveEmbedManager');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('servers')
        .setDescription('Shows online servers!'),
    async execute(interaction) {
        // same embed as the live one: it splits a version group over Discord's 1024 char field cap
        const embed = generateServerEmbed(await yggdrasil.getServers());
        return interaction.reply({ embeds: [embed] });
    },
};
