class Player {
    constructor(id, x, y, num) {
        this.id = id;       // Identifiant unique (socket.id)
        this.x = x;         // Position en X sur la grille
        this.y = y;         // Position en Y sur la grille
        this.lives = 3;
        this.num = num;
        this.direction = 'down';
        this.lastMove = 0;

        this.maxBombs = 1;     // Nombre max de bombes posables en même temps
        this.activeBombs = 0;  // Bombes actuellement actives sur la grille
        this.bombRange = 1;

        this.moveDelay = 150;     // Temps (ms) entre deux cases
        this.bombCooldown = 250;  // Délai minimum (ms) entre deux poses de bombe
        this.lastBombTime = 0;
    }

    applyBonus(type) {
        if (type === 'speed') {
            this.moveDelay = Math.max(60, this.moveDelay - 20);
        } else if (type === 'range') {
            this.bombRange = Math.min(6, this.bombRange + 1);
        } else if (type === 'bomb_cooldown') {
            // Permet de poser +1 bombe simultanée (max 5) et réduit le délai entre deux poses
            this.maxBombs = Math.min(5, this.maxBombs + 1);
            this.bombCooldown = Math.max(80, this.bombCooldown - 40);
        }
    }
}

module.exports = Player;