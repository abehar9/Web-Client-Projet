# Web-Client-Projet

## ÉTAPE 0 - CLONER LE GITHUB sur sa machine
    git clone https://github.com/abehar9/Web-Client-Projet.git
    cd Web-Client-Projet


## ÉTAPE 1 - INSTALLER NODE.JS & MONGOOSE
### Windows (PowerShell)
--- Installer Git, Node.js (LTS) et MongoDB
       winget install Git.Git
       winget install OpenJS.NodeJS.LTS
       winget install MongoDB.Server
       winget install MongoDB.Shell

--- Fermer puis réouvrir le Powershell

--- Installer les dépendances (npm)
    npm install
    npm -v

### Linux, macOS
--- Installer nvm, puis redémarrer le terminal
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
    \. "$HOME/.nvm/nvm.sh"
    nvm install --lts
    node -v
    
--- Installer les dépendances (npm)
    npm install
    npm -v

--- Installer Mongoose
    npm install mongoose 

------Installer Mongodb community
    brew trust --formula mongodb/brew/mongodb-community
    brew trust --formula mongodb/brew/mongodb-database-tools
    brew install mongodb-community


# ÉTAPE 2 - Lancer le Jeu
--- Lancer MongoDB community
### Windows (PowerShell)
    net start MongoDB
### Linux, macOS
    brew services start mongodb/brew/mongodb-community


------Démarrer le jeu 
    npm start
    node index.js


ENJOY! !!

