// public/js/mastermind.js: the Woordle game (internally still "Mastermind").
// The server decides everything about the word; this page only shows the
// board, sends guesses and colours tiles and keys with the feedback.

const WORD_LENGTH = 5;
const MAX_GUESSES = 6;
const FLIP_STEP = 280; // ms between flipping tiles of one row
const STATE_PRIORITY = { incorrect: 1, misplaced: 2, correct: 3 };

const boardEl = document.getElementById('board');
const keyboardEl = document.getElementById('keyboard');
const statusLine = document.getElementById('status-line');

const game = {
    date: null,         // null: today's word; otherwise yesterday's 'YYYY-MM-DD', being caught up
    day: null,          // 'YYYY-MM-DD' the board is for (sent with every guess, also when it's today)
    guesses: [],        // submitted words
    feedback: [],       // per word: ['correct' | 'misplaced' | 'incorrect', ...]
    current: '',        // the word being typed
    finished: false,
    success: false,
    answer: null,
    busy: false         // a guess is being sent or revealed: ignore input
};

const hint = { available: false, remaining: 0, total: 0, text: null };
const keyState = {};    // letter -> best state seen
let catchUpDate = null; // yesterday's date while its word can still be caught up

// ---------- Board ----------

function buildBoard() {
    for (let r = 0; r < MAX_GUESSES; r++) {
        const row = document.createElement('div');
        row.className = 'board-row';
        row.setAttribute('role', 'row');
        for (let c = 0; c < WORD_LENGTH; c++) {
            const tile = document.createElement('div');
            tile.className = 'tile';
            tile.setAttribute('role', 'gridcell');
            row.appendChild(tile);
        }
        boardEl.appendChild(row);
    }
}

function rowEl(index) {
    return boardEl.children[index];
}

function renderCurrentRow() {
    const tiles = rowEl(game.guesses.length).children;
    for (let i = 0; i < WORD_LENGTH; i++) {
        const letter = game.current[i] || '';
        if (tiles[i].textContent !== letter && letter) {
            tiles[i].classList.remove('pop');
            void tiles[i].offsetWidth; // restart the animation
            tiles[i].classList.add('pop');
        }
        tiles[i].textContent = letter;
        tiles[i].classList.toggle('filled', !!letter);
    }
}

function paintRow(index, word, feedback) {
    [...rowEl(index).children].forEach((tile, i) => {
        tile.textContent = word[i];
        tile.className = `tile ${feedback[i]}`;
    });
}

// Flip the tiles one by one; resolves when the last one has its colour
function revealRow(index, word, feedback) {
    const tiles = [...rowEl(index).children];
    return new Promise((resolve) => {
        tiles.forEach((tile, i) => {
            setTimeout(() => {
                tile.classList.add('flip');
                // Change colour halfway, when the tile is edge-on
                setTimeout(() => {
                    tile.className = `tile flip ${feedback[i]}`;
                    updateKey(word[i], feedback[i]);
                }, 250);
                tile.addEventListener('animationend', () => {
                    tile.classList.remove('flip');
                    if (i === tiles.length - 1) resolve();
                }, { once: true });
            }, i * FLIP_STEP);
        });
    });
}

function shakeRow(index) {
    const row = rowEl(index);
    row.classList.remove('shake');
    void row.offsetWidth;
    row.classList.add('shake');
    row.addEventListener('animationend', () => row.classList.remove('shake'), { once: true });
}

function bounceRow(index) {
    [...rowEl(index).children].forEach((tile, i) => {
        setTimeout(() => tile.classList.add('bounce'), i * 100);
    });
}

// ---------- Keyboard ----------

const KEY_ROWS = [
    'qwertyuiop'.split(''),
    'asdfghjkl'.split(''),
    ['enter', ...'zxcvbnm'.split(''), 'backspace']
];

