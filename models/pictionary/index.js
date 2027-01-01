const gameManager = require('./gameManager');
const wordManager = require('./wordManager');
const drawingManager = require('./drawingManager');
const guessesManager = require('./guessesManager');
const scoringManager = require('./scoringManager');
const ratingsManager = require('./ratingsManager');
const gradeSuggester = require('./gradeSuggester');
const notifications = require('./notifications');

module.exports = {
  ...gameManager,
  ...wordManager,
  ...drawingManager,
  ...guessesManager,
  ...scoringManager,
  ...ratingsManager,
  ...gradeSuggester,
  ...notifications
};