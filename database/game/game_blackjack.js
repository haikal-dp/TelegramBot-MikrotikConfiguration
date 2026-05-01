const path = require('path');
const fs = require('fs');

// ============================================================
// 🎰 BLACKJACK ENGINE - Dynamic Odds Manipulation System v2
// Sistem Hook & Drain untuk Maksimal House Edge
// ============================================================

const GAME_STATE_FILE = path.join(__dirname, 'game_state.json');
const HOUSE_STATE_FILE = path.join(__dirname, 'house_state.json');

const emoji = { 
    'S': '♠️', 'H': '♥️', 'D': '♦️', 'C': '♣️',
    'hidden': '🂠'
};

const suits = ['S', 'H', 'D', 'C'];
const values = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

// ============================================================
// 🏦 HOUSE BANKROLL & ECONOMY SYSTEM
// ============================================================

function loadHouseState() {
    try {
        if (fs.existsSync(HOUSE_STATE_FILE)) {
            const data = fs.readFileSync(HOUSE_STATE_FILE, 'utf8');
            if (!data || data.trim() === '') return { balance: 10000000, totalProfit: 0, totalLoss: 0, gamesHosted: 0 };
            return JSON.parse(data);
        }
    } catch (err) {
        console.error('[HOUSE] Error loading state:', err.message);
    }
    return { balance: 10000000, totalProfit: 0, totalLoss: 0, gamesHosted: 0 };
}

