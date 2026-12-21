// Shared conversation state contract; keep both function copies identical.
// Legacy booleans are converted once into a synthetic first event. New writes never
// clear the sender's read position: sending is not evidence of having read anything.
function normalizedState(raw = {}, participants = []) {
    const state = { ...raw };
    delete state._id;
    if (!Number.isSafeInteger(state.latestSeq)) {
        state.latestSeq = state.latestText ? 1 : 0;
        state.lastIncomingSeqByUser = {};
        state.readSeqByUser = {};
        for (const id of new Set([...participants, ...(state.unreadForUserIds || [])])) {
            state.lastIncomingSeqByUser[id] = (state.unreadForUserIds || []).includes(id) ? state.latestSeq : 0;
            state.readSeqByUser[id] = 0;
        }
    }
    state.lastIncomingSeqByUser = { ...(state.lastIncomingSeqByUser || {}) };
    state.readSeqByUser = { ...(state.readSeqByUser || {}) };
    return state;
}

function hasUnread(state, userId) {
    const value = normalizedState(state || {});
    return (value.lastIncomingSeqByUser[userId] || 0) > (value.readSeqByUser[userId] || 0);
}

module.exports = { normalizedState, hasUnread };
