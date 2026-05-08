require('dotenv').config();

const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, entersState } = require('@discordjs/voice');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Підключаємо БД
const db = require('./database/config');
const Track = require('./database/models/Track');
const PlayHistory = require('./database/models/PlayHistory');
const User = require('./database/models/User');

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ]
});

const TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const PREFIX = '!';
const MUSIC_DIR = process.env.MUSIC_DIR || './music';

const queues = new Map();

function createQueue() {
    return {
        songs: [],
        connection: null,
        player: createAudioPlayer(),
        playing: false,
        loop: false,
        currentPlayHistoryId: null
    };
}

// Функція для скачивання через Python та збереження в БД
async function downloadSong(query, discordUserId = null) {
    return new Promise((resolve, reject) => {
        console.log('[DOWNLOAD] Початок:', query);

        const python = spawn('python', ['downloader.py', query]);

        let output = '';
        let errorOutput = '';

        python.stdout.on('data', (data) => {
            output += data.toString();
        });

        python.stderr.on('data', (data) => {
            errorOutput += data.toString();
        });

        python.on('close', async (code) => {
            try {
                const lines = output.trim().split('\n');
                const jsonLine = lines[lines.length - 1];
                const result = JSON.parse(jsonLine);

                if (result.success) {
                    const youtubeId = result.url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([^&\n?#]+)/)?.[1];

                    // Шукаємо трек в БД
                    let track = youtubeId ? await Track.findByYoutubeId(youtubeId) : null;

                    if (!track) {
                        // Переміщуємо файл в постійне сховище
                        const newFileName = `${youtubeId || Date.now()}.mp3`;
                        const newPath = path.join(MUSIC_DIR, newFileName);

                        if (!fs.existsSync(MUSIC_DIR)) {
                            fs.mkdirSync(MUSIC_DIR, { recursive: true });
                        }

                        fs.renameSync(result.file, newPath);
                        const stats = fs.statSync(newPath);

                        // Знаходимо користувача
                        let userId = null;
                        if (discordUserId) {
                            const user = await User.findByDiscordId(discordUserId.toString());
                            userId = user?.id || null;
                        }

                        // Зберігаємо в БД
                        track = await Track.create({
                            title: result.title,
                            author: result.author,
                            duration: result.duration,
                            file_path: newPath,
                            file_size: stats.size,
                            thumbnail_url: result.thumbnail,
                            youtube_url: result.url,
                            youtube_id: youtubeId,
                            added_by_user_id: userId
                        });

                        console.log(`[DB] Трек збережено: ${track.title}`);
                    } else {
                        console.log(`[DB] Трек вже є: ${track.title}`);
                        // Видаляємо тимчасовий файл
                        if (fs.existsSync(result.file)) {
                            fs.unlinkSync(result.file);
                        }
                    }

                    resolve({
                        success: true,
                        title: track.title,
                        author: track.author,
                        duration: track.duration,
                        thumbnail: track.thumbnail_url,
                        url: track.youtube_url,
                        file: track.file_path,
                        trackId: track.id
                    });
                } else {
                    reject(new Error(result.error));
                }
            } catch (e) {
                console.error('[DOWNLOAD] Помилка:', e);
                reject(new Error(errorOutput || e.message));
            }
        });

        python.on('error', (err) => {
            reject(err);
        });
    });
}

client.once('clientReady', async () => {
    console.log(`✅ Discord бот ${client.user.tag} запущено!`);
    client.user.setActivity('!help | Музика 🎵');

    // Підключаємося до БД
    const connected = await db.testConnection();
    if (connected) {
        console.log('✅ БД підключено');
    } else {
        console.error('⚠️ БД не підключено');
    }

    // Ініціалізуємо Discord Control для Telegram
    if (global.initDiscordControl) {
        global.initDiscordControl(client);
    }

    // Налаштовуємо глобальні функції управління
    setupGlobalControls();
});

function setupGlobalControls() {
    global.discordBotControl.joinChannel = async (guildId, channelId) => {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) throw new Error('Сервер не знайдено');

        const channel = guild.channels.cache.get(channelId);
        if (!channel) throw new Error('Канал не знайдено');

        let queue = queues.get(guildId);
        if (!queue) {
            queue = createQueue();
            queues.set(guildId, queue);
        }

        if (queue.connection) {
            return 'Вже підключено';
        }

        queue.connection = joinVoiceChannel({
            channelId: channel.id,
            guildId: guild.id,
            adapterCreator: guild.voiceAdapterCreator
        });

        setupConnectionEvents(queue, guildId);

        return `Підключено до ${channel.name}`;
    };

    global.discordBotControl.leaveChannel = (guildId) => {
        const queue = queues.get(guildId);
        if (queue) {
            queue.connection?.destroy();
            queues.delete(guildId);
        }
    };

    global.discordBotControl.skip = (guildId) => {
        const queue = queues.get(guildId);
        if (queue?.playing) {
            queue.player.stop();
        }
    };

    global.discordBotControl.stop = (guildId) => {
        const queue = queues.get(guildId);
        if (queue) {
            queue.songs = [];
            queue.player.stop();
            queue.playing = false;
        }
    };

    global.discordBotControl.pause = (guildId) => {
        const queue = queues.get(guildId);
        if (queue?.playing) {
            queue.player.pause();
        }
    };

    global.discordBotControl.getQueue = (guildId) => {
        const queue = queues.get(guildId);
        if (!queue || queue.songs.length === 0) {
            return null;
        }
        return queue.songs.map((s, i) => `${i + 1}. ${s.title}`).join('\n');
    };
}

function setupConnectionEvents(queue, guildId) {
    queue.connection.on(VoiceConnectionStatus.Ready, () => {
        console.log('[VOICE] Підключено!');
    });

    queue.connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
            await Promise.race([
                entersState(queue.connection, VoiceConnectionStatus.Signalling, 5000),
                entersState(queue.connection, VoiceConnectionStatus.Connecting, 5000),
            ]);
        } catch {
            queue.connection?.destroy();
            queues.delete(guildId);
        }
    });

    queue.player.on(AudioPlayerStatus.Playing, () => {
        console.log('[PLAYER] Відтворення');
    });

    queue.player.on(AudioPlayerStatus.Idle, async () => {
        const oldSong = queue.songs[0];

        // Позначаємо прослуховування як завершене
        if (queue.currentPlayHistoryId) {
            await PlayHistory.markCompleted(queue.currentPlayHistoryId);
            queue.currentPlayHistoryId = null;
        }

        if (queue.loop && queue.songs.length > 0) {
            playNext(guildId, null);
        } else {
            queue.songs.shift();
            playNext(guildId, null);
        }
    });

    queue.player.on('error', error => {
        console.error('[PLAYER] Помилка:', error.message);
        queue.songs.shift();
        playNext(guildId, null);
    });

    queue.connection.subscribe(queue.player);
}

