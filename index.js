import express from 'express';
import http from 'http';
import { randomUUID } from 'crypto';
import { Server } from 'socket.io';
import { createGrid } from './game/game.js';
import Player from './game/player.js';
import path from 'path';
import { fileURLToPath } from 'url';
import PlayerModel from './database/models/PlayerModel.js';
import { connectDB } from './database/connection.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_MOVE_DELAY = 150;
const BONUS_DROP_CHANCE = 0.35;
const BONUS_TYPES = ['speed', 'range', 'bomb_cooldown'];
const ROUND_DURATION_MS = 2 * 60 * 1000; // 2 minutes
const MAX_ROUNDS = 3;
const INTERMISSION_MS = 4000; // Pause de 4s entre deux manches

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public/menu.html'));
});

app.use(express.static('public'));

app.get('/api/scoreboard', async (req, res) => {
    try {
        const players = await PlayerModel.find({})
            .sort({ score: -1, username: 1 })
            .limit(4)
            .lean();
        res.json({ players });
    } catch (err) {
        console.error('Erreur lecture PlayerModel:', err);
        res.status(500).json({ error: 'Erreur serveur' });
    }
});

const GRID_WIDTH = 13;
const GRID_HEIGHT = 13;
const spawnPoints = [
    { x: 1, y: 1 },
    { x: GRID_WIDTH - 2, y: GRID_HEIGHT - 2 },
    { x: GRID_WIDTH - 2, y: 1 },
    { x: 1, y: GRID_HEIGHT - 2 }
];

const MAX_PLAYERS = spawnPoints.length;

function getRandomBonusType() {
    const idx = Math.floor(Math.random() * BONUS_TYPES.length);
    return BONUS_TYPES[idx];
}

const rooms = {};
function generateRoomId() {
    let code;
    do {
        code = Math.floor(1000 + Math.random() * 9000);
    } while (rooms[code]);
    return code;
}

// --- Boucle de match (3 parties) ---
function startMatch(room) {
    const scores = {};
    const matchPoints = {};
    for (const p of room.players) {
        scores[p.num] = 0;
        matchPoints[p.num] = 0;
    }

    room.match = {
        round: 1,
        maxRounds: MAX_ROUNDS,
        scores,
        matchPoints,
        intermissionTimer: null
    };

    function clearIntermission() {
        if (room.match && room.match.intermissionTimer) {
            clearTimeout(room.match.intermissionTimer);
            room.match.intermissionTimer = null;
        }
    }

    function attachConnectedPlayersToCurrentGame() {
        if (!room.game) return;
        for (const lobbyPlayer of room.players) {
            if (lobbyPlayer.socketId) {
                const sock = io.sockets.sockets.get(lobbyPlayer.socketId);
                if (sock) {
                    room.game(sock, lobbyPlayer.num);
                    sock.emit('requestGameData');
                }
            }
        }
    }

    async function handleRoundEnd({ winnerNum }) {
        if (!room.match) return;

        if (room.game) {
            room.game.cleanup();
            room.game = null;
        }

        if (winnerNum !== null && winnerNum !== undefined) {
            room.match.scores[winnerNum] = (room.match.scores[winnerNum] || 0) + 1;
        }

        const currentRound = room.match.round;
        const maxRounds = room.match.maxRounds;
        const currentScores = { ...room.match.scores };
        const currentPoints = { ...room.match.matchPoints };

        if (currentRound < maxRounds) {
            const finishedRound = currentRound;
            room.match.round += 1;
            io.to(room.id).emit('match:intermission', {
                round: finishedRound,
                nextRound: room.match.round,
                maxRounds,
                scores: currentScores,
                points: currentPoints,
                matchPoints: currentPoints,
                durationMs: INTERMISSION_MS
            });

            clearIntermission();
            room.match.intermissionTimer = setTimeout(() => {
                if (!rooms[room.id] || !room.match) return;
                launchRound();
            }, INTERMISSION_MS);
        } else {
            const finalPoints = room.match.matchPoints || {};
            const playersSummary = room.players.map(({ num, name }) => ({
                num,
                name,
                roundsWon: currentScores[num] || 0,
                points: finalPoints[num] || 0
            }));

            try {
                await Promise.all(
                    playersSummary.map((p) =>
                        PlayerModel.findOneAndUpdate(
                            { username: p.name },
                            { $inc: { score: p.points } },
                            { upsert: true, new: true, setDefaultsOnInsert: true }
                        )
                    )
                );
            } catch (err) {
                console.error('Erreur sauvegarde PlayerModel:', err);
            }

            io.to(room.id).emit('match:over', {
                round: maxRounds,
                matchNumber: room.matchCount,
                maxRounds,
                scores: currentScores,
                points: { ...finalPoints },
                matchPoints: { ...finalPoints },
                players: room.players.map(({ num, name }) => ({
                    num,
                    name,
                    score: currentScores[num] || 0,
                    roundsWon: currentScores[num] || 0,
                    points: finalPoints[num] || 0
                }))
            });

            clearIntermission();
            room.match = null;

            for (const p of room.players) {
                p.ready = false;
            }
            sendLobby(room);
        }
    }

    function launchRound() {
        if (!rooms[room.id] || !room.match) return;

        room.game = createGame(room, handleRoundEnd, room.match.round);
        io.to(room.id).emit('match:roundStart', {
            round: room.match.round,
            maxRounds: room.match.maxRounds,
            scores: { ...room.match.scores },
            points: { ...room.match.matchPoints },
            matchPoints: { ...room.match.matchPoints }
        });

        attachConnectedPlayersToCurrentGame();
    }

    room.match.cleanupMatch = () => {
        clearIntermission();
        if (room.game) {
            room.game.cleanup();
            room.game = null;
        }
        room.match = null;
    };

    room.matchCount = (room.matchCount || 0) + 1;

    io.to(room.id).emit('gameStarted', {
        maxRounds: MAX_ROUNDS,
        matchNumber: room.matchCount,
        isNextMatch: room.matchCount > 1
    });
    launchRound();
}