function buildKeyboard() {
    KEY_ROWS.forEach((keys, rowIndex) => {
        const row = document.createElement('div');
        row.className = 'keyboard-row';
        if (rowIndex === 1) row.appendChild(Object.assign(document.createElement('span'), { className: 'keyboard-spacer' }));
        keys.forEach((key) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'key';
            button.dataset.key = key;
            if (key === 'enter') {
                button.textContent = 'Enter';
                button.classList.add('wide');
            } else if (key === 'backspace') {
                button.textContent = '⌫';
                button.classList.add('wide');
                button.setAttribute('aria-label', 'Wissen');
            } else {
                button.textContent = key;
            }
            row.appendChild(button);
        });
        if (rowIndex === 1) row.appendChild(Object.assign(document.createElement('span'), { className: 'keyboard-spacer' }));
        keyboardEl.appendChild(row);
    });
    keyboardEl.addEventListener('click', (event) => {
        const button = event.target.closest('.key');
        if (button) {
            button.blur(); // so a later Enter on a real keyboard doesn't "click" it again
            handleKey(button.dataset.key);
        }
    });
}

// A key keeps its best colour: green beats yellow beats grey
function updateKey(letter, state) {
    if ((STATE_PRIORITY[state] || 0) <= (STATE_PRIORITY[keyState[letter]] || 0)) return;
    keyState[letter] = state;
    const button = keyboardEl.querySelector(`[data-key="${letter}"]`);
    if (button) button.className = `key ${state}`;
}

function handleKey(key) {
    if (game.finished || game.busy) return;
    if (key === 'enter') {
        submitCurrent();
    } else if (key === 'backspace') {
        game.current = game.current.slice(0, -1);
        renderCurrentRow();
    } else if (/^[a-z]$/.test(key) && game.current.length < WORD_LENGTH) {
        game.current += key;
        renderCurrentRow();
    }
}

document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return; // leave shortcuts like Cmd+R alone
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
    const key = event.key.toLowerCase();
    if (key === 'enter') {
        event.preventDefault();
        handleKey('enter');
    } else if (key === 'backspace' || key === 'delete') {
        handleKey('backspace');
    } else if (/^[a-z]$/.test(key)) {
        handleKey(key);
    }
});

// ---------- Guessing ----------

async function submitCurrent() {
    if (game.busy) return;
    // Midnight may have passed since the board was loaded
    const word = game.current;
    await checkNewDay();
    if (game.finished) return;
    if (game.current !== word) {
        game.current = word; // a new, empty board: keep what was typed
        renderCurrentRow();
    }
    const rowIndex = game.guesses.length;
    if (word.length < WORD_LENGTH) {
        toast('Niet genoeg letters');
        shakeRow(rowIndex);
        return;
    }
    if (game.guesses.includes(word)) {
        toast('Dit woord heb je al geprobeerd');
        shakeRow(rowIndex);
        return;
    }

    game.busy = true;
    let data;
    try {
        data = await api('/api/submit-guess', { method: 'POST', body: { guess: word, date: game.day } });
    } catch (error) {
        // Nothing was stored: the row stays as it is so the player can try again
        toast(error.status === 400 ? error.message : 'Je poging kon niet worden verstuurd. Probeer het nog eens.',
            { type: 'error' });
        shakeRow(rowIndex);
        game.busy = false;
        if (error.data && error.data.expired) await startToday();
        return;
    }

    game.guesses.push(word);
    game.feedback.push(data.feedback);
    game.current = '';
    await revealRow(rowIndex, word, data.feedback);
    statusLine.textContent = describeRow(word, data.feedback);

    if (data.finished) {
        game.finished = true;
        game.success = data.correct;
        game.answer = data.answer || null;
        if (game.date) catchUpDate = null;
        onFinished(true);
    }
    game.busy = false;
    // The server's clock decides: midnight passed even if this device didn't notice
    if (data.late && !game.date) continueAfterMidnight();
    updateHintButton();
    updateCatchUpControls();
}

function describeRow(word, feedback) {
    const names = { correct: 'goed', misplaced: 'verkeerde plek', incorrect: 'niet in het woord' };
    return [...word].map((letter, i) => `${letter.toUpperCase()} ${names[feedback[i]]}`).join(', ');
}

