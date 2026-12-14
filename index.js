// const express = require('express');
// const http = require('http');
// const { Server } = require('socket.io');
// const { createGrid } = require('./game/game.js');
// const Player = require('./game/player.js');

// On passe en import (recommendantion du prof) -- pour être uniforme avec l'insertion de la base de données 
//J'ai gardé le reste au cas où il y a un problème
import express from 'express';
import http from 'http';
import { randomUUID } from 'crypto';                        // pour les jetons des joueurs
import { Server } from 'socket.io';
import { createGrid } from './game/game.js';
// import { connectDB } from './database/connection.js';       //connection BDD (désactivée pour l'instant)
import Player from './game/player.js';
import PlayerModel from './database/models/PlayerModel.js'; //modèle de l'entité Player


const DEFAULT_MOVE_DELAY = 150;
const BONUS_DROP_CHANCE = 0.35;
const BONUS_TYPES = ['speed', 'range', 'bomb_cooldown'];

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const GRID_WIDTH = 13;
const GRID_HEIGHT = 13;
const gameGrid = createGrid(GRID_WIDTH, GRID_HEIGHT);
const players = {};
const bombs = {};   // key: `${gridX},${gridY}`
const bonuses = {}; // key: `${gridX},${gridY}` -> { id, x, y, type }
const ROUND_DURATION_MS = 120_000; // 2:00

const spawnPoints = [
    { x: 1, y: 1 },
    { x: GRID_WIDTH - 2, y: GRID_HEIGHT - 2 },
    { x: GRID_WIDTH - 2, y: 1 },
    { x: 1, y: GRID_HEIGHT - 2 }
];

const MAX_PLAYERS = spawnPoints.length; //4

const matchTimer = {
    phase: 'waiting', // 'waiting' | 'active' | 'ended'
    endsAt: null,
    intervalId: null
};

function stopMatchTimer() {
    if (matchTimer.intervalId) {
        clearInterval(matchTimer.intervalId);
        matchTimer.intervalId = null;
    }
}

function startMatchTimer(durationMs = ROUND_DURATION_MS) {
    stopMatchTimer();

    matchTimer.phase = 'active';
    matchTimer.endsAt = Date.now() + durationMs;

    io.emit('timer:start', {
        phase: matchTimer.phase,
        endsAt: matchTimer.endsAt,
        serverNow: Date.now()
    });

    matchTimer.intervalId = setInterval(() => {
        const remainingMs = Math.max(0, matchTimer.endsAt - Date.now());

        io.emit('timer:tick', {
            remainingMs,
            endsAt: matchTimer.endsAt,
            serverNow: Date.now()
        });

        if (remainingMs <= 0) {
            stopMatchTimer();
            matchTimer.phase = 'ended';
            io.emit('round:end', {
                reason: 'timeout'
            });
        }
    }, 1000);
}

function getRandomBonusType() {
    const idx = Math.floor(Math.random() * BONUS_TYPES.length);
    return BONUS_TYPES[idx];
}