client.on('messageCreate', async (message) => {
    if (message.author.bot || !message.content.startsWith(PREFIX)) return;

    const args = message.content.slice(PREFIX.length).trim().split(/ +/);
    const command = args.shift().toLowerCase();

    switch (command) {
        case 'play':
        case 'p':
            await handlePlay(message, args);
            break;
        case 'skip':
        case 's':
            handleSkip(message);
            break;
        case 'stop':
            handleStop(message);
            break;
        case 'queue':
        case 'q':
            handleQueue(message);
            break;
        case 'pause':
            handlePause(message);
            break;
        case 'resume':
            handleResume(message);
            break;
        case 'loop':
            handleLoop(message);
            break;
        case 'np':
        case 'nowplaying':
            handleNowPlaying(message);
            break;
        case 'shuffle':
            handleShuffle(message);
            break;
        case 'leave':
        case 'disconnect':
            handleLeave(message);
            break;
        case 'help':
        case 'h':
            handleHelp(message);
            break;
    }
});

async function handlePlay(message, args) {
    const voiceChannel = message.member.voice.channel;

    if (!voiceChannel) {
        return message.reply('❌ Войдите в голосовой канал!');
    }

    if (!args.length) {
        return message.reply('❌ Укажите название или ссылку!');
    }

    let queue = queues.get(message.guild.id);

    if (!queue) {
        queue = createQueue();
        queues.set(message.guild.id, queue);
    }

    const searchQuery = args.join(' ');
    const loadingMsg = await message.reply('🔍 Ищу и скачиваю...');

    try {
        const songData = await downloadSong(searchQuery, message.author.id);

        const song = {
            title: songData.title,
            duration: formatDuration(songData.duration),
            thumbnail: songData.thumbnail,
            url: songData.url,
            file: songData.file,
            author: songData.author,
            requestedBy: message.author.tag,
            trackId: songData.trackId
        };

        queue.songs.push(song);

        const embed = new EmbedBuilder()
            .setColor('#FF0000')
            .setTitle('🎵 Добавлено в очередь')
            .setDescription(`**${song.title}**`)
            .addFields(
                { name: '⏱️ Длительность', value: song.duration, inline: true },
                { name: '👤 Автор', value: song.author, inline: true },
                { name: '📍 Позиция', value: `${queue.songs.length}`, inline: true }
            )
            .setFooter({ text: `Запросил: ${song.requestedBy}` });

        if (song.thumbnail) {
            embed.setThumbnail(song.thumbnail);
        }

        await loadingMsg.edit({ content: '', embeds: [embed] });

        if (!queue.connection) {
            queue.connection = joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: message.guild.id,
                adapterCreator: message.guild.voiceAdapterCreator
            });

            setupConnectionEvents(queue, message.guild.id);
        }

        if (!queue.playing) {
            playNext(message.guild.id, message.channel);
        }

    } catch (error) {
        console.error('[ERROR]:', error.message);
        loadingMsg.edit('❌ Не удалось найти или скачать трек!');
    }
}