// --- Une partie (manche) par room ---
function createGame(room, onRoundEnd, roundNumber = 1) {
    const roomId = room.id;
    const roomIo = io.to(roomId);
    const gameGrid = createGrid(GRID_WIDTH, GRID_HEIGHT, roundNumber);
    const players = {};
    const deadNums = new Set();
    const bombs = {};
    const bombTimers = new Set();
    const bonuses = {};

    let endsAt = Date.now() + ROUND_DURATION_MS;
    let phase = 'active';
    let roundFinished = false;

    function addMatchPoints(playerNum, amount) {
        if (!room.match || !room.match.matchPoints) return 0;
        const next = (room.match.matchPoints[playerNum] || 0) + amount;
        room.match.matchPoints[playerNum] = next;
        return next;
    }

    function getAlivePlayers() {
        return Object.values(players).filter((p) => p.alive);
    }

    function getWinnerOnTimeout() {
        const alive = getAlivePlayers();
        if (alive.length === 1) return alive[0].num;
        return null;
    }

    function finishRound(reason, winnerNum = null) {
        if (roundFinished) return;
        if (reason !== 'time' && reason !== 'lastPlayer') return;

        roundFinished = true;
        phase = 'ended';
        clearInterval(tickInterval);

        const survivors = getAlivePlayers();
        const awardedIds = [];

        for (const p of survivors) {
            const nextPoints = addMatchPoints(p.num, 100);
            p.score = nextPoints;
            awardedIds.push(p.id);
            roomIo.emit('playerScoreUpdated', {
                id: p.id,
                score: nextPoints,
                points: nextPoints
            });
        }

        roomIo.emit('round:end', {
            reason,
            round: roundNumber,
            maxRounds: MAX_ROUNDS,
            winnerNum,
            survivalBonus: 100,
            awardedIds,
            scores: room.match ? { ...room.match.scores } : {},
            points: room.match ? { ...room.match.matchPoints } : {},
            matchPoints: room.match ? { ...room.match.matchPoints } : {}
        });

        if (typeof onRoundEnd === 'function') {
            onRoundEnd({ reason, winnerNum });
        }
    }

    roomIo.emit('timer:start', { serverNow: Date.now(), endsAt });

    const tickInterval = setInterval(() => {
        if (phase !== 'active' || roundFinished) return;
        const now = Date.now();
        if (now >= endsAt) {
            finishRound('time', getWinnerOnTimeout());
        } else {
            roomIo.emit('timer:tick', { serverNow: now, endsAt });
        }
    }, 1000);

    function cleanup() {
        phase = 'ended';
        roundFinished = true;
        clearInterval(tickInterval);
        for (const t of bombTimers) {
            clearTimeout(t);
        }
        bombTimers.clear();
    }

    function checkLastPlayerCondition() {
        if (phase !== 'active' || roundFinished) return;
        const alive = getAlivePlayers();
        if (alive.length <= 1) {
            finishRound('lastPlayer', alive[0]?.num ?? null);
        }
    }

    function handlePlayerDeath(player) {
        if (!player || !player.alive) return;

        const died = player.takeDamage(1);
        console.log(`Player ${player.id} hit! lives=${player.lives}, alive=${player.alive}, died=${died}`);

        if (died) {
            deadNums.add(player.num);
            roomIo.emit('playerDied', { id: player.id, x: player.x, y: player.y });
            delete players[player.id];
            roomIo.emit('removePlayer', player.id);
            checkLastPlayerCondition();
        } else {
            roomIo.emit('playerHurt', { id: player.id, lives: player.lives });
            roomIo.emit('updatePlayerPosition', player);
        }
    }

    function removeByNum(num) {
        const p = Object.values(players).find((pl) => pl.num === num);
        if (p) {
            delete players[p.id];
            roomIo.emit('removePlayer', p.id);
            checkLastPlayerCondition();
        }
    }

    function attach(socket, playerNum) {
        const existing = Object.values(players).find((p) => p.num === playerNum);
        if (existing) {
            const oldId = existing.id;
            delete players[oldId];
            existing.id = socket.id;
            players[socket.id] = existing;
            roomIo.emit('removePlayer', oldId);
            roomIo.emit('newPlayer', existing);
        } else if (!deadNums.has(playerNum)) {
            const spawn = spawnPoints[playerNum];
            const player = new Player(socket.id, spawn.x, spawn.y, playerNum);
            if (room.match && typeof room.match.matchPoints[playerNum] === 'number') {
                player.score = room.match.matchPoints[playerNum];
            }
            players[socket.id] = player;
            socket.to(roomId).emit('newPlayer', players[socket.id]);
        }

        socket.removeAllListeners('requestGameData');
        socket.removeAllListeners('playerMove');
        socket.removeAllListeners('placeBomb');

        socket.on('requestGameData', () => {
            socket.emit('initGrid', gameGrid);
            socket.emit('currentPlayers', players);
            socket.emit('initBonuses', Object.values(bonuses));
            socket.emit('timer:sync', { serverNow: Date.now(), endsAt, phase });
            if (room.match) {
                socket.emit('match:state', {
                    round: room.match.round,
                    maxRounds: room.match.maxRounds,
                    scores: { ...room.match.scores },
                    points: { ...room.match.matchPoints },
                    matchPoints: { ...room.match.matchPoints }
                });
            }

            for (const b of Object.values(bombs)) socket.emit('bombPlaced', b);
            if (players[socket.id]) {
                socket.emit('playerStatsUpdated', players[socket.id]);
                socket.emit('playerHurt', { id: socket.id, lives: players[socket.id].lives });
                socket.emit('playerScoreUpdated', {
                    id: socket.id,
                    score: players[socket.id].score,
                    points: players[socket.id].score
                });
            }
        });

        socket.on('playerMove', (direction) => {
            if (phase !== 'active' || roundFinished) return;
            const player = players[socket.id];
            if (!player || !player.alive) return;

            const moveDelay = player.moveDelay || DEFAULT_MOVE_DELAY;
            const now = Date.now();
            if (player.lastMove && now - player.lastMove < moveDelay - 10) return;

            let newX = player.x;
            let newY = player.y;

            if (direction === 'up') newY--;
            else if (direction === 'down') newY++;
            else if (direction === 'left') newX--;
            else if (direction === 'right') newX++;
            else return;

            const targetBombKey = `${newX},${newY}`;
            if (
                newY >= 0 && newY < gameGrid.length &&
                newX >= 0 && newX < gameGrid[0].length &&
                gameGrid[newY][newX] === 0 &&
                !bombs[targetBombKey]
            ) {
                player.x = newX;
                player.y = newY;
                player.direction = direction;
                player.lastMove = now;

                const otherPlayer = Object.values(players).find(
                    (p) => p.id !== player.id && p.alive && p.x === newX && p.y === newY
                );

                if (otherPlayer) {
                    handlePlayerDeath(player);
                    return;
                }

                roomIo.emit('updatePlayerPosition', player);

                const bonusKey = `${newX},${newY}`;
                if (bonuses[bonusKey]) {
                    const collectedBonus = bonuses[bonusKey];
                    delete bonuses[bonusKey];
                    player.applyBonus(collectedBonus.type);

                    roomIo.emit('bonusCollected', {
                        id: collectedBonus.id,
                        x: newX,
                        y: newY,
                        type: collectedBonus.type,
                        playerId: player.id
                    });

                    socket.emit('playerStatsUpdated', {
                        id: player.id,
                        moveDelay: player.moveDelay,
                        bombRange: player.bombRange,
                        bombCooldown: player.bombCooldown,
                        maxBombs: player.maxBombs
                    });
                }
            }
        });

        socket.on('placeBomb', () => {
            if (phase !== 'active' || roundFinished) return;
            const player = players[socket.id];
            if (!player || !player.alive) return;

            const now = Date.now();
            if (player.lastBombTime && now - player.lastBombTime < player.bombCooldown) {
                return;
            }

            if (player.activeBombs >= player.maxBombs) return;

            const bx = Math.round(player.x);
            const by = Math.round(player.y);
            const key = `${bx},${by}`;
            if (bombs[key]) return;

            player.activeBombs++;
            player.lastBombTime = now;

            const bomb = { id: key, ownerId: player.id, x: bx, y: by, range: player.bombRange };
            bombs[key] = bomb;
            roomIo.emit('bombPlaced', bomb);

            const explosionTimer = setTimeout(() => {
                bombTimers.delete(explosionTimer);
                if (phase !== 'active' || roundFinished) return;

                delete bombs[key];
                player.activeBombs = Math.max(0, player.activeBombs - 1);

                const destroyedTiles = [];
                const spawnedBonuses = [];
                const flames = [{ x: bx, y: by, kind: 'center', dir: null }];
                const directions = [
                    { name: 'up', dx: 0, dy: -1 },
                    { name: 'down', dx: 0, dy: 1 },
                    { name: 'left', dx: -1, dy: 0 },
                    { name: 'right', dx: 1, dy: 0 }
                ];

                for (const { name, dx, dy } of directions) {
                    for (let step = 1; step <= bomb.range; step++) {
                        const tx = bx + dx * step;
                        const ty = by + dy * step;

                        if (ty < 0 || ty >= gameGrid.length || tx < 0 || tx >= gameGrid[0].length) {
                            break;
                        }

                        const tile = gameGrid[ty][tx];
                        if (tile === 1) break;

                        if (tile === 2) {
                            gameGrid[ty][tx] = 0;
                            destroyedTiles.push({ x: tx, y: ty, value: 0 });
                            flames.push({ x: tx, y: ty, kind: 'end', dir: name });

                            const bKey = `${tx},${ty}`;
                            if (!bonuses[bKey] && Math.random() < BONUS_DROP_CHANCE) {
                                const newBonus = {
                                    id: bKey,
                                    x: tx,
                                    y: ty,
                                    type: getRandomBonusType()
                                };
                                bonuses[bKey] = newBonus;
                                spawnedBonuses.push(newBonus);
                            }
                            break;
                        }

                        const hitBonusKey = `${tx},${ty}`;
                        if (bonuses[hitBonusKey]) {
                            delete bonuses[hitBonusKey];
                            roomIo.emit('bonusDestroyed', { id: hitBonusKey });
                        }

                        const kind = step === bomb.range ? 'end' : 'side';
                        flames.push({ x: tx, y: ty, kind, dir: name });
                    }
                }

                const bomber = players[bomb.ownerId];

                const flameKeys = new Set(flames.map((f) => `${f.x},${f.y}`));
                for (const p of Object.values(players)) {
                    if (p.alive && flameKeys.has(`${p.x},${p.y}`)) {
                        handlePlayerDeath(p);
                        if (bomber && bomber.alive && p.id !== bomber.id) {
                            const nextPoints = addMatchPoints(bomber.num, 50);
                            bomber.score = nextPoints;
                            roomIo.emit('playerScoreUpdated', {
                                id: bomber.id,
                                score: nextPoints,
                                points: nextPoints
                            });
                        }
                    }
                }

                roomIo.emit('bombExploded', {
                    id: key,
                    x: bx,
                    y: by,
                    range: bomb.range,
                    destroyedTiles,
                    flames,
                    spawnedBonuses
                });
            }, 3000);

            bombTimers.add(explosionTimer);
        });
    }

    attach.getAlivePlayers = getAlivePlayers;
    attach.removeByNum = removeByNum;
    attach.cleanup = cleanup;
    return attach;
}

