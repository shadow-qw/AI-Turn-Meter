import test from 'node:test';
import assert from 'node:assert/strict';

import { TurnStore } from '../packages/daemon/src/store.mjs';

test('card month metrics cover the calendar month, not the trailing 30 days', () => {
  const store = new TurnStore(':memory:');
  try {
    // On the last day of a 31-day month, the 1st falls outside the trailing 30-day window.
    const nowMs = new Date(2026, 9, 31, 12, 0, 0).getTime();
    const addTurn = (turnUid, completedAtMs, totalInputTokens) =>
      store.upsertTurn({
        turnUid,
        tool: 'claude',
        host: 'claude-local',
        sessionId: turnUid,
        turnId: turnUid,
        model: 'claude-opus-5-5',
        completedAtMs,
        totalInputTokens,
        cacheReadTokens: 0,
        outputTokens: 100,
        tps: 100,
      });

    addTurn('month-start', new Date(2026, 9, 1, 10, 0, 0).getTime(), 1_000);
    addTurn('previous-month', new Date(2026, 8, 30, 10, 0, 0).getTime(), 2_000);
    addTurn('in-both-windows', new Date(2026, 9, 2, 10, 0, 0).getTime(), 3_000);
    addTurn('today', nowMs - 60_000, 4_000);

    const cards = store.buildCardsByTool(nowMs);
    assert.equal(cards.all.month.turnCount, 3);
    assert.equal(cards.all.month.totalTokens, 8_300);
    assert.ok(cards.all.month.costUsd > 0);
    assert.equal(cards.all.days30.turnCount, 2);
    assert.equal(cards.all.days30.totalTokens, 7_200);
    assert.equal(cards.claude.month.turnCount, 3);
  } finally {
    store.close();
  }
});