function onFinished(justNow) {
    document.getElementById('result-button').classList.remove('hidden');
    document.getElementById('hint-toggle').classList.add('hidden');
    if (!justNow) return;
    const lastRow = game.guesses.length - 1;
    if (game.success) {
        const praise = ['Geniaal!', 'Fantastisch!', 'Geweldig!', 'Knap gedaan!', 'Goed zo!', 'Pfoe, op het nippertje!'];
        toast(praise[lastRow] || 'Gefeliciteerd!', { type: 'success' });
        bounceRow(lastRow);
        if (typeof confetti === 'function') confetti({ particleCount: 120, spread: 70, origin: { y: 0.6 } });
    } else {
        toast(`Helaas! Het woord was ${(game.answer || '?').toUpperCase()}`, { duration: 4000 });
    }
    setTimeout(openEndModal, game.success ? 1800 : 2200);
}

// ---------- Modals ----------

function openModal(id) {
    const modal = document.getElementById(id);
    modal.classList.remove('hidden');
    modal.querySelector('.modal-close').focus();
}

function closeModal(modal) {
    modal.classList.add('hidden');
}

document.querySelectorAll('.modal-backdrop').forEach((modal) => {
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('[data-close]')) closeModal(modal);
    });
});
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach(closeModal);
});

let countdownTimer = null;

// Seconds until midnight in the Netherlands, when the next word starts
function secondsUntilNextWord() {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    const get = (type) => Number(parts.find(p => p.type === type).value);
    return 24 * 3600 - (get('hour') * 3600 + get('minute') * 60 + get('second'));
}