// --- Lobby ---
function addPlayer(room, name) {
    let num = 0;
    while (room.players.some(p => p.num === num)) num++;
    const player = { token: randomUUID(), num, name: String(name || `Joueur ${num + 1}`).slice(0, 15), ready: false };
    room.players.push(player);
    waitForPlayer(room, player);
    return player.token;
}

function removePlayer(room, player) {
    clearTimeout(player.timer);
    if (room.game) room.game.removeByNum(player.num);
    room.players = room.players.filter(p => p !== player);
    if (room.players.length === 0) {
        if (room.match && room.match.cleanupMatch) room.match.cleanupMatch();
        else if (room.game) room.game.cleanup();
        delete rooms[room.id];
    } else if (room.match && room.players.length < 2) {
        room.match.cleanupMatch();
        for (const p of room.players) p.ready = false;
        io.to(room.id).emit('match:aborted');
        sendLobby(room);
    } else {
        sendLobby(room);
    }
}

function waitForPlayer(room, player) {
    clearTimeout(player.timer);
    const inMatch = Boolean(room.game || room.match);
    player.timer = setTimeout(() => removePlayer(room, player), inMatch ? 60000 : 15000);
}

function canStart(room) {
    return room.players.length >= 2 && room.players.every(p => p.socketId);
}