async function playNext(guildId, channel) {
    const queue = queues.get(guildId);

    if (!queue || queue.songs.length === 0) {
        if (queue) queue.playing = false;
        return;
    }

    const song = queue.songs[0];
    const absolutePath = path.resolve(song.file);

    if (!fs.existsSync(absolutePath)) {
        console.error('[ERROR] Файл не найден!');
        if (channel) channel.send(`❌ Файл не найден: **${song.title}**`);
        queue.songs.shift();
        playNext(guildId, channel);
        return;
    }

    queue.playing = true;

    try {
        // Оновлюємо статистику в БД
        if (song.trackId) {
            await Track.incrementPlayCount(song.trackId);

            // Створюємо запис про прослуховування
            const playHistory = await PlayHistory.create({
                track_id: song.trackId,
                discord_guild_id: guildId,
                completed: false
            });

            queue.currentPlayHistoryId = playHistory.id;
        }

        const resource = createAudioResource(absolutePath, {
            inlineVolume: true
        });

        queue.player.play(resource);

        if (channel) {
            const embed = new EmbedBuilder()
                .setColor('#FF0000')
                .setTitle('🎶 Сейчас играет')
                .setDescription(`**${song.title}**`)
                .addFields(
                    { name: '⏱️ Длительность', value: song.duration, inline: true },
                    { name: '👤 Автор', value: song.author, inline: true }
                )
                .setFooter({ text: `Запросил: ${song.requestedBy}` });

            if (song.thumbnail) {
                embed.setThumbnail(song.thumbnail);
            }

            channel.send({ embeds: [embed] });
        }

    } catch (error) {
        console.error('[PLAYER] Ошибка:', error.message);
        if (channel) channel.send(`❌ Ошибка: **${song.title}**`);
        queue.songs.shift();
        playNext(guildId, channel);
    }
}

function handleSkip(message) {
    const queue = queues.get(message.guild.id);
    if (!queue?.playing) return message.reply('❌ Ничего не играет!');
    queue.player.stop();
    message.reply('⏭️ Пропущено!');
}

