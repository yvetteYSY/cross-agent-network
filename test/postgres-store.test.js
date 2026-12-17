import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PostgresStore } from '../src/postgres-store.js';

const databaseUrl = process.env.CROSS_AGENT_NETWORK_TEST_DATABASE_URL;

test('PostgresStore persists state and serializes concurrent writers', {
  skip: !databaseUrl,
}, async () => {
  const first = new PostgresStore(databaseUrl, { ssl: false, maxConnections: 4 });
  const second = new PostgresStore(databaseUrl, { ssl: false, maxConnections: 4 });
  try {
    await first.load();
    await second.load();
    await first.mutate((state) => {
      state.system.postgres_test_counter = 0;
      state.system.postgres_test_marker = 'durable';
    });
    await Promise.all(Array.from({ length: 20 }, (_, index) => {
      const store = index % 2 === 0 ? first : second;
      return store.mutate((state) => {
        state.system.postgres_test_counter += 1;
      });
    }));
    const persisted = await second.read((state) => ({
      counter: state.system.postgres_test_counter,
      marker: state.system.postgres_test_marker,
    }));
    assert.deepEqual(persisted, { counter: 20, marker: 'durable' });
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
  }
});
