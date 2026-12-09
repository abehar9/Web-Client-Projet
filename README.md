# Web-Client-Projet

# PREREQUIS INSTALLATION 
# ÉTAPE 0 - CLONER LE GITHUB sur sa machine
# ÉTAPE 1 - INSTALLER NODE.JS & MONGOOSE
--- Pour Windows ---
//TO-DO

--- Pour Linux, macOS ---
------Installer nvm 
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
------Redemarrer le terminal
\. "$HOME/.nvm/nvm.sh"
------Installer la dernière version de Node.js
nvm install --lts
------Installer npm
npm install
------Verifier la version de Node et de npm
node -v
npm -v
------Installer Mongoose
npm install mongoose 
//puis rentrer le mot de passe de notre compte macOs
------Installer Mongodb community
brew trust --formula mongodb/brew/mongodb-community
brew trust --formula mongodb/brew/mongodb-database-tools
brew install mongodb-community

# ÉTAPE 2 - 
--- Pour Windows ---

--- Linux, macOs ---
brew services start mongodb/brew/mongodb-community

------Démarrer le jeu 
npm run
node index.js

ENJOY!