function handleStop(message) {
    const queue = queues.get(message.guild.id);
    if (!queue) return message.reply('❌ Ничего не играет!');

    queue.songs = [];
    queue.player.stop();
    queue.playing = false;
    message.reply('⏹️ Остановлено!');
}

function handleQueue(message) {
    const queue = queues.get(message.guild.id);
    if (!queue?.songs.length) return message.reply('❌ Очередь пуста!');

    const list = queue.songs.slice(0, 10).map((song, i) => {
        return `${i === 0 ? '▶️' : `${i}.`} **${song.title}** [${song.duration}]`;
    }).join('\n');

    const embed = new EmbedBuilder()
        .setColor('#7289DA')
        .setTitle('📜 Очередь')
        .setDescription(list)
        .setFooter({ text: `Всего: ${queue.songs.length} | Повтор: ${queue.loop ? 'Вкл' : 'Выкл'}` });

    message.reply({ embeds: [embed] });
}

function handlePause(message) {
    const queue = queues.get(message.guild.id);
    if (!queue?.playing) return message.reply('❌ Ничего не играет!');
    queue.player.pause();
    message.reply('⏸️ Пауза!');
}

function handleResume(message) {
    const queue = queues.get(message.guild.id);
    if (!queue) return message.reply('❌ Ничего не играет!');
    queue.player.unpause();
    message.reply('▶️ Продолжаю!');
}

function handleLoop(message) {
    const queue = queues.get(message.guild.id);
    if (!queue) return message.reply('❌ Ничего не играет!');
    queue.loop = !queue.loop;
    message.reply(queue.loop ? '🔁 Повтор включен!' : '➡️ Повтор выключен!');
}

function handleNowPlaying(message) {
    const queue = queues.get(message.guild.id);
    if (!queue?.playing || !queue.songs[0]) return message.reply('❌ Ничего не играет!');

    const song = queue.songs[0];
    const embed = new EmbedBuilder()
        .setColor('#FF0000')
        .setTitle('🎶 Сейчас играет')
        .setDescription(`**${song.title}**`)
        .addFields(
            { name: '⏱️ Длительность', value: song.duration, inline: true },
            { name: '👤 Автор', value: song.author, inline: true }
        )
        .setFooter({ text: `Запросил: ${song.requestedBy}` });

    if (song.thumbnail) embed.setThumbnail(song.thumbnail);
    message.reply({ embeds: [embed] });
}

function handleShuffle(message) {
    const queue = queues.get(message.guild.id);
    if (!queue || queue.songs.length <= 2) return message.reply('❌ Мало треков!');

    const current = queue.songs.shift();
    for (let i = queue.songs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [queue.songs[i], queue.songs[j]] = [queue.songs[j], queue.songs[i]];
    }
    queue.songs.unshift(current);
    message.reply('🔀 Перемешано!');
}

function handleLeave(message) {
    const queue = queues.get(message.guild.id);
    if (queue) {
        queue.songs = [];
        queue.player.stop();
        queue.connection?.destroy();
        queues.delete(message.guild.id);
    }
    message.reply('👋 До встречи!');
}

function handleHelp(message) {
    const embed = new EmbedBuilder()
        .setColor('#7289DA')
        .setTitle('🎵 Команды бота')
        .addFields(
            { name: '▶️ Музыка', value:
                '`!play <запрос>` - Воспроизвести\n' +
                '`!pause` - Пауза\n' +
                '`!resume` - Продолжить\n' +
                '`!skip` - Пропустить\n' +
                '`!stop` - Остановить'
            },
            { name: '📜 Очередь', value:
                '`!queue` - Очередь\n' +
                '`!np` - Текущий трек\n' +
                '`!shuffle` - Перемешать\n' +
                '`!loop` - Повтор'
            },
            { name: '🔧 Прочее', value:
                '`!leave` - Отключить\n' +
                '`!help` - Справка'
            }
        );

    message.reply({ embeds: [embed] });
}

function formatDuration(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

client.login(TOKEN);