io.on('connection', (socket) => {
    console.log(`Joueur connecté : ${socket.id}`);
const rooms = {};
function generateRoomId() {
    let code;
    do {
        code = Math.floor(1000+Math.random() * 9000); // Génère un nombre aléatoire entre 1000 et 9999
    } while (rooms[code]); // Vérifie que le code n'est pas déjà utilisé
    return code;
}

// --- Une partie par room : ici "io" n'envoie qu'aux joueurs de la room ---
function createGame(io, roomId) {
    const gameGrid = createGrid(GRID_WIDTH, GRID_HEIGHT);
    const players = {};         // key: socket.id courant
    const deadNums = new Set(); // numéros de joueurs morts (pas de réapparition au reload)
    const bombs = {};           // key: `${gridX},${gridY}`
    const bonuses = {};         // key: `${gridX},${gridY}` -> { id, x, y, type }

    function handlePlayerDeath(player) {
        if (!player || !player.alive) return;

        const died = player.takeDamage(1);
        console.log(`Player ${player.id} hit! lives=${player.lives}, alive=${player.alive}, died=${died}`);

        if (died) {
            deadNums.add(player.num);
            io.emit('playerDied', { id: player.id, x: player.x, y: player.y });
            delete players[player.id];
            io.emit('removePlayer', player.id);
        } else {
            io.emit('updatePlayerPosition', player);
        }
    }

    // Appelée si le lobby retire définitivement un joueur (timeout / leaveRoom)
    function removeByNum(num) {
        const p = Object.values(players).find((pl) => pl.num === num);
        if (p) {
            delete players[p.id];
            io.emit('removePlayer', p.id);
        }
    }

    function attach(socket, playerNum) {
        // --- Création ou reprise du joueur ---
        const existing = Object.values(players).find((p) => p.num === playerNum);
        if (existing) {
            // Rechargement de page : même joueur, nouveau socket.id
            const oldId = existing.id;
            delete players[oldId];
            existing.id = socket.id;
            players[socket.id] = existing;
            io.emit('removePlayer', oldId);
            io.emit('newPlayer', existing);
        } else if (!deadNums.has(playerNum)) {
            const spawn = spawnPoints[playerNum];
            players[socket.id] = new Player(socket.id, spawn.x, spawn.y, playerNum);
            socket.to(roomId).emit('newPlayer', players[socket.id]);
        }

        // --- Listeners (attachés à chaque nouveau socket) ---
        socket.on('requestGameData', () => {
            socket.emit('initGrid', gameGrid);
            socket.emit('currentPlayers', players);
            socket.emit('initBonuses', Object.values(bonuses));
            // Rejoue les bombes déjà posées
            for (const b of Object.values(bombs)) socket.emit('bombPlaced', b);
            if (players[socket.id]) socket.emit('playerStatsUpdated', players[socket.id]);
        });

        socket.on('playerMove', (direction) => {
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

            // Empêche aussi d'entrer sur une case occupée par une bombe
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

                //checks if touched another player
                const otherPlayer = Object.values(players).find(
                    (p) => p.id !== player.id && p.alive && p.x === newX && p.y === newY
                );

                if (otherPlayer) {
                    handlePlayerDeath(player);
                    return;
                }

                io.emit('updatePlayerPosition', player);

                // Vérifie si un bonus se trouve sur cette case
                const bonusKey = `${newX},${newY}`;
                if (bonuses[bonusKey]) {
                    const collectedBonus = bonuses[bonusKey];
                    delete bonuses[bonusKey];
                    player.applyBonus(collectedBonus.type);

                    io.emit('bonusCollected', {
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

    socket.on('requestGameData', () => {
        socket.emit('initGrid', gameGrid);
        socket.emit('currentPlayers', players);
        socket.emit('initBonuses', Object.values(bonuses));
        socket.emit('playerStatsUpdated', {
            id: players[socket.id].id,
            lives: players[socket.id].lives,
            moveDelay: players[socket.id].moveDelay,
            bombRange: players[socket.id].bombRange,
            bombCooldown: players[socket.id].bombCooldown,
            maxBombs: players[socket.id].maxBombs
        });
    });

    socket.on('startGame', () => {
        const player = players[socket.id];
        if (!player) return;
    
        // Only start if currently waiting or ended (prevents accidental reset mid-round)
        if (matchTimer.phase === 'active') return;
    
        startMatchTimer(ROUND_DURATION_MS);
    });
        socket.on('placeBomb', () => {
            const player = players[socket.id];
            if (!player || !player.alive) return;

            const now = Date.now();
            // Vérifie le temps de recharge entre deux poses de bombe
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
            io.emit('bombPlaced', bomb);

            setTimeout(() => {
                delete bombs[key];
                // Référence directe à l'objet joueur (son id peut avoir changé après un reload)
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

                        if (tile === 1) {
                            break;
                        }

                        if (tile === 2) {
                            gameGrid[ty][tx] = 0;
                            destroyedTiles.push({ x: tx, y: ty, value: 0 });
                            flames.push({ x: tx, y: ty, kind: 'end', dir: name });

                            // Fait apparaître un bonus aléatoire si la case n'en a pas déjà un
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

                        // Si la flamme touche un bonus non ramassé, il est détruit
                        const hitBonusKey = `${tx},${ty}`;
                        if (bonuses[hitBonusKey]) {
                            delete bonuses[hitBonusKey];
                            io.emit('bonusDestroyed', { id: hitBonusKey });
                        }

                        const kind = step === bomb.range ? 'end' : 'side';
                        flames.push({ x: tx, y: ty, kind, dir: name });
                    }
                }

                const flameKeys = new Set(flames.map((f) => `${f.x},${f.y}`));
                console.log('Blast tiles:', [...flameKeys], 'Players:', Object.values(players).map(p => ({
                    id: p.id, x: p.x, y: p.y, alive: p.alive, lives: p.lives
                })));

                for (const p of Object.values(players)) {
                    if (p.alive && flameKeys.has(`${p.x},${p.y}`)) {
                        handlePlayerDeath(p);
                    }
                }

                io.emit('bombExploded', {
                    id: key,
                    x: bx,
                    y: by,
                    range: bomb.range,
                    destroyedTiles,
                    flames,
                    spawnedBonuses
                });
            }, 3000);
        });

        // Pas de 'disconnect' ici : le lobby gère le délai de grâce
        // et appelle removeByNum si le joueur ne revient pas.
    }

    attach.removeByNum = removeByNum;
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
    if (room.players.length === 0) delete rooms[room.id];
    else sendLobby(room);
}

// Changer de page coupe le socket : on laisse le temps au joueur de revenir
function waitForPlayer(room, player) {
    clearTimeout(player.timer);
    player.timer = setTimeout(() => removePlayer(room, player), room.game ? 60000 : 15000);
}

function canStart(room) {
    return room.players.length >= 2 && room.players.every(p => p.ready && p.socketId);
}

function sendLobby(room) {
    if (room.game) return;
    io.to(room.id).emit('lobbyUpdate', {
        id: room.id,
        canStart: canStart(room),
        hostNum: room.players[0].num, // le J1 = le premier de la liste
        players: room.players.map(({ num, name, ready }) => ({ num, name, ready }))
    });
}

io.on('connection', (socket) => {
    //creation room
    socket.on('createRoom', (name) => {
        const roomId = generateRoomId();
        rooms[roomId] = { id: roomId, players: [] };
        socket.emit('roomCreated', roomId, addPlayer(rooms[roomId], name));
    });

    //join room
    socket.on('joinRoom', (roomId, name) => {
        const id = Number(roomId);
        const room = rooms[id];

        if (!room) {
            socket.emit('roomNotFound', roomId);
            return;
        }

        if (room.game || room.players.length >= MAX_PLAYERS) {
            socket.emit('roomFull', roomId);
            return;
        }

        socket.emit('roomJoined', id, addPlayer(room, name));
    });

    console.log(`Joueur connecté : ${socket.id}`);

    // Salle d'attente et jeu : on reconnaît le joueur grâce à son jeton
    const { roomId, token } = socket.handshake.auth;
    const room = rooms[roomId];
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

    if (died) {
        io.emit('playerDied', { id: player.id, x: player.x, y: player.y });
        delete players[player.id];
        io.emit('removePlayer', player.id);
    } else {
        io.emit('playerHurt', {
            id: player.id,
            x: player.x,
            y: player.y,
            lives: player.lives
        });
        io.emit('updatePlayerPosition', player);
    if (room.game) {
        // à chaque (re)connexion en partie : reprise du joueur + listeners du nouveau socket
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
        if (room.game || me !== room.players[0] || !canStart(room)) return;
        room.game = createGame(io.to(room.id), room.id);
        io.to(room.id).emit('gameStarted');
    });

    socket.on('leaveRoom', () => removePlayer(room, me));
});

// await connectDB();  //attente de la connection à la BDD 

server.listen(8080, () => {
    console.log('Serveur lancé sur http://localhost:8080');
});
