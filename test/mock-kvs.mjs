/**
 * Faithful in-memory test double for `@forge/kvs` Custom Entity Store & transactions.
 * Matches `@forge/kvs` FilterItem shape (`{ field, condition, values }`) and
 * `index(name, { partition })` query shape, deep-cloning all values on read/write
 * and enforcing optimistic locking + single-operation-per-key transaction rules.
 */
export function createMockKvs() {
  const plain = new Map();
  const entities = new Map([
    ['decision', new Map()],
    ['watchlink', new Map()],
    ['reconcile-failure', new Map()],
  ]);

  function getBucket(entityName) {
    if (!entities.has(entityName)) entities.set(entityName, new Map());
    return entities.get(entityName);
  }

  function matchesFilter(existing, filter) {
    if (!filter) return true;
    const items = filter.filters();
    for (const item of items) {
      const val = existing ? existing[item.property] : undefined;
      const condName = item.condition;
      const target = item.values?.[0];
      if (condName === 'NOT_EXISTS' && val !== undefined) return false;
      if (condName === 'EXISTS' && val === undefined) return false;
      if (condName === 'EQUAL_TO' && val !== target) return false;
      if (condName === 'NOT_EQUAL_TO' && val === target) return false;
    }
    return true;
  }

  return {
    async get(key) {
      return plain.has(key) ? structuredClone(plain.get(key)) : undefined;
    },
    async set(key, value) {
      plain.set(key, structuredClone(value));
    },
    async delete(key) {
      plain.delete(key);
    },
    entity(entityName) {
      const bucket = getBucket(entityName);
      return {
        async get(key) {
          return bucket.has(key) ? structuredClone(bucket.get(key)) : undefined;
        },
        query() {
          let partitionValues = null;
          let rangeClause = null;
          let pageLimit = 50;
          let startOffset = 0;
          return {
            index(_name, options) {
              partitionValues = options?.partition || null;
              return this;
            },
            where(clause) {
              rangeClause = clause;
              return this;
            },
            limit(n) {
              pageLimit = n;
              return this;
            },
            cursor(c) {
              startOffset = Number(c || 0);
              return this;
            },
            async getMany() {
              const all = [];
              const entries = [...bucket.entries()].sort(([a], [b]) => a.localeCompare(b));
              for (const [k, v] of entries) {
                if (partitionValues) {
                  const targetVal = partitionValues[0];
                  const matchesPartition =
                    (entityName === 'watchlink' && v.linkedKey === targetVal) ||
                    (entityName === 'decision' && v.schemaVersion === targetVal) ||
                    (entityName === 'reconcile-failure' && v.status === targetVal);
                  if (!matchesPartition) continue;
                }
                if (rangeClause?.condition === 'GREATER_THAN') {
                  const minKey = rangeClause.values?.[0];
                  const itemKey = v.decisionKey || k;
                  if (itemKey <= minKey) continue;
                }
                all.push({ key: k, value: structuredClone(v) });
              }
              const slice = all.slice(startOffset, startOffset + pageLimit);
              const nextCursor =
                startOffset + pageLimit < all.length ? String(startOffset + pageLimit) : null;
              return { results: slice, nextCursor };
            },
          };
        },
      };
    },
    transact() {
      const ops = [];
      const seenKeys = new Set();
      return {
        set(key, value, entity) {
          const id = `${entity?.entityName || 'kv'}:${key}`;
          if (seenKeys.has(id)) {
            throw new Error(`Duplicate key in transaction: ${id}`);
          }
          seenKeys.add(id);
          ops.push({ type: 'set', key, value: structuredClone(value), entity });
          return this;
        },
        delete(key, entity) {
          const id = `${entity?.entityName || 'kv'}:${key}`;
          if (seenKeys.has(id)) {
            throw new Error(`Duplicate key in transaction: ${id}`);
          }
          seenKeys.add(id);
          ops.push({ type: 'delete', key, entity });
          return this;
        },
        async execute() {
          if (ops.length > 25) throw new Error('Transaction exceeds 25 operations.');
          for (const op of ops) {
            if (op.type === 'set' && op.entity?.conditions) {
              const bucket = getBucket(op.entity.entityName);
              const existing = bucket.get(op.key);
              if (!matchesFilter(existing, op.entity.conditions)) {
                const err = new Error('Transaction condition failed (409 conflict)');
                err.responseDetails = { status: 409 };
                err.code = 'CONDITION_NOT_MET';
                throw err;
              }
            }
          }
          for (const op of ops) {
            const bucket = getBucket(op.entity.entityName);
            if (op.type === 'set') bucket.set(op.key, structuredClone(op.value));
            if (op.type === 'delete') bucket.delete(op.key);
          }
        },
      };
    },
  };
}