function startCountdown() {
    const el = document.getElementById('countdown');
    const tick = () => {
        const left = secondsUntilNextWord();
        const h = Math.floor(left / 3600);
        const m = Math.floor((left % 3600) / 60);
        const s = left % 60;
        el.textContent = `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };
    tick();
    clearInterval(countdownTimer);
    countdownTimer = setInterval(tick, 1000);
}

async function openEndModal() {
    document.getElementById('end-title').textContent = game.success ? 'Gefeliciteerd! 🎉' : 'Helaas…';
    document.getElementById('end-answer').innerHTML = game.answer
        ? `Het woord was <strong>${escapeHtml(game.answer)}</strong>${game.success ? ` · ${game.guesses.length}/6` : ''}`
            + (game.date ? '<br>Ingehaald: 1 punt minder dan normaal' : '')
        : '';
    document.getElementById('compare-link').href = game.date ? `/mastermind/compare?date=${game.date}` : '/mastermind/compare';
    openModal('end-modal');
    startCountdown();
    try {
        const { stats } = await api('/api/get-stats');
        renderStatTiles(document.getElementById('end-stats'), stats);
        renderDistribution(document.getElementById('end-distribution'), stats.guessDistribution,
            game.success ? game.guesses.length : null);
    } catch (error) {
        console.error('Failed to load stats:', error);
    }
}

// ---------- Sharing ----------

function shareText() {
    const day = game.date ? new Date(`${game.date}T12:00:00`) : new Date();
    const date = day.toLocaleDateString('nl-NL', { day: 'numeric', month: 'long' });
    const score = game.success ? `${game.guesses.length}/6` : 'X/6';
    const grid = game.feedback
        .map(row => row.map(state => ({ correct: '🟩', misplaced: '🟨' }[state] || '⬜')).join(''))
        .join('\n');
    return `Woordle ${date} ${score}\n\n${grid}\n\n${location.origin}/woordle`;
}

async function shareResults() {
    const text = shareText();
    if (navigator.share) {
        try {
            await navigator.share({ text });
            return;
        } catch (error) {
            if (error.name === 'AbortError') return;
        }
    }
    try {
        await navigator.clipboard.writeText(text);
        toast('Resultaat gekopieerd! Plak het in een berichtje.', { type: 'success' });
    } catch (error) {
        toast('Delen is niet gelukt.', { type: 'error' });
    }
}

// ---------- Hints from Ollie ----------

function updateHintButton() {
    const toggle = document.getElementById('hint-toggle');
    // Ollie only gives hints for today's word, not for a day being caught up
    toggle.classList.toggle('hidden', !hint.available || game.finished || !!game.date);

    const button = document.getElementById('request-hint-btn');
    const response = document.getElementById('hint-response');
    document.getElementById('hint-quota').textContent =
        `${hint.total - hint.remaining} van ${hint.total} hints gebruikt deze maand`;

    response.classList.toggle('hidden', !hint.text);
    // Ollie sometimes marks letters as **T**: show those in bold
    response.innerHTML = escapeHtml(hint.text || '').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    if (hint.text) {
        button.textContent = 'Je hebt vandaag al een hint gekregen';
        button.disabled = true;
    } else if (hint.remaining === 0) {
        button.textContent = 'Geen hints meer deze maand';
        button.disabled = true;
    } else if (game.guesses.length === 0) {
        button.textContent = 'Doe eerst een poging';
        button.disabled = true;
    } else {
        button.textContent = 'Vraag een hint';
        button.disabled = false;
    }
}

async function loadHintStatus() {
    try {
        const data = await api('/api/mastermind/hint-status');
        hint.available = data.available;
        hint.remaining = data.hintsRemaining;
        hint.total = data.totalHints;
        hint.text = data.todayHint;
    } catch (error) {
        hint.available = false;
    }
    updateHintButton();
}

async function requestHint() {
    await checkNewDay();
    // No longer today's word (the hint button is gone), or a new empty board
    if (game.date || game.finished || game.guesses.length === 0) return;
    const button = document.getElementById('request-hint-btn');
    const loading = document.getElementById('hint-loading');
    button.classList.add('hidden');
    loading.classList.remove('hidden');
    try {
        const data = await api('/api/mastermind/request-hint', { method: 'POST', body: { date: game.day } });
        hint.text = data.hint;
        hint.remaining = data.hintsRemaining;
    } catch (error) {
        toast(error.message, { type: 'error' });
    }
    loading.classList.add('hidden');
    button.classList.remove('hidden');
    updateHintButton();
}

// ---------- Catching up yesterday ----------

// Yesterday's word is opened with /mastermind?gisteren (from the results page
// or the reminder on the home screen); while catching up the title says so
// and a button leads back to today's word.
function updateCatchUpControls() {
    const catchingUp = !!game.date;
    document.getElementById('back-to-today').classList.toggle('hidden', !catchingUp);
    document.querySelector('.site-title').textContent = catchingUp ? 'Woordle van gisteren' : 'Woordle';
    fitBoard();
}

// Empty board and keyboard, before showing another day's game
function resetGame() {
    Object.assign(game, { guesses: [], feedback: [], current: '', finished: false, success: false, answer: null });
    Object.keys(keyState).forEach(letter => delete keyState[letter]);
    keyboardEl.querySelectorAll('.key').forEach(key => key.classList.remove('correct', 'misplaced', 'incorrect'));
    boardEl.querySelectorAll('.tile').forEach(tile => {
        tile.textContent = '';
        tile.className = 'tile';
    });
    document.getElementById('result-button').classList.add('hidden');
}

async function switchDay(date) {
    if (game.busy) return;
    resetGame();
    await loadGame(date);
    if (date) toast('Je speelt het woord van gisteren: 1 punt minder', { duration: 3500 });
}

// ---------- Midnight ----------

// 'YYYY-MM-DD' in the Netherlands, where the word changes at midnight
function dutchToday() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
}

function previousDay(date) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
}

// A game started before midnight goes on with the same word: from now on it
// counts as catching up yesterday (1 point less), like /mastermind?gisteren
function continueAfterMidnight() {
    game.date = game.day;
    catchUpDate = game.day;
    hint.text = null;
    toast(game.finished
        ? 'Het was net na middernacht: dit telt als het woord van gisteren inhalen, 1 punt minder.'
        : 'Het is middernacht geweest. Je speelt het woord van gisteren af, voor 1 punt minder.',
        { duration: 5000 });
    updateHintButton();
    updateCatchUpControls();
}

// Show today's (new) word on an empty board
async function startToday() {
    game.busy = true;
    resetGame();
    await loadGame(null);
    game.busy = false;
    await loadHintStatus();
}

// Called before every guess or hint, when the page comes back into view and
// every half minute: has a new day started since the board was loaded?
// Today's board without guesses (or any board from before yesterday) moves to
// the new word; a game in progress is finished as yesterday's word. Yesterday's
// word being caught up and a finished game stay on screen.
async function checkNewDay() {
    if (!game.day || game.finished) return;
    const today = dutchToday();
    if (game.day >= today) return;
    if (game.day === previousDay(today)) {
        if (game.date) return; // catching up yesterday on purpose, also while the board is still empty
        if (game.guesses.length > 0) {
            continueAfterMidnight();
            return;
        }
    }
    toast('Het is middernacht geweest: er is een nieuw woord!', { duration: 4000 });
    await startToday();
}

function watchForNewDay() {
    const check = () => {
        if (!game.busy && !document.hidden) checkNewDay();
    };
    setInterval(check, 30000);
    document.addEventListener('visibilitychange', check);
}

// ---------- Start ----------

// Load the game of today (date null) or of yesterday (catching up)
async function loadGame(date = null) {
    game.date = date;
    game.day = null;
    try {
        const data = await api(date ? `/api/load-game-state?date=${date}` : '/api/load-game-state');
        game.day = data.date;
        catchUpDate = data.catchUpDate || null;
        if (data.success) {
            const state = data.state;
            state.guesses.forEach((word, i) => {
                game.guesses.push(word.toLowerCase());
                game.feedback.push(state.feedback[i]);
                paintRow(i, word.toLowerCase(), state.feedback[i]);
                [...word.toLowerCase()].forEach((letter, j) => updateKey(letter, state.feedback[i][j]));
            });
            if (state.finished) {
                game.finished = true;
                game.success = state.success;
                game.answer = state.answer || null;
                onFinished(false);
            }
        }
    } catch (error) {
        toast(error.message, { type: 'error' });
    }
    updateHintButton();
    updateCatchUpControls();
}

// ---------- Fit on one screen ----------

// Size the tiles (and on short screens the keys) so header, board, buttons
// and keyboard all fit in the visible part of the screen, also on phones
// where the browser's own bars take part of the height.
function fitBoard() {
    const body = document.body;
    const viewportHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const keyHeight = viewportHeight < 600 ? 44 : viewportHeight < 720 ? 48 : 54;
    body.style.setProperty('--key-height', `${keyHeight}px`);

    const layout = document.querySelector('.game-layout');
    const style = getComputedStyle(layout);
    const header = document.querySelector('.site-header').offsetHeight;
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const gap = parseFloat(style.rowGap) || 10;
    const actions = document.querySelector('.game-actions').offsetHeight;
    const keyboard = keyboardEl.offsetHeight;
    const boardGap = 6;

    const free = viewportHeight - header - padding - actions - keyboard - gap * 2;
    const byHeight = (free - boardGap * (MAX_GUESSES - 1)) / MAX_GUESSES;
    const byWidth = (Math.min(window.innerWidth, 520) - 16 - boardGap * (WORD_LENGTH - 1)) / WORD_LENGTH;
    const tile = Math.max(30, Math.min(62, Math.floor(Math.min(byHeight, byWidth))));
    body.style.setProperty('--tile', `${tile}px`);
}

buildBoard();
buildKeyboard();
fitBoard();
window.addEventListener('resize', fitBoard);
if (window.visualViewport) window.visualViewport.addEventListener('resize', fitBoard);
if (document.fonts) document.fonts.ready.then(fitBoard);
document.getElementById('help-button').addEventListener('click', () => openModal('help-modal'));
document.getElementById('hint-toggle').addEventListener('click', () => openModal('hint-modal'));
document.getElementById('request-hint-btn').addEventListener('click', requestHint);
document.getElementById('result-button').addEventListener('click', openEndModal);
document.getElementById('share-button').addEventListener('click', shareResults);
document.getElementById('back-to-today').addEventListener('click', () => switchDay(null));
// /mastermind?gisteren opens yesterday's word straight away, if it can still be caught up.
// The address is set back to /mastermind, so a reload shows today's word.
const wantsYesterday = new URLSearchParams(location.search).has('gisteren');
if (wantsYesterday) history.replaceState(null, '', location.pathname);
loadGame().then(async () => {
    if (!wantsYesterday) return;
    if (catchUpDate) await switchDay(catchUpDate);
    else toast('Het woord van gisteren kun je niet meer spelen.');
}).then(loadHintStatus).then(watchForNewDay);

// First visit: explain the game once
try {
    if (!localStorage.getItem('woordleHelpSeen')) {
        openModal('help-modal');
        localStorage.setItem('woordleHelpSeen', '1');
    }
} catch (e) {
    // Storage unavailable: skip
}
