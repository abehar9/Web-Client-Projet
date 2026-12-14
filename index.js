const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { createGrid } = require('./game/game.js');
const Player = require('./game/player.js');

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

const MAX_PLAYERS = spawnPoints.length;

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

    if (Object.keys(players).length >= MAX_PLAYERS) {
        socket.emit('roomFull');
        socket.disconnect(true);
        return;
    }

    const spawnIndex = Object.keys(players).length % spawnPoints.length;
    const usedNums = new Set(Object.values(players).map(p => p.num));
    let playerNum = 0;
    while (usedNums.has(playerNum) && playerNum < spawnPoints.length) {
        playerNum++;
    }
    playerNum = playerNum % spawnPoints.length;

    const spawn = spawnPoints[spawnIndex];
    players[socket.id] = new Player(socket.id, spawn.x, spawn.y, playerNum);

    socket.broadcast.emit('newPlayer', players[socket.id]);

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

    socket.on('playerMove', (direction) => {
        const player = players[socket.id];
        if (!player) return;

        const moveDelay = player.moveDelay || DEFAULT_MOVE_DELAY;
        const now = Date.now();
        if (player.lastMove && now - player.lastMove < moveDelay - 10) return;

        let newX = player.x;
        let newY = player.y;

        if (direction === 'up') newY--;
        else if (direction === 'down') newY++;
        else if (direction === 'left') newX--;
        else if (direction === 'right') newX++;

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
                handlePlayerDeath(player, io);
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

    socket.on('disconnect', () => {
        console.log(`Joueur déconnecté : ${socket.id}`);
        delete players[socket.id];
        io.emit('removePlayer', socket.id);
    });

    socket.on('placeBomb', () => {
        const player = players[socket.id];
        if (!player) return;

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
            if (players[player.id]) {
                players[player.id].activeBombs--;
            }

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
                    handlePlayerDeath(p, io);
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
});

function handlePlayerDeath(player, io) {
    if (!player || !player.alive) return;

    const died = player.takeDamage(1);
    console.log(`Player ${player.id} hit! lives=${player.lives}, alive=${player.alive}, died=${died}`);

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
    }
}

server.listen(8080, () => {
    console.log('Serveur lancé sur http://localhost:8080');
});