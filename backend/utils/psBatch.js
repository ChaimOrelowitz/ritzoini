// One AI review batch: learn from new feedback, then review the next waiting
// notes. Shared by the Co-Sign page (routes/peerSupervision.js) and the notes
// bot API (routes/notesBot.js) so only one batch runs at a time, whoever
// started it — two at once would review, and bill for, the same notes twice.

const { buildPsEngine } = require('./psEngine');
const { reviewBatch } = require('./psIngest');
const { maybeLearn } = require('./psLearning');

let running = false;
const isBatchRunning = () => running;

async function runReviewBatch({ size = 10, ids = null, report = () => {} } = {}) {
  if (running) throw Object.assign(new Error('A review batch is already running.'), { code: 'BUSY' });
  running = true;
  try {
    report('Checking for new feedback...', 3);
    const learn = await maybeLearn(await buildPsEngine(), { report: msg => report(msg, 10) });
    // Rebuilt after learning so the reviews use the instructions just edited.
    const engine = await buildPsEngine();
    report('Starting reviews...', 28);
    const stats = await reviewBatch(engine, { size, ids, onProgress: report });
    stats.learned = learn.learned;
    stats.tidied  = learn.tidied;
    if (learn.waiting) stats.learnWaiting = learn.waiting;
    if (learn.error) stats.learnError = learn.error;
    if (learn.tidyError) stats.tidyError = learn.tidyError;
    console.log(`[PS batch] reviewed=${stats.reviewed} aiCalls=${engine.aiCallCount} learned=${learn.learned} remaining=${stats.remaining}`);
    return stats;
  } finally { running = false; }
}

module.exports = { runReviewBatch, isBatchRunning };