function sendLobby(room) {
    if (room.game || room.match) return;
    io.to(room.id).emit('lobbyUpdate', {
        id: room.id,
        canStart: canStart(room),
        hostNum: room.players[0].num,
        players: room.players.map(({ num, name, ready }) => ({ num, name, ready }))
    });
}

io.on('connection', (socket) => {
    socket.on('createRoom', (name) => {
        const roomId = generateRoomId();
        rooms[roomId] = { id: roomId, players: [] };
        socket.emit('roomCreated', roomId, addPlayer(rooms[roomId], name));
    });

    socket.on('joinRoom', (roomId, name) => {
        const id = Number(roomId);
        const room = rooms[id];

        if (!room) {
            socket.emit('roomNotFound', roomId);
            return;
        }

        if (room.game || room.match || room.players.length >= MAX_PLAYERS) {
            socket.emit('roomFull', roomId);
            return;
        }

        socket.emit('roomJoined', id, addPlayer(room, name));
    });

    const { roomId, token } = socket.handshake.auth;
    const room = rooms[Number(roomId)];
    const me = room && room.players.find(p => p.token === token);
    if (!me) {
        if ('token' in socket.handshake.auth) socket.emit('notInRoom');
        return;
    }

    clearTimeout(me.timer);
    me.socketId = socket.id;
    socket.join(room.id);

    socket.on('disconnect', () => {
        if (me.socketId !== socket.id || !room.players.includes(me)) return;
        me.socketId = null;
        waitForPlayer(room, me);
        sendLobby(room);
    });

    if (room.game) {
        room.game(socket, me.num);
        return;
    }

    socket.emit('yourNum', me.num);
    sendLobby(room);

    socket.on('setReady', (ready) => {
        me.ready = Boolean(ready);
        sendLobby(room);
    });

    socket.on('startGame', () => {
        if (room.game || room.match || me !== room.players[0] || !canStart(room)) return;
        startMatch(room);
    });

    socket.on('leaveRoom', () => removePlayer(room, me));
});

await connectDB();

server.listen(8080, () => {
    console.log('Serveur lancé sur http://localhost:8080');
});