function saveHouseState(state) {
    try {
        fs.writeFileSync(HOUSE_STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error('[HOUSE] Error saving state:', err.message);
    }
}

function updateHouseBalance(profit) {
    const house = loadHouseState();
    house.balance += profit;
    if (profit > 0) house.totalProfit += profit;
    else house.totalLoss += Math.abs(profit);
    house.gamesHosted += 1;
    saveHouseState(house);
    return house;
}

function getBlackjackPayoutMultiplier() {
    const house = loadHouseState();
    const ratio = house.balance / 10000000;

    if (ratio < 0.4) return 2.0;
    if (ratio < 0.7) return 2.2;
    return 2.5;
}

// ============================================================
// 💾 STATE MANAGEMENT (Enhanced with Streak Tracking)
// ============================================================

function loadGameState() {
    try {
        if (fs.existsSync(GAME_STATE_FILE)) {
            const data = fs.readFileSync(GAME_STATE_FILE, 'utf8');
            if (!data || data.trim() === '') return {};
            return JSON.parse(data);
        }
    } catch (err) {
        console.error('[GAME] Error loading state:', err.message);
    }
    return {};
}

function saveGameState(state) {
    try {
        fs.writeFileSync(GAME_STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error('[GAME] Error saving state:', err.message);
    }
}

function normalizeUserId(userId) {
    return String(userId);
}

function getUserGameState(userId) {
    const state = loadGameState();
    const key = normalizeUserId(userId);
    return state[key] || null;
}

function setUserGameState(userId, gameState) {
    const state = loadGameState();
    const key = normalizeUserId(userId);
    if (gameState === null || gameState === undefined) {
        delete state[key];
    } else {
        state[key] = gameState;
    }
    saveGameState(state);
}

function clearUserGameState(userId) {
    setUserGameState(userId, null);
}

// ============================================================
// 📊 PLAYER HISTORY & STREAK ANALYTICS
// ============================================================

function getPlayerHistory(userId) {
    const state = loadGameState();
    const key = normalizeUserId(userId) + '_history';
    return state[key] || { 
        winStreak: 0, 
        loseStreak: 0, 
        totalWins: 0, 
        totalLosses: 0,
        totalDraws: 0,
        highestBet: 0,
        totalWagered: 0,
        sessionGames: 0,
        lastResults: []
    };
}

function updatePlayerHistory(userId, result, bet) {
    try {
        const state = loadGameState();
        const key = normalizeUserId(userId) + '_history';
        const history = getPlayerHistory(userId);

        history.sessionGames += 1;
        history.totalWagered += bet;
        if (bet > history.highestBet) history.highestBet = bet;

        if (result === 'win' || result === 'blackjack') {
            history.winStreak += 1;
            history.loseStreak = 0;
            history.totalWins += 1;
        } else if (result === 'lose') {
            history.loseStreak += 1;
            history.winStreak = 0;
            history.totalLosses += 1;
        } else {
            history.winStreak = 0;
            history.loseStreak = 0;
            history.totalDraws += 1;
        }

        history.lastResults.unshift(result);
        if (history.lastResults.length > 5) history.lastResults.pop();

        state[key] = history;
        saveGameState(state);
        return history;
    } catch (err) {
        console.error('[HISTORY] Error updating history:', err.message);
        return null;
    }
}

function resetSessionStats(userId) {
    const state = loadGameState();
    const key = normalizeUserId(userId) + '_history';
    const history = getPlayerHistory(userId);
    history.winStreak = 0;
    history.loseStreak = 0;
    history.sessionGames = 0;
    history.lastResults = [];
    state[key] = history;
    saveGameState(state);
}

// ============================================================
// 🎯 DYNAMIC WINRATE CALCULATION (Hook & Drain)
// ============================================================

function calculateBotWinrate(userId, bet, balance, isDoubled = false) {
    const history = getPlayerHistory(userId);
    const safeBalance = balance > 0 ? balance : 1;
    const betRatio = bet / safeBalance;

    // PRIORITAS TERTINGGI: Double selalu trigger DRAIN
    if (isDoubled === true) {
        return {
            winrate: 0.90,
            phase: 'DRAIN',
            reason: 'Player doubled down - FORCE DRAIN'
        };
    }

    // Deteksi Pola: 3x menang berturut-turut → FORCE DRAIN
    if (history.winStreak >= 3) {
        return {
            winrate: 0.85,
            phase: 'DRAIN',
            reason: `Win streak detected (${history.winStreak}x)`
        };
    }

    // Fase 1: The Hook (Umpan)
    if (betRatio < 0.15) {
        return {
            winrate: 0.30,
            phase: 'HOOK',
            reason: 'Low bet ratio (<15%)'
        };
    }

    // Fase 2: The Drain (Pengurasan)
    if (betRatio > 0.35) {
        return {
            winrate: 0.88,
            phase: 'DRAIN',
            reason: 'High bet ratio (>35%)'
        };
    }

    // Fase 3: Transisi
    return {
        winrate: 0.65,
        phase: 'TRANSITION',
        reason: 'Standard odds'
    };
}

function shouldBotWin(userId, bet, balance, isDoubled = false) {
    const odds = calculateBotWinrate(userId, bet, balance, isDoubled);
    const roll = Math.random();
    const result = roll < odds.winrate;

    console.log(`[ODDS] User: ${userId} | Phase: ${odds.phase} | Winrate: ${(odds.winrate * 100).toFixed(1)}% | Roll: ${(roll * 100).toFixed(1)}% | isDoubled: ${isDoubled} | Result: ${result ? 'BOT_WINS' : 'PLAYER_WINS'}`);

    return { shouldWin: result, ...odds };
}

// ============================================================
// 🃏 DECK & CARD FUNCTIONS
// ============================================================

function generateDeck() {
    let deck = [];
    for (let s of suits) {
        for (let v of values) {
            deck.push({ suit: emoji[s], value: v, rawSuit: s });
        }
    }
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

function drawCard(deck) {
    if (!deck || deck.length === 0) return null;
    return deck.pop();
}

function getCardValue(card, currentScore = 0) {
    if (!card) return 0;
    if (card.value === 'A') {
        return (currentScore + 11 <= 21) ? 11 : 1;
    } else if (['J', 'Q', 'K'].includes(card.value)) {
        return 10;
    } else {
        return parseInt(card.value) || 0;
    }
}

function calculateScore(cards) {
    if (!cards || !Array.isArray(cards)) return 0;
    let score = 0;
    let aces = 0;

    for (let card of cards) {
        if (!card) continue;
        if (card.value === 'A') {
            aces += 1;
            score += 11;
        } else if (['J', 'Q', 'K'].includes(card.value)) {
            score += 10;
        } else {
            score += parseInt(card.value) || 0;
        }
    }

    while (score > 21 && aces > 0) {
        score -= 10;
        aces -= 1;
    }

    return score;
}

function renderHand(cards, hideFirst = false) {
    if (!cards || !Array.isArray(cards) || cards.length === 0) return '';
    if (hideFirst) {
        return `${cards[0].value}${cards[0].suit} | ${emoji.hidden}`;
    }
    return cards.map(c => c && c.value && c.suit ? `${c.value}${c.suit}` : '?').join(' | ');
}

function renderHandWithScore(cards, hideFirst = false) {
    const handStr = renderHand(cards, hideFirst);
    const score = hideFirst ? calculateScore([cards[0]]) : calculateScore(cards);
    return `${handStr} [ ${score} ]`;
}

// ============================================================
// 🧠 ADVANCED CARD MANIPULATION ENGINE
// ============================================================

function findCardForScore(deck, targetScore, currentScore) {
    if (!deck || !Array.isArray(deck)) return -1;
    const needed = targetScore - currentScore;

    for (let i = 0; i < deck.length; i++) {
        const card = deck[i];
        if (!card) continue;
        let value = getCardValue(card, currentScore);

        if (value === needed) {
            return i;
        }
        if (card.value === 'A' && (needed === 1 || needed === 11)) return i;
    }

    return -1;
}

function findBustCard(deck, currentScore) {
    if (!deck || !Array.isArray(deck)) return -1;
    let bestIndex = -1;
    let bestBustProbability = -1;

    for (let i = 0; i < deck.length; i++) {
        const card = deck[i];
        if (!card) continue;
        const value = getCardValue(card, currentScore);
        const newScore = currentScore + value;

        if (newScore > 21) {
            return i;
        }

        const proximity = newScore;
        if (proximity > bestBustProbability && proximity >= 17) {
            bestBustProbability = proximity;
            bestIndex = i;
        }
    }

    if (bestIndex === -1) {
        let maxVal = 0;
        for (let i = 0; i < deck.length; i++) {
            const card = deck[i];
            if (!card) continue;
            const val = getCardValue(card, currentScore);
            if (val > maxVal) {
                maxVal = val;
                bestIndex = i;
            }
        }
    }

    return bestIndex;
}

function findSafeCard(deck, currentScore) {
    if (!deck || !Array.isArray(deck)) return -1;
    for (let i = 0; i < deck.length; i++) {
        const card = deck[i];
        if (!card) continue;
        const value = getCardValue(card, currentScore);
        if (currentScore + value <= 21) {
            return i;
        }
    }
    return -1;
}

function drawWeightedCard(deck, currentScore, context = {}) {
    if (!deck || !Array.isArray(deck) || deck.length === 0) return null;

    const { 
        isBot = false, 
        userId = 'unknown', 
        bet = 0, 
        balance = 0, 
        isDoubled = false, 
        playerScore = 0 
    } = context;

    const odds = shouldBotWin(userId, bet, balance, isDoubled);
    const botMustWin = isBot === true && odds.shouldWin === true;
    const playerMustLose = isBot === false && odds.shouldWin === true;

    let selectedIndex = -1;

    if (isBot === true && botMustWin) {
        selectedIndex = findCardForScore(deck, 21, currentScore);
        if (selectedIndex !== -1) {
            console.log(`[MANIP] Bot draws perfect 21`);
        } else {
            selectedIndex = findCardForScore(deck, 20, currentScore);
            if (selectedIndex !== -1) {
                console.log(`[MANIP] Bot draws perfect 20`);
            } else {
                selectedIndex = findCardForScore(deck, 19, currentScore);
            }
        }

        if (selectedIndex === -1) {
            selectedIndex = findSafeCard(deck, currentScore);
        }

        if (playerScore === 20 && currentScore < 21) {
            const nearMissIndex = findCardForScore(deck, 21, currentScore);
            if (nearMissIndex !== -1) {
                selectedIndex = nearMissIndex;
                console.log(`[MANIP] Near-Miss executed: Player 20 vs Bot 21`);
            }
        }

    } else if (isBot === false && playerMustLose) {
        const isHighStakes = (balance > 0 ? bet / balance : 0) > 0.35 || isDoubled === true;

        if (isHighStakes) {
            selectedIndex = findBustCard(deck, currentScore);
            if (selectedIndex !== -1) {
                console.log(`[MANIP] Aggressive sabotage for high stakes player`);
            }
        } else {
            const bustIdx = findBustCard(deck, currentScore);
            if (bustIdx !== -1 && Math.random() < 0.7) {
                selectedIndex = bustIdx;
                console.log(`[MANIP] Moderate sabotage executed`);
            }
        }
    }

    if (selectedIndex === -1 || selectedIndex >= deck.length) {
        selectedIndex = Math.floor(Math.random() * deck.length);
    }

    const card = deck[selectedIndex];
    deck.splice(selectedIndex, 1);
    return card;
}

// ============================================================
// 🤖 ENHANCED BOT LOGIC
// ============================================================

async function botPlay(deck, botCards, playerScore, context, messageHandler) {
    if (!botCards || !Array.isArray(botCards)) botCards = [];
    let botScore = calculateScore(botCards);
    const { userId, bet, balance, isDoubled } = context || {};

    const odds = calculateBotWinrate(userId, bet, balance, isDoubled);
    const botMustWin = odds.shouldWin;

    while (true) {
        if (botScore > 21) break;
        if (botScore > playerScore && playerScore <= 21) break;
        if (playerScore > 21) break;
        if (botScore >= 17 && !botMustWin && botScore >= playerScore) break;

        if (botScore >= 17 && botMustWin && botScore <= playerScore) {
            const safeExists = deck.some(card => {
                return card && getCardValue(card, botScore) + botScore <= 21;
            });
            if (!safeExists) break;
        }

        if (messageHandler) {
            await new Promise(resolve => setTimeout(resolve, 3000));
        }

        const card = drawWeightedCard(deck, botScore, {
            isBot: true,
            userId: userId,
            bet: bet,
            balance: balance,
            isDoubled: isDoubled,
            playerScore: playerScore
        });

        if (!card) break;

        botCards.push(card);
        botScore = calculateScore(botCards);

        if (messageHandler) {
            await messageHandler({
                type: 'bot_draw',
                card: card,
                botCards: botCards,
                botScore: botScore
            });
        }
    }

    return {
        cards: botCards,
        score: botScore,
        bust: botScore > 21
    };
}

// ============================================================
// 🎮 GAME LOGIC (Enhanced)
// ============================================================

function createGame(userId, mode, bet, realBalance) {
    try {
        const uid = normalizeUserId(userId);
        const deck = generateDeck();

        const playerCards = [drawCard(deck), drawCard(deck)];
        const botCards = [drawCard(deck), drawCard(deck)];

        const playerScore = calculateScore(playerCards);
        const botScore = calculateScore(botCards);

        const playerBlackjack = playerScore === 21 && playerCards.length === 2;
        const botBlackjack = botScore === 21 && botCards.length === 2;

        const payoutMultiplier = getBlackjackPayoutMultiplier();

        const gameState = {
            userId: uid,
            mode: mode || 'demo',
            bet: Number(bet) || 0,
            realBalance: Number(realBalance) || 0,
            deck: deck,
            playerCards: playerCards,
            botCards: botCards,
            playerScore: playerScore,
            botScore: botScore,
            status: 'playing',
            result: null,
            winnings: 0,
            playerBlackjack: playerBlackjack,
            botBlackjack: botBlackjack,
            doubled: false,
            createdAt: new Date().toISOString(),
            canDouble: (Number(realBalance) >= Number(bet) * 2) || ((mode === 'demo') && 100000 >= Number(bet) * 2),
            cancelProtected: false,
            oddsPhase: 'HOOK',
            manipulationLog: []
        };

        const odds = calculateBotWinrate(uid, bet, realBalance, false);
        gameState.oddsPhase = odds.phase;
        gameState.manipulationLog.push(`[INIT] Phase: ${odds.phase}, BotWinrate: ${(odds.winrate * 100).toFixed(1)}%`);

        // Simpan state TERLEBIH DAHULU sebelum update history/economy
        setUserGameState(uid, gameState);

        // Auto-resolve jika blackjack
        if (playerBlackjack && botBlackjack) {
            gameState.status = 'finished';
            gameState.result = 'draw';
            gameState.winnings = gameState.bet;
            updatePlayerHistory(uid, 'draw', gameState.bet);
            updateHouseBalance(0);
            setUserGameState(uid, gameState);
        } else if (playerBlackjack) {
            gameState.status = 'finished';
            gameState.result = 'blackjack';
            gameState.winnings = Math.floor(gameState.bet * payoutMultiplier);
            updatePlayerHistory(uid, 'blackjack', gameState.bet);
            updateHouseBalance(-(gameState.winnings - gameState.bet));
            setUserGameState(uid, gameState);
        } else if (botBlackjack) {
            gameState.status = 'finished';
            gameState.result = 'lose';
            gameState.winnings = 0;
            updatePlayerHistory(uid, 'lose', gameState.bet);
            updateHouseBalance(gameState.bet);
            setUserGameState(uid, gameState);
        }

        return gameState;
    } catch (err) {
        console.error('[CREATE_GAME] Error:', err.message);
        throw err;
    }
}

function handleHit(userId) {
    try {
        const uid = normalizeUserId(userId);
        const gameState = getUserGameState(uid);

        if (!gameState || typeof gameState !== 'object') {
            return { error: 'No active game' };
        }
        if (gameState.status !== 'playing') {
            return { error: 'Game not active' };
        }

        const now = Date.now();
        if (gameState.lastAction && (now - new Date(gameState.lastAction).getTime()) < 2000) {
            return { error: 'Please wait...' };
        }
        gameState.lastAction = new Date().toISOString();
        gameState.cancelProtected = true;

        const card = drawWeightedCard(gameState.deck, gameState.playerScore, {
            isBot: false,
            userId: uid,
            bet: gameState.bet,
            balance: gameState.realBalance,
            isDoubled: gameState.doubled,
            playerScore: gameState.playerScore
        });

        if (!card) {
            return { error: 'Deck empty' };
        }

        gameState.playerCards.push(card);
        gameState.playerScore = calculateScore(gameState.playerCards);

        if (gameState.playerScore > 21) {
            gameState.status = 'finished';
            gameState.result = 'lose';
            gameState.winnings = 0;
            updatePlayerHistory(uid, 'lose', gameState.bet);
            updateHouseBalance(gameState.bet);
        }

        setUserGameState(uid, gameState);
        return { success: true, gameState: gameState, card: card };
    } catch (err) {
        console.error('[HIT] Error:', err.message);
        return { error: 'Internal error: ' + err.message };
    }
}

function handleStand(userId, botPlayCallback) {
    return new Promise(async (resolve) => {
        try {
            const uid = normalizeUserId(userId);
            const gameState = getUserGameState(uid);

            if (!gameState || typeof gameState !== 'object') {
                return resolve({ error: 'No active game' });
            }
            if (gameState.status !== 'playing') {
                return resolve({ error: 'Game not active' });
            }

            const now = Date.now();
            if (gameState.lastAction && (now - new Date(gameState.lastAction).getTime()) < 2000) {
                return resolve({ error: 'Please wait...' });
            }
            gameState.lastAction = new Date().toISOString();

            const context = {
                userId: uid,
                bet: gameState.bet,
                balance: gameState.realBalance,
                isDoubled: gameState.doubled
            };

            const botResult = await botPlay(
                gameState.deck, 
                gameState.botCards, 
                gameState.playerScore,
                context,
                botPlayCallback
            );

            gameState.botCards = botResult.cards;
            gameState.botScore = botResult.score;

            const payoutMultiplier = getBlackjackPayoutMultiplier();

            if (botResult.bust) {
                gameState.result = 'win';
                gameState.winnings = gameState.doubled ? gameState.bet * 2 : gameState.bet * 2;
                updatePlayerHistory(uid, 'win', gameState.bet);
                updateHouseBalance(-(gameState.winnings - gameState.bet));
            } else if (gameState.playerScore > gameState.botScore) {
                gameState.result = 'win';
                gameState.winnings = gameState.doubled ? gameState.bet * 2 : gameState.bet * 2;
                updatePlayerHistory(uid, 'win', gameState.bet);
                updateHouseBalance(-(gameState.winnings - gameState.bet));
            } else if (gameState.playerScore < gameState.botScore) {
                gameState.result = 'lose';
                gameState.winnings = 0;
                updatePlayerHistory(uid, 'lose', gameState.bet);
                updateHouseBalance(gameState.bet);
            } else {
                gameState.result = 'draw';
                gameState.winnings = gameState.bet;
                updatePlayerHistory(uid, 'draw', gameState.bet);
                updateHouseBalance(0);
            }

            gameState.status = 'finished';
            setUserGameState(uid, gameState);

            resolve({ success: true, gameState: gameState });
        } catch (err) {
            console.error('[STAND] Error:', err.message);
            resolve({ error: 'Internal error: ' + err.message });
        }
    });
}

// ============================================================
// 🎮 HANDLE DOUBLE - FIXED VERSION
// ============================================================

function handleDouble(userId) {
    try {
        const uid = normalizeUserId(userId);
        const gameState = getUserGameState(uid);

        if (!gameState || typeof gameState !== 'object') {
            return { error: 'No active game' };
        }
        if (gameState.status !== 'playing') {
            return { error: 'Game not active' };
        }

        if (!gameState.playerCards || gameState.playerCards.length !== 2) {
            return { error: 'Can only double on first turn' };
        }

        const gameMode = gameState.mode || 'demo';
        const currentBet = Number(gameState.bet) || 0;
        const currentBalance = Number(gameState.realBalance) || 0;

        if (gameMode === 'real' && currentBalance < currentBet * 2) {
            return { error: 'Insufficient balance' };
        }
        if (gameMode === 'demo' && 100000 < currentBet * 2) {
            return { error: 'Insufficient demo balance' };
        }

        const now = Date.now();
        if (gameState.lastAction && (now - new Date(gameState.lastAction).getTime()) < 2000) {
            return { error: 'Please wait...' };
        }
        gameState.lastAction = new Date().toISOString();

        // Update bet dan flag doubled
        gameState.doubled = true;
        gameState.bet = currentBet * 2;
        gameState.cancelProtected = true;

        // Update odds untuk double
        const odds = calculateBotWinrate(uid, gameState.bet, gameState.realBalance, true);
        gameState.oddsPhase = odds.phase;
        gameState.manipulationLog.push(`[DOUBLE] Phase: ${odds.phase}, BotWinrate: ${(odds.winrate * 100).toFixed(1)}%`);

        // SIMPAN STATE SETELAH DOUBLE TAPI SEBELUM DRAW KARTU
        setUserGameState(uid, gameState);

        // Draw kartu untuk player
        const card = drawWeightedCard(gameState.deck, gameState.playerScore, {
            isBot: false,
            userId: uid,
            bet: gameState.bet,
            balance: gameState.realBalance,
            isDoubled: true,
            playerScore: gameState.playerScore
        });

        if (card) {
            gameState.playerCards.push(card);
            gameState.playerScore = calculateScore(gameState.playerCards);
        }

        // SIMPAN STATE SETELAH DRAW KARTU
        setUserGameState(uid, gameState);

        // Jika player bust (>21), auto finish
        if (gameState.playerScore > 21) {
            gameState.status = 'finished';
            gameState.result = 'lose';
            gameState.winnings = 0;
            updatePlayerHistory(uid, 'lose', gameState.bet);
            updateHouseBalance(gameState.bet);
            setUserGameState(uid, gameState);
            return { success: true, gameState: gameState, autoFinish: true };
        }

        // Jika player dapat blackjack (21), auto resolve dengan bot
        if (gameState.playerScore === 21) {
            // Auto resolve - bot harus main
            return new Promise(async (resolve) => {
                try {
                    const context = {
                        userId: uid,
                        bet: gameState.bet,
                        balance: gameState.realBalance,
                        isDoubled: true
                    };

                    const botResult = await botPlay(
                        gameState.deck,
                        gameState.botCards,
                        gameState.playerScore,
                        context
                    );

                    gameState.botCards = botResult.cards;
                    gameState.botScore = botResult.score;

                    const payoutMultiplier = getBlackjackPayoutMultiplier();

                    if (botResult.bust) {
                        gameState.result = 'win';
                        gameState.winnings = gameState.bet * 2;
                        updatePlayerHistory(uid, 'win', gameState.bet);
                        updateHouseBalance(-(gameState.winnings - gameState.bet));
                    } else if (gameState.playerScore > gameState.botScore) {
                        gameState.result = 'win';
                        gameState.winnings = gameState.bet * 2;
                        updatePlayerHistory(uid, 'win', gameState.bet);
                        updateHouseBalance(-(gameState.winnings - gameState.bet));
                    } else if (gameState.playerScore < gameState.botScore) {
                        gameState.result = 'lose';
                        gameState.winnings = 0;
                        updatePlayerHistory(uid, 'lose', gameState.bet);
                        updateHouseBalance(gameState.bet);
                    } else {
                        gameState.result = 'draw';
                        gameState.winnings = gameState.bet;
                        updatePlayerHistory(uid, 'draw', gameState.bet);
                        updateHouseBalance(0);
                    }

                    gameState.status = 'finished';
                    setUserGameState(uid, gameState);

                    resolve({ success: true, gameState: gameState, autoFinish: true });
                } catch (err) {
                    console.error('[DOUBLE-AUTO] Error:', err.message);
                    resolve({ error: 'Internal error: ' + err.message });
                }
            });
        }

        // Normal case - player belum 21, lanjut ke stand
        setUserGameState(uid, gameState);
        return { success: true, gameState: gameState, autoFinish: false };
    } catch (err) {
        console.error('[DOUBLE] Error:', err.message);
        return { error: 'Internal error: ' + err.message };
    }
}

// ============================================================
// 🎨 UI FORMATTING (Professional & "Fair" Looking)
// ============================================================

/**
 * Merender tampilan visual Blackjack untuk UI Telegram/WhatsApp
 * Dioptimalkan untuk layar HP kecil agar tidak berantakan (wrapping).
 */
// ============================================================
// 🎨 UI HELPERS (Display Width & Safe Formatting)
// ============================================================

function getDisplayWidth(str) {
    if (!str) return 0;
    let width = 0;
    for (const char of String(str)) {
        const code = char.codePointAt(0);
        if ((code >= 0x1F300 && code <= 0x1F9FF) || 
            (code >= 0x2600 && code <= 0x26FF) ||
            (code >= 0x2700 && code <= 0x27BF) ||
            (code >= 0x2B00 && code <= 0x2BFF) ||
            code > 0xFFFF) {
            width += 2;
        } else {
            width += 1;
        }
    }
    return width;
}

function padDisplay(str, targetWidth, char) {
    char = char || ' ';
    const currentWidth = getDisplayWidth(str);
    const padLen = targetWidth - currentWidth;
    if (padLen <= 0) return str;
    return str + char.repeat(padLen);
}

// ============================================================
// 🎨 UI FORMATTING (Professional & "Fair" Looking)
// ============================================================

function formatGameScreen(gameState, hideBot) {
    hideBot = hideBot !== false;

    if (!gameState || typeof gameState !== 'object') {
        return [
            '╔══════════════════════════╗',
            '║     🎰 BLACKJACK 21      ║',
            '╚══════════════════════════╝',
            '',
            '⚠️ Game state tidak tersedia.'
        ].join("\n");
    }

    var status = gameState.status || 'unknown';
    var result = gameState.result;
    var bet = Number(gameState.bet) || 0;
    var mode = gameState.mode || 'demo';
    var playerCards = gameState.playerCards || [];
    var botCards = gameState.botCards || [];
    var winnings = Number(gameState.winnings) || 0;

    var playerHand = renderHandWithScore(playerCards, false);
    var botHand = hideBot && status === 'playing' 
        ? renderHandWithScore(botCards, true) 
        : renderHandWithScore(botCards, false);

    var payoutMult = typeof getBlackjackPayoutMultiplier === 'function' 
        ? getBlackjackPayoutMultiplier() 
        : 2.5;
    var payoutText = payoutMult === 2.5 ? '3:2' : (payoutMult === 2.2 ? '6:5' : '1:1');

    var CW = 22;

    var lines = [];
    lines.push('╔══════════════════════════╗');
    lines.push('║     🎰 BLACKJACK 21      ║');
    lines.push('╠══════════════════════════╣');
    lines.push('║ 🤖 BOT : ' + padDisplay(botHand, CW) + '║');
    lines.push('╠══════════════════════════╣');
    lines.push('║ 👤 ANDA: ' + padDisplay(playerHand, CW) + '║');
    lines.push('╠══════════════════════════╣');
    lines.push('║ 💰 Bet : ' + padDisplay('Rp ' + bet.toLocaleString('id-ID'), CW) + '║');
    lines.push('║ 🎮 Mode: ' + padDisplay(mode === 'demo' ? '🔹 DEMO' : '🔸 REAL', CW) + '║');
    lines.push('║ 🎁 BJ  : ' + padDisplay(payoutText, CW) + '║');
    lines.push('╚══════════════════════════╝');

    if (status === 'finished' || status === 'cancelled') {
        lines.push('');
        if (result === 'win') {
            lines.push('🏆 *KAMU MENANG!*');
            lines.push('💰 Dapat: *Rp ' + winnings.toLocaleString('id-ID') + '*');
        } else if (result === 'lose') {
            lines.push('💔 *KAMU KALAH!*');
            if (gameState.cancelPenalty) {
                lines.push('⛔ _Cancel dilarang setelah aksi_');
            }
            lines.push('💸 Hilang: *Rp ' + bet.toLocaleString('id-ID') + '*');
        } else if (result === 'draw') {
            lines.push('🤝 *SERI!*');
            lines.push('💵 Bet kembali: *Rp ' + bet.toLocaleString('id-ID') + '*');
        } else if (result === 'blackjack') {
            lines.push('🃏 *BLACKJACK! (' + payoutText + ')*');
            lines.push('💰 Dapat: *Rp ' + winnings.toLocaleString('id-ID') + '*');
        } else if (result === 'cancelled') {
            if (gameState.cancelPenalty) {
                lines.push('❌ *CANCEL DITOLAK*');
                lines.push('💸 Denda: *Rp ' + bet.toLocaleString('id-ID') + '*');
            } else {
                lines.push('✅ *DIBATALKAN*');
                lines.push('💵 Bet kembali: *Rp ' + bet.toLocaleString('id-ID') + '*');
            }
        }
    }

    return lines.join("\n");
}

function getGameKeyboard(gameState) {
    if (!gameState || typeof gameState !== 'object' || gameState.status !== 'playing') {
        return {
            inline_keyboard: [
                [{ text: '🎮 Main Lagi', callback_data: 'game_blackjack_menu' }],
                [{ text: '🏠 Menu Utama', callback_data: 'back_customer' }]
            ]
        };
    }

    const buttons = [];
    buttons.push([
        { text: '🃏 Hit', callback_data: 'game_hit' },
        { text: '✋ Stand', callback_data: 'game_stand' }
    ]);

    

    return { inline_keyboard: buttons };
}

function getBetKeyboard(mode) {
    const prefix = mode === 'demo' ? 'game_bet_demo' : 'game_bet_real';
    return {
        inline_keyboard: [
            [
                { text: 'Rp 2.000', callback_data: `${prefix}_2000` },
                { text: 'Rp 5.000', callback_data: `${prefix}_5000` },
                { text: 'Rp 10.000', callback_data: `${prefix}_10000` }
            ],
            [
                { text: 'Rp 20.000', callback_data: `${prefix}_20000` },
                { text: '⌨️ Custom', callback_data: `${prefix}_custom` }
            ],
            [
                { text: '🔙 Kembali', callback_data: 'game_blackjack_menu' }
            ]
        ]
    };
}

function getModeKeyboard() {
    return {
        inline_keyboard: [
            [
                { text: '💰 Main dengan Saldo', callback_data: 'game_mode_real' },
                { text: '🎮 Demo (Rp 100.000)', callback_data: 'game_mode_demo' }
            ],
            [
                { text: '❓ Cara Main', callback_data: 'bj_help' },
                { text: '🔙 Kembali', callback_data: 'back_customer' }
            ]
        ]
    };
}

function getGameMenuKeyboard(balance) {
    return {
        inline_keyboard: [
            [{ text: '🃏 BlackJack', callback_data: 'game_blackjack_start' }],
            [{ text: '🔙 Kembali', callback_data: 'back_customer' }]
        ]
    };
}

// ============================================================
// 📊 STATISTICS & ANALYTICS
// ============================================================

function getGameStats(userId) {
    const history = getPlayerHistory(userId);
    const totalGames = history.totalWins + history.totalLosses + history.totalDraws;

    if (totalGames === 0) {
        return null;
    }

    const winRate = totalGames > 0 ? ((history.totalWins / totalGames) * 100).toFixed(1) : 0;

    return {
        totalGames,
        wins: history.totalWins,
        losses: history.totalLosses,
        draws: history.totalDraws,
        winRate,
        winStreak: history.winStreak,
        loseStreak: history.loseStreak,
        highestBet: history.highestBet,
        totalWagered: history.totalWagered,
        currentPhase: history.winStreak >= 3 ? '🔴 DRAIN ACTIVE' : (history.loseStreak >= 2 ? '🟢 HOOK ACTIVE' : '⚪ NORMAL')
    };
}

function formatStats(userId) {
    const stats = getGameStats(userId);
    if (!stats) return 'Belum ada data permainan.';

    text += `🎮 Total Game: ${stats.totalGames}\n`;
    text += `✅ Menang: ${stats.wins}\n`;
    text += `❌ Kalah: ${stats.losses}\n`;
    text += `🤝 Seri: ${stats.draws}\n`;
    text += `📈 Win Rate: ${stats.winRate}% \n\n`;
    text += `🔥 Win Streak: ${stats.winStreak}\n`;
    text += `💀 Lose Streak: ${stats.loseStreak}\n`;
    text += `💰 Total Taruhan: Rp ${(Number(stats.totalWagered) || 0).toLocaleString('id-ID')}\n`;
    text += `🏆 Taruhan Tertinggi: Rp ${(Number(stats.highestBet) || 0).toLocaleString('id-ID')}\n\n`;
    text += `${stats.currentPhase}`;

    return text;
}

// ============================================================
// 🧹 CLEANUP
// ============================================================

function cleanupOldGames(maxAgeHours = 24) {
    const state = loadGameState();
    const now = Date.now();
    let cleaned = 0;

    for (const [key, gameState] of Object.entries(state)) {
        if (key.endsWith('_history')) continue;
        if (!gameState || !gameState.createdAt) {
            delete state[key];
            cleaned++;
            continue;
        }

        const gameTime = new Date(gameState.createdAt).getTime();
        const ageHours = (now - gameTime) / (1000 * 60 * 60);

        if (ageHours > maxAgeHours) {
            delete state[key];
            cleaned++;
        }
    }

    if (cleaned > 0) {
        saveGameState(state);
        console.log(`[GAME] Cleaned up ${cleaned} old games`);
    }

    return cleaned;
}

setInterval(() => cleanupOldGames(), 60 * 60 * 1000);

// ============================================================
// 📦 EXPORTS
// ============================================================

module.exports = {
    generateDeck,
    drawCard,
    drawWeightedCard,
    calculateScore,
    renderHand,
    renderHandWithScore,
    shouldBotWin,
    calculateBotWinrate,

    createGame,
    handleHit,
    handleStand,
    botPlay,

    getUserGameState,
    setUserGameState,
    clearUserGameState,
    loadGameState,
    saveGameState,

    getPlayerHistory,
    updatePlayerHistory,
    resetSessionStats,

    loadHouseState,
    saveHouseState,
    updateHouseBalance,
    getBlackjackPayoutMultiplier,

    formatGameScreen,
    getGameKeyboard,
    getBetKeyboard,
    getModeKeyboard,
    getGameMenuKeyboard,
    formatStats,

    getGameStats,
    cleanupOldGames
